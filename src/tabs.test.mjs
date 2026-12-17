import assert from 'node:assert/strict'
import test from 'node:test'
import { openOrcaTab, TabUnavailable } from './session.mjs'

const local = 'http://127.0.0.1:9102/shared_preferences_ext?uri=private-token'

test('disabled browser offers the original local link without printing its token', async () => {
  const cli = async () => { throw Object.assign(new Error(`Command failed: ${local}`), { stdout: '{"error":{"code":"browser_use_disabled"}}' }) }
  await assert.rejects(openOrcaTab(local, {}, cli), (e) => {
    assert.ok(e instanceof TabUnavailable)
    assert.match(e.message, /Agent Browser Use/)
    assert.doesNotMatch(e.message, /private-token/)
    assert.equal(e.externalUrl, local)
    return true
  })
})

test('no external action for a nonlocal, credentialed or malformed target', async () => {
  for (const url of ['https://example.com:9102/', 'file:///tmp/x', 'http://a@localhost:9102/', 'bad']) {
    await assert.rejects(openOrcaTab(url, {}, async () => 'invalid json'), (e) => e instanceof TabUnavailable && !e.externalUrl)
  }
})

test('keeps embedded navigation first and passes the workspace as one argument', async () => {
  await openOrcaTab(local, { worktree: '/path with spaces' }, async (args) => {
    assert.deepEqual(args, ['tab', 'create', '--url', local, '--json', '--worktree', 'path:/path with spaces'])
    return '{"ok":true,"result":{"browserPageId":"tab"}}'
  })
})
