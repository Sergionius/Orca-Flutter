import assert from 'node:assert/strict'
import test from 'node:test'
import { createSession } from './session.mjs'

function fixture() {
  const created = []
  const host = {
    'workspace.readContext': () => ({ workspaceId: 'A' }),
    'workspace.list': () => ({ workspaces: [{ id: 'A', path: process.cwd() }] }),
    'terminal.create': () => {
      const terminalId = String(created.length + 1)
      created.push(terminalId)
      return { terminalId }
    },
    'terminal.focus': () => ({}),
    'terminal.list': () => ({ terminals: created.map((id) => ({ id })), truncated: false }),
    'terminal.read': () => ({ lines: ['Flutter run key commands.'] })
  }
  const orca = { host: { call: async (method, params) => host[method](params) }, settings: { get: async () => 'path' } }
  return { session: createSession(orca, () => {}), host, created }
}

const unavailable = () => { throw new Error('host busy') }

test('overlapping launches create one terminal and a failed launch releases the guard', async () => {
  const { session, host, created } = fixture()
  const create = host['terminal.create']
  host['terminal.create'] = unavailable
  await assert.rejects(session.startRun(), /host busy/)
  host['terminal.create'] = create
  const first = session.startRun()
  await assert.rejects(session.startRun(), /already in progress/)
  await first
  assert.equal(created.length, 1)
})

test('focus failure after creation does not orphan a run or allow a duplicate', async () => {
  const { session, host, created } = fixture()
  host['terminal.focus'] = unavailable
  await assert.rejects(session.startRun(), /host busy/)
  await assert.rejects(session.startRun(), /host busy/)
  assert.equal(created.length, 1)
})

test('a failed launch allows a new run even when the shell is still open', async () => {
  for (const error of ['Failed to build iOS app', 'Error: Gradle task assembleDebug failed with exit code 1', 'Error launching application on Pixel.', 'Failed to compile application.']) {
    const { session, host, created } = fixture()
    await session.startRun()
    host['terminal.read'] = () => ({ lines: ['Launching lib/main.dart', error] })
    await session.tick()
    assert.equal(session.snapshot().state, 'idle', error)
    await session.startRun()
    assert.equal(created.length, 2)
  }
})

test('only a complete list confirming closure ends a run on read failure', async () => {
  const { session, host } = fixture()
  await session.startRun()
  await session.tick()
  host['terminal.read'] = unavailable
  for (const list of [host['terminal.list'], unavailable, () => ({ terminals: [], truncated: true })]) {
    host['terminal.list'] = list
    await session.tick()
    assert.equal(session.snapshot().state, 'running')
  }
  host['terminal.list'] = () => ({ terminals: [], truncated: false })
  await session.tick()
  assert.equal(session.snapshot().state, 'idle')
})

test('an old terminal read cannot end the next run', async () => {
  const { session, host } = fixture()
  await session.startRun()
  let finish
  host['terminal.read'] = () => new Promise((resolve) => { finish = resolve })
  const old = session.tick()
  host['terminal.read'] = () => ({ lines: ['Application finished.'] })
  await session.tick()
  await session.startRun()
  finish({ lines: ['Application finished.'] })
  await old
  assert.equal(session.snapshot().state, 'starting')
})
