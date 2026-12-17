import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { launchPlan } from './launch-plan.mjs'

const targets = {
  apk: { command: 'apk', directory: 'build/app/outputs/flutter-apk' },
  aab: { command: 'appbundle', directory: 'build/app/outputs/bundle' },
  ipa: { command: 'ipa', directory: 'build/ios/ipa' }
}
const sharedFlags = new Set(['--flavor', '-t', '--target', '--dart-define', '--dart-define-from-file', '--build-name', '--build-number'])

// Keep entrypoint, flavor and defines, but never forward device, machine, debugger or deployment flags.
export function buildPlan(ws, config, target, mode, platform = process.platform) {
  if (!Object.hasOwn(targets, target) || !['debug', 'release'].includes(mode)) throw new Error('Invalid build target or mode.')
  if (target !== 'apk' && mode !== 'release') throw new Error('AAB and IPA require release mode.')
  if (target === 'ipa' && platform !== 'darwin') throw new Error('IPA builds require macOS and Xcode.')
  const plan = launchPlan({ ...config, request: 'launch', deviceId: null }, ws, { args: `run --${mode}`, mode }, null, ws.mode)
  const spec = targets[target]
  const args = plan.argv.slice(plan.argv.indexOf('--machine') + 1)
  const argv = [...(plan.file === 'fvm' ? ['flutter'] : []), 'build', spec.command, `--${mode}`]
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (!sharedFlags.has(arg.split('=')[0])) continue
    argv.push(arg)
    if (!arg.includes('=')) {
      const value = args[++i]
      if (!value || value.startsWith('-')) throw new Error(`Missing value for ${arg}`)
      argv.push(value)
    }
  }
  return { ...plan, argv, target, directory: spec.directory }
}

export class LocalBuild {
  constructor(plan, notify, start = spawn) {
    this.plan = plan
    this.notify = notify
    this.spawn = start
    this.state = 'building'
    this.lines = []
    this.finished = new Promise((resolve) => { this.resolve = resolve })
  }

  snapshot() {
    return { target: this.plan.target, mode: this.plan.mode, state: this.state, logs: this.lines.slice(-24), directory: this.state === 'success' ? this.plan.directory : null }
  }

  start(preparing = Boolean(this.plan.preCommand)) {
    const { env, file, argv, cwd, preCwd, preCommand } = this.plan
    const options = { windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }
    let proc
    try {
      proc = preparing ? this.spawn(preCommand, [], { ...options, cwd: preCwd, shell: true })
        : this.spawn(file, argv, { ...options, cwd, env: { ...process.env, ...env } })
    } catch (error) { this.finish('failed', error.message); return }
    this.child = proc
    for (const stream of [proc.stdout, proc.stderr]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', (text) => {
        if (this.child !== proc) return
        const line = text.replace(/\x1b\[[0-9;]*m/g, '').replace(/(?:https?|wss?):\/\/\S+/g, '[link]').trim()
        if (!line) return
        this.lines.push(line.slice(0, 400))
        if (this.lines.length > 24) this.lines.shift()
        if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.notify() }, 350)
      })
    }
    proc.once('error', (error) => { if (proc === this.child) this.finish('failed', error.message) })
    proc.once('close', (code) => {
      if (proc !== this.child) return
      if (this.state === 'cancelling') return this.finish('cancelled')
      if (code !== 0) return this.finish('failed', `${preparing ? 'Pre-launch task' : 'Build'} failed (exit ${code ?? 'signal'}).`)
      if (preparing) this.start(false)
      else this.finish('success')
    })
    this.notify()
  }

  finish(state, message) {
    clearTimeout(this.timer)
    clearTimeout(this.killTimer)
    if (message) this.lines.push(message.slice(0, 400))
    this.state = state
    this.child = null
    const { mode, target, directory } = this.plan
    this.plan = { mode, target, directory }
    this.notify()
    this.resolve(this.snapshot())
  }

  cancel() {
    const proc = this.child
    if (!proc || this.state !== 'building') return
    this.state = 'cancelling'
    const signal = (name) => {
      if (this.child !== proc || !proc.pid || proc.exitCode != null || proc.signalCode != null) return
      try {
        if (process.platform === 'win32') proc.kill(name)
        else process.kill(-proc.pid, name)
      } catch { /* the process may already be gone */ }
    }
    signal('SIGTERM')
    this.killTimer = setTimeout(() => signal('SIGKILL'), 5000)
    this.killTimer.unref()
    this.notify()
  }
}
