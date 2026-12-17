import { defineCheck } from 'orca/testing'

const context = { workspaceId: 'demo', displayName: 'Demo', branch: 'main', terminals: [] }
const running = {
  workspaceId: 'demo', projects: ['.'], packageName: '.', configuration: 'Development', device: { id: 'ios', name: 'iPhone' },
  state: 'running', session: { title: 'Run', device: 'iPhone', mode: 'debug', canReload: true }
}
const events = [{ event: 'workspace.changed' as const, payload: { context } }]
export default defineCheck({
  running: {
    events,
    requests: {
      'flutter.context': running,
      'flutter.devices': { ...running, devices: [running.device] },
      'flutter.emulators': { emulators: [] },
      'flutter.launchConfigurations': { workspaceId: 'demo', configurations: [{ name: 'Development' }], selected: 'Development' },
      'flutter.project': { platforms: [], extensions: [] }
    }
  },
  other: { events, requests: { 'flutter.context': { workspaceId: 'demo', projects: [], packageName: null, state: 'idle' } } }
})
