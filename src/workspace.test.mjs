import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSession } from './session.mjs'

test('workspace switches isolate stored devices, launch selections, commands and visible runs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orca-workspaces-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspaces = ['A', 'B'].map((id) => ({ id, path: join(root, id) }))
  for (const { id, path } of workspaces) {
    mkdirSync(join(path, '.vscode'), { recursive: true })
    writeFileSync(join(path, 'pubspec.yaml'), 'dependencies:\n  flutter:\n    sdk: flutter\n')
    writeFileSync(join(path, '.vscode/launch.json'), JSON.stringify({ configurations: [{ name: id, type: 'dart', args: ['--flavor', id] }] }))
  }
  let workspaceId = 'A'
  const saved = new Map([['workspacePreferences', { A: { device: { id: 'ios', name: 'iPhone' } }, B: { device: { id: 'chrome', name: 'Chrome' } } }]])
  const orca = {
    storage: { get: async (key) => saved.get(key), set: async (key, value) => saved.set(key, value) },
    settings: { get: async () => 'path' },
    host: { call: async (method) => ({
      'workspace.readContext': { workspaceId }, 'workspace.list': { workspaces },
      'terminal.create': { terminalId: 'term' }, 'terminal.focus': {}
    })[method] }
  }
  const s = createSession(orca, () => {}, (file, argv) => {
    assert.deepEqual(argv, ['run', '--machine', '--flavor', 'B', '-d', 'chrome'])
    return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  })
  await s.init()
  await s.selectConfiguration('A', 'A')
  s.focus(workspaceId = 'B')
  assert.equal(s.snapshot().configuration, null)
  assert.equal(s.snapshot().device.id, 'chrome')
  await assert.rejects(s.selectConfiguration('A', 'A'), /Workspace changed/)
  await assert.rejects(s.selectDevice('ios', 'A'), /Workspace changed/)
  await s.selectConfiguration('B', 'B')
  await s.startRun()
  assert.equal(s.snapshot().session.device, 'Chrome')
  s.focus(workspaceId = 'A')
  assert.equal(s.snapshot().session, null)
  assert.equal(s.snapshot().device.id, 'ios')
  assert.equal((await s.launchConfigurations()).selected, 'A')
  const restarted = createSession(orca, () => {})
  await restarted.init()
  assert.equal(restarted.snapshot().configuration, 'A')
  s.focus(workspaceId = 'B')
  assert.equal(s.snapshot().state, 'starting')
})
