import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { vmWsUrl } from './vm.mjs'

const clean = (text) => String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '').replace(/(?:wss?|https?):\/\/\S+/g, '[link]').trim().slice(0, 1000)

// One child, request sequence and app ID per workspace. Plain text is output only, never state.
export class FlutterMachine {
  constructor(plan, notify, start = spawn, timeout = 90000) {
    this.plan = plan
    this.notify = notify
    this.spawn = start
    this.timeout = timeout
    this.root = plan.cwd
    this.mode = plan.mode
    this.title = plan.attach ? 'Attach' : 'Run'
    this.deviceId = plan.deviceId
    this.device = plan.device ?? plan.deviceId ?? null
    this.state = 'starting'
    this.progress = plan.preCommand ? 'Preparing project' : 'Starting Flutter'
    this.logs = []
    this.links = {}
    this.error = ''
    this.sequence = 0
    this.pending = new Map()
    this.closed = new Promise((resolve) => { this.resolveClosed = resolve })
  }

  start() {
    const { preCommand, preCwd } = this.plan
    if (preCommand) this.launch(preCommand, [], { cwd: preCwd, shell: true }, true)
    else this.launchFlutter()
  }

  launchFlutter() {
    const { file, argv, cwd, env } = this.plan
    this.progress = 'Starting Flutter'
    this.launch(file, argv, { cwd, env: { ...process.env, ...env } }, false)
  }

  launch(file, args, options, preparing) {
    let child
    try {
      child = this.spawn(file, args, { ...options, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      this.finish(error.message)
      return
    }
    this.child = child
    child.once('error', (error) => { if (child === this.child) this.finish(error.message) })
    child.stdin.on('error', (error) => {
      if (child === this.child && this.state !== 'stopping') this.abort(error.message)
    })
    if (preparing) child.stdin.end()
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => {
        if (this.child !== child || this.done) return
        if (!preparing && stream === child.stdout && line.startsWith('[')) {
          let batch
          try { batch = JSON.parse(line) } catch { /* ordinary tool output */ }
          if (Array.isArray(batch) && batch.length && batch.every((m) => m && (m.event || m.id != null))) {
            for (const message of batch) this.receive(message)
            return
          }
        }
        this.log(line)
      })
    }
    child.once('close', (code, signal) => {
      if (this.child !== child || this.done) return
      if (this.state === 'stopping') return this.finish(this.stopError)
      if (preparing && code === 0) return this.launchFlutter()
      const failed = code !== 0 || !this.started
      const reason = `${preparing ? 'Pre-launch task' : 'Flutter'} exited (${signal ?? code})`
      this.finish(failed ? this.lastError || this.logs.at(-1) || reason : '')
    })
  }

  log(text, error = false) {
    const line = clean(text)
    if (!line) return
    if (error) this.lastError = line
    this.logs.push(line)
    if (this.logs.length > 60) this.logs.shift()
    if (!this.logTimer) this.logTimer = setTimeout(() => { this.logTimer = null; this.notify() }, 300)
  }

  receive(message) {
    if (this.done) return
    if (message.id != null) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error != null) pending.reject(new Error(clean(message.error.message ?? message.error)))
      else pending.resolve(message.result)
      return
    }
    const p = message.params ?? {}
    if (p.appId && this.appId && p.appId !== this.appId) return
    switch (message.event) {
      case 'app.start':
        this.appId = p.appId
        this.mode = p.mode ?? this.mode
        this.deviceId = p.deviceId ?? this.deviceId
        this.device ??= this.deviceId ?? null
        this.supportsRestart = p.supportsRestart !== false
        break
      case 'app.debugPort': {
        const uri = vmWsUrl(p.wsUri)
        if (uri) this.links.vmService = uri
        break
      }
      case 'app.started':
        if (!this.appId || this.state === 'stopping') return
        this.started = true
        this.state = 'running'
        this.progress = ''
        break
      case 'app.progress':
        this.progress = p.finished ? '' : clean(p.message)
        break
      case 'app.log': case 'daemon.logMessage': case 'daemon.log':
        this.log(p.log ?? p.message, p.error === true || p.level === 'error')
        return
      case 'app.stop':
        this.stopError = clean(p.error?.message ?? p.error) || (!this.started && this.state !== 'stopping' ? this.lastError || 'Flutter stopped before launch' : '')
        this.state = 'stopping'
        this.scheduleKill()
        break
      default: return
    }
    this.notify()
  }

  request(method, params, timeout = this.timeout) {
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method}: no confirmation from Flutter`))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(JSON.stringify([{ id, method, params: { appId: this.appId, ...params } }]) + '\n')
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async restart(fullRestart, reason = 'manual') {
    if (this.state !== 'running' || !this.appId) throw new Error('Wait for Flutter to finish the current operation.')
    if (this.mode !== 'debug' || !this.supportsRestart) throw new Error('This session does not support hot reload or restart.')
    this.state = fullRestart ? 'restarting' : 'reloading'
    this.error = ''
    this.notify()
    try {
      const result = await this.request('app.restart', { fullRestart, pause: false, reason })
      if (result?.code !== 0) throw new Error(clean(result?.message) || 'Flutter did not confirm the operation.')
      return fullRestart ? 'Hot restart complete' : 'Hot reload complete'
    } catch (error) {
      if (!this.done && this.state !== 'stopping') this.error = clean(error.message)
      throw error
    } finally {
      if (!this.done && this.state !== 'stopping') {
        this.state = 'running'
        this.progress = ''
        this.notify()
      }
    }
  }

  signal(signal) {
    const child = this.child
    if (!child?.pid || child.exitCode != null || child.signalCode != null) return
    try {
      if (process.platform === 'win32') child.kill(signal)
      else process.kill(-child.pid, signal)
    } catch { /* already exited */ }
  }

  scheduleKill() {
    this.killTimer ??= setTimeout(() => this.signal('SIGKILL'), 5000)
  }

  abort(message = '') {
    if (this.done) return
    this.stopError = message
    this.state = 'stopping'
    this.signal('SIGTERM')
    this.scheduleKill()
    this.notify()
  }

  async stop() {
    if (this.done || this.state === 'stopping') return this.closed
    this.state = 'stopping'
    this.progress = ''
    this.notify()
    if (!this.appId || !this.started) this.abort()
    else {
      try {
        const ok = await this.request('app.stop', {}, 8000)
        if (!this.done && ok !== true) this.abort('Flutter could not confirm stop.')
        else if (!this.done) this.scheduleKill()
      } catch (error) {
        if (!this.done) this.abort(error.message)
      }
    }
    return this.closed
  }

  finish(error = '') {
    if (this.done) return
    this.done = true
    this.state = 'idle'
    this.progress = ''
    this.error = clean(error)
    // Only keep the small bounded output history for a completed run.
    this.plan = null
    this.child = null
    this.links = {}
    clearTimeout(this.killTimer)
    clearTimeout(this.logTimer)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(this.error || 'Flutter session ended'))
    }
    this.pending.clear()
    this.notify()
    this.resolveClosed()
  }
}
