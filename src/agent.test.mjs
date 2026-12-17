import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { refreshMode, requestAgent, serveAgent } from './agent.mjs'

const exec = promisify(execFile)

test('agent refresh classifies UI, model, DI, localization and irrelevant changes', () => {
  const mode = (...files) => refreshMode('/project', files)
  assert.equal(mode('lib/widgets/header.dart'), 'reload')
  for (const changed of ['lib/models/user.dart', 'lib/config/di.dart', 'lib/main_dev.dart', 'lib/a.g.dart', 'lib/l10n/app.arb', 'assets/logo.svg', 'pubspec.yaml']) {
    assert.equal(mode(changed, 'lib/ui/main_page2.dart'), 'restart')
  }
  assert.equal(mode('docs/changelog.md', 'test/a.dart'), null)
  assert.throws(() => mode('../other/lib/main.dart'), /outside/)
})

test('real Unix socket and CLI isolate packages, return confirmations, reject unknown methods and clean up', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync('/tmp/orca-cli-')
  const calls = []
  let finish
  const closed = new Promise((resolve) => { finish = resolve })
  t.after(() => { finish(); rmSync(home, { recursive: true, force: true }) })
  const cli = async (cwd, ...args) => JSON.parse((await exec(process.execPath, [new URL('../bin/flutter-toolkit.mjs', import.meta.url).pathname, ...args, '--json'], { cwd, env: { ...process.env, HOME: home } })).stdout)
  for (const name of ['a', 'b']) {
    const root = join(home, name)
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(join(root, 'pubspec.yaml'), 'name: test')
    const run = { root, state: 'running', device: name, logs: ['line'], closed, restart: async (full) => { calls.push([name, full]); return 'confirmed' } }
    await serveAgent(run, home)
    await assert.rejects(serveAgent(run, home), /Another worker/)
    assert.equal((await cli(join(root, 'lib'), 'status')).device, name)
    assert.deepEqual((await cli(root, 'logs')).logs, ['line'])
    assert.equal((await requestAgent(root, 'stop', home)).ok, false)
  }
  assert.equal((await cli(join(home, 'a'), 'refresh', 'lib/ui.dart')).performedMode, 'reload')
  assert.equal((await cli(join(home, 'b'), 'restart')).performedMode, 'restart')
  assert.deepEqual(calls, [['a', false], ['b', true]])
  finish()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await requestAgent(join(home, 'a'), 'status', home)).code, 'no_session')
})
