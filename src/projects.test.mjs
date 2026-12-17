import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flutterProjects } from './projects.mjs'

test('discovery ignores pure Dart, generated packages and links; nested apps precede libraries', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  function add(name, dependency) {
    mkdirSync(join(root, name, 'lib'), { recursive: true })
    writeFileSync(join(root, name, 'pubspec.yaml'), `name: test\ndependencies:\n  flutter: ${dependency}\n`)
  }
  add('.', '^1.0.0')
  add('build/gen', '{sdk: flutter}')
  symlinkSync(join(root, 'build/gen'), join(root, 'linked'), 'junction')
  assert.deepEqual(await flutterProjects(root), [])
  add('packages/ui', '{ sdk: flutter }')
  add('apps/mobile', '\n    sdk: "flutter" # local')
  writeFileSync(join(root, 'apps/mobile/lib/main.dart'), '')
  assert.deepEqual(await flutterProjects(root), [join('apps', 'mobile'), join('packages', 'ui')])
})
