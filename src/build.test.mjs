import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { buildPlan, LocalBuild } from './build.mjs'

const ws = { path: process.cwd(), mode: 'fvm' }
const config = { program: 'lib/main demo.dart', toolArgs: ['--flavor', 'demo', '--no-dds'], args: ['--dart-define=VALUE=a b', '-d', 'chrome'], env: { STAGE: 'demo' } }

test('APK, AAB and IPA are local Flutter builds and keep config but not run flags', () => {
  for (const [target, command] of [['apk', 'apk'], ['aab', 'appbundle'], ['ipa', 'ipa']]) {
    const mode = target === 'apk' ? 'debug' : 'release'
    const plan = buildPlan(ws, config, target, mode, 'darwin')
    assert.equal(plan.file, 'fvm')
    assert.deepEqual(plan.argv, ['flutter', 'build', command, `--${mode}`, '--flavor', 'demo', '--dart-define=VALUE=a b', '--target', config.program])
    assert.deepEqual(plan.env, config.env)
  }
  assert.throws(() => buildPlan(ws, config, 'ipa', 'release', 'linux'), /macOS/)
  assert.throws(() => buildPlan(ws, config, 'aab', 'debug'), /release/)
  assert.throws(() => buildPlan(ws, config, 'publish', 'release'), /Invalid/)
})

function fake() { return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }) }

test('failed preparation does not launch a build and cancellation never reports success', async () => {
  const plan = buildPlan(ws, { ...config, preCommand: 'prepare' }, 'apk', 'debug')
  for (const cancel of [true, false]) {
    const children = []
    const job = new LocalBuild(plan, () => {}, () => { const proc = fake(); children.push(proc); return proc })
    job.start()
    children[0].emit('close', cancel ? 0 : 1)
    if (cancel) {
      assert.equal(children.length, 2)
      job.cancel()
      children[1].emit('close', 0)
    } else assert.equal(children.length, 1)
    assert.equal((await job.finished).state, cancel ? 'cancelled' : 'failed')
    assert.equal(job.snapshot().directory, null)
  }
})
