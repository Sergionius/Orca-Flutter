import assert from 'node:assert/strict'
import { mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

test('panel renders a Flutter workspace, enables only confirmed controls and clears them on focus change', async () => {
  const snapshot = { workspaceId: 'app', projects: ['.'], packageName: '.', state: 'idle', session: null, device: null, configuration: null }
  let current = snapshot
  let scans = 0
  const host = mockHost({ capabilities: ['workspace:read'], requests: {
    'flutter.context': () => current,
    'flutter.devices': () => { scans++; return { ...snapshot, devices: [{ id: 'ios', name: 'iPhone' }] } },
    'flutter.launchConfigurations': { workspaceId: 'app', configurations: [] },
    'flutter.emulators': { emulators: [] },
    'flutter.project': { extensions: [], platforms: [] }
  } })
  const ui = await mount(panel, { host })
  try {
    const context = { workspaceId: 'app', branch: 'main', displayName: 'App', terminals: [] }
    await ui.emit('workspace.changed', { context })
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.ok(ui.find({ type: 'Button', text: 'Run' }))
    assert.equal(ui.find({ type: 'Button', text: 'Reload' })?.props.disabled, true)
    await ui.post('flutter.state', { ...snapshot, state: 'running', session: { title: 'Run', device: 'iPhone', mode: 'debug', canReload: true } })
    assert.equal(ui.find({ type: 'Button', text: 'Reload' })?.props.disabled, false)
    assert.equal(ui.find({ type: 'Button', text: 'Run' })?.props.disabled, true)
    current = { ...snapshot, workspaceId: 'other', projects: [], packageName: null }
    await ui.emit('workspace.changed', { context: { ...context, workspaceId: 'other' } })
    assert.equal(ui.find({ type: 'Button', text: 'Run' }), null)
    assert.ok(ui.find({ text: /No Flutter project/ }))
    assert.equal(scans, 1)
    assert.deepEqual(ui.errors, [])
  } finally { ui.unmount() }
})
