import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createSession } from './session.mjs'
import { FlutterMachine } from './machine.mjs'

function child() {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), sent: [] })
  proc.stdin.on('data', (data) => proc.sent.push(JSON.parse(data)[0]))
  proc.event = (event, params = {}) => proc.stdout.write(`${JSON.stringify([{ event, params }])}\n`)
  proc.reply = (result, id = proc.sent.at(-1).id) => proc.stdout.write(`${JSON.stringify([{ id, result }])}\n`)
  proc.ready = (appId, mode = 'debug') => {
    proc.event('app.start', { appId, mode, deviceId: appId })
    proc.event('app.started', { appId })
  }
  proc.close = (code = 0) => proc.emit('close', code)
  return proc
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sessions-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  writeFileSync(join(root, 'pubspec.yaml'), 'dependencies:\n  flutter:\n    sdk: flutter\n')
  const children = []
  let workspaceId = 'A'
  const session = createSession({
    storage: { get: async () => null, set: async () => {} }, settings: { get: async () => 'flutter' },
    host: { call: async (method) => {
      if (method === 'workspace.readContext') return { workspaceId }
      if (method === 'workspace.list') return { workspaces: ['A', 'B'].map((id) => ({ id, path: root })) }
      throw new Error(`Unexpected host method: ${method}`)
    } }
  }, () => {}, (file, argv) => {
    assert.equal(file, 'flutter')
    assert.ok(argv.includes('--machine'))
    const proc = child()
    children.push(proc)
    return proc
  })
  await session.init()
  t.after(() => children.forEach((c) => c.close()))
  return { session, children, root, focus(id) { workspaceId = id; session.focus(id) } }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('double Run is guarded and failed builds free the slot without parsing logs', async (t) => {
  const { session, children } = await fixture(t)
  const first = session.startRun()
  await assert.rejects(session.startRun(), /already active/)
  await first
  assert.equal(children.length, 1)
  children[0].stdout.write('Flutter run key commands.\n')
  assert.equal(session.snapshot().state, 'starting')
  children[0].event('app.log', { error: true, log: 'Compilation failed' })
  children[0].close(1)
  assert.equal(session.snapshot().state, 'idle')
  assert.equal(session.snapshot().error, 'Compilation failed')
  await session.startRun()
  children[1].ready('new')
  children[0].event('app.stop')
  assert.equal(session.snapshot().state, 'running')
})

test('two workspaces can run and acknowledge reload and restart independently', async (t) => {
  const { session, children, focus } = await fixture(t)
  await session.startRun()
  const a = children[0]
  a.ready('app-A')
  const reload = session.control('reload')
  await flush()
  focus('B')
  assert.equal(session.snapshot().state, 'idle')
  await assert.rejects(session.control('reload'), /Nothing is running/)
  await session.startRun('attach')
  const b = children[1]
  b.ready('app-B')
  const restart = session.control('restart')
  await flush()
  assert.equal(a.sent[0].params.appId, 'app-A')
  assert.equal(a.sent[0].params.fullRestart, false)
  assert.equal(b.sent[0].params.appId, 'app-B')
  assert.equal(b.sent[0].params.fullRestart, true)
  a.reply({ code: 0 })
  assert.match(await reload, /complete/)
  b.reply({ code: 0 }, 999)
  assert.equal(session.snapshot().state, 'restarting')
  b.reply({ code: 1, message: 'Compile error' })
  await assert.rejects(restart, /Compile error/)
  assert.equal(session.snapshot().error, 'Compile error')
  focus('A')
  assert.equal(session.snapshot().error, '')
  const stop = session.control('stop')
  await flush()
  assert.equal(a.sent.at(-1).method, 'app.stop')
  a.reply(true)
  a.event('app.stop', { appId: 'app-A' })
  a.close()
  await stop
  focus('B')
  assert.equal(session.snapshot().state, 'running')
})

test('save follows workspace, root and original process; release cannot reload', async (t) => {
  const { session, children, root } = await fixture(t)
  await session.startRun()
  children[0].ready('old')
  const save = { workspaceId: 'A', path: join(root, 'lib/main.dart') }
  assert.equal(session.reloadForSave({ ...save, workspaceId: 'B' }), null)
  assert.equal(session.reloadForSave({ ...save, path: join(root, '../other.dart') }), null)
  const reload = session.reloadForSave(save)
  const result = reload()
  assert.equal(children[0].sent[0].params.reason, 'save')
  assert.equal(children[0].sent[0].params.fullRestart, true)
  children[0].reply({ code: 0 })
  await result
  children[0].close()
  await session.startRun('runRelease')
  children[1].ready('new', 'release')
  await reload()
  assert.equal(session.reloadForSave(save), null)
  await assert.rejects(session.control('reload'), /does not support/)
  assert.deepEqual(children[1].sent, [])
})

test('partial machine frames, progress, port and output stay scoped to the current app', () => {
  const proc = child()
  const machine = new FlutterMachine({ file: 'flutter', argv: [] }, () => {}, () => proc)
  machine.start()
  proc.stdout.write('[{"event":"app.star')
  proc.stdout.write('t","params":{"appId":"A"}}]\n')
  proc.event('app.started', { appId: 'other' })
  assert.equal(machine.state, 'starting')
  proc.event('app.progress', { appId: 'A', message: 'Building' })
  assert.equal(machine.progress, 'Building')
  proc.event('app.debugPort', { appId: 'A', wsUri: 'ws://127.0.0.1:1234/private/ws' })
  assert.equal(machine.links.vmService, 'ws://127.0.0.1:1234/private/ws')
  proc.event('app.log', { appId: 'A', log: 'Application finished. ws://localhost:1234/private/ws' })
  assert.doesNotMatch(machine.logs.at(-1), /private/)
  assert.equal(machine.state, 'starting')
  proc.close(1)
})

test('a failing preparation command never starts Flutter', async () => {
  const proc = child()
  const calls = []
  const machine = new FlutterMachine({ preCommand: './prepare', file: 'flutter', argv: [] }, () => {}, (file) => { calls.push(file); return proc })
  machine.start()
  proc.close(1)
  await machine.closed
  assert.deepEqual(calls, ['./prepare'])
  assert.match(machine.error, /Pre-launch task/)
})

test('stop during startup cancels the original child and releases the workspace', async (t) => {
  const { session, children } = await fixture(t)
  await session.startRun()
  const stopping = session.control('stop')
  await flush()
  assert.equal(session.snapshot().state, 'stopping')
  children[0].close(1)
  await stopping
  await session.startRun()
  assert.equal(children.length, 2)
})

test('missing or malformed confirmation never reports success, and exit rejects pending requests', async () => {
  const proc = child()
  const machine = new FlutterMachine({ file: 'flutter', argv: [] }, () => {}, () => proc, 25)
  machine.start()
  proc.ready('debug')
  await assert.rejects(machine.restart(false), /no confirmation/)
  const retry = machine.restart(true)
  proc.reply({ code: 0 }, 1)
  proc.reply({})
  await assert.rejects(retry, /did not confirm/)
  const interrupted = machine.restart(false)
  proc.close(1)
  await assert.rejects(interrupted, /exited/)
  assert.equal(machine.pending.size, 0)
})
