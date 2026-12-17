import { dirname } from 'node:path'
import { serveAgent } from './src/agent.mjs'
import { watchRefreshRequests } from './src/refresh-bridge.mjs'
import { formatDart } from './src/format.mjs'
import { dartCommand } from './src/sdk.mjs'
import { createSession, sdkMode, TabUnavailable } from './src/session.mjs'

// Actions that open a new terminal with one SDK command. `tool` picks `flutter` or `dart` (both FVM-aware).
// `enter: false` types the command and leaves the rest (a name, a package) to the user.
const TERMINAL_COMMANDS = {
  createProject: { tool: 'flutter', title: 'Flutter: Create Project', args: 'create ', enter: false },
  doctor: { tool: 'flutter', title: 'Flutter: Doctor', args: 'doctor -v' },
  upgrade: { tool: 'flutter', title: 'Flutter: Upgrade', args: 'upgrade' },
  test: { tool: 'flutter', title: 'Flutter: Test', args: 'test' },
  testCoverage: { tool: 'flutter', title: 'Flutter: Test with Coverage', args: 'test --coverage' },
  pubGet: { tool: 'flutter', title: 'Flutter: Pub Get', args: 'pub get' },
  pubUpgrade: { tool: 'flutter', title: 'Flutter: Pub Upgrade', args: 'pub upgrade' },
  pubUpgradeMajor: { tool: 'flutter', title: 'Flutter: Pub Upgrade (major)', args: 'pub upgrade --major-versions' },
  pubOutdated: { tool: 'flutter', title: 'Flutter: Pub Outdated', args: 'pub outdated' },
  pubAdd: { tool: 'flutter', title: 'Flutter: Pub Add', args: 'pub add ', enter: false },
  buildRunner: {
    tool: 'dart',
    title: 'Flutter: build_runner',
    args: 'run build_runner build --delete-conflicting-outputs'
  },
  genL10n: { tool: 'flutter', title: 'Flutter: Generate Localizations', args: 'gen-l10n' },
  clean: { tool: 'flutter', title: 'Flutter: Clean', args: 'clean' },
  analyze: { tool: 'dart', title: 'Dart: Analyze', args: 'analyze' },
  format: { tool: 'dart', title: 'Dart: Format', args: 'format .' },
  pubAddDev: { tool: 'flutter', title: 'Flutter: Pub Add (dev)', args: 'pub add --dev ', enter: false },
  dartdoc: { tool: 'dart', title: 'Dart: Generate Documentation', args: 'doc' },
  fixApply: { tool: 'dart', title: 'Dart: Fix', args: 'fix --apply' }
}

const VM_ACTIONS = [
  'inspectWidget', 'debugPaint', 'performanceOverlay', 'overridePlatform', 'toggleBrightness',
  'dumpWidgets', 'dumpRenderTree', 'repaintRainbow', 'slowAnimations', 'debugBanner', 'paintBaselines', 'cancelInspectWidget'
]

const STATES = {
  idle: { label: 'Idle', tone: 'neutral' },
  stopping: { label: 'Stopping', tone: 'warning' },
  starting: { label: 'Starting', tone: 'warning' },
  running: { label: 'Running', tone: 'success' },
  reloading: { label: 'Reloading', tone: 'warning' },
  restarting: { label: 'Restarting', tone: 'warning' }
}

export default async function activate(orca) {
  const session = createSession(orca, changed, undefined, async (run) => {
    try {
      if (await orca.settings.get('agentBridge') === false || run.done) return
      await serveAgent(run)
      if (run.mode === 'debug' && await orca.settings.get('agentRefresh') !== false && !run.done) {
        watchRefreshRequests(run, (error) => orca.log(`Agent refresh: ${error.message}`))
      }
    } catch (error) {
      orca.log(`Agent bridge: ${error.message}`)
    }
  })
  const statusItems = new Map()

  function changed() {
    const snapshot = session.snapshot()
    const { label, tone } = STATES[snapshot.state]
    const update = (params) => {
      const key = JSON.stringify(params)
      if (statusItems.get(params.id) === key) return
      statusItems.set(params.id, key)
      return orca.host.call('statusBar.update', params).catch((e) => {
        statusItems.delete(params.id)
        orca.log(String(e?.message ?? e))
      })
    }
    const visible = snapshot.projects.length > 0
    void update({ id: 'device', visible, text: snapshot.session?.device ?? snapshot.device?.name ?? 'No device' })
    void update({ id: 'state', visible, text: `Flutter: ${label}`, tone })
    orca.panels.post('flutter.state', snapshot)
  }

  // Every action is reachable from the command palette (`flutter.<id>`) and from the panel (`flutter.do`).
  const actions = {
    ...Object.fromEntries(
      Object.entries(TERMINAL_COMMANDS).map(([id, command]) => [id, () => session.runCommand(command)])
    ),
    ...Object.fromEntries(VM_ACTIONS.map((id) => [id, () => session.vm(id)])),
    openDevTools: () => session.openDevToolsPage(),
    screenshot: () => session.screenshot(),
    run: () => session.startRun('run'),
    runProfile: () => session.startRun('runProfile'),
    runRelease: () => session.startRun('runRelease'),
    attach: () => session.startRun('attach'),
    stop: () => session.control('stop'),
    hotReload: () => session.control('reload'),
    hotRestart: () => session.control('restart'),
    nextDevice: () => session.nextDevice(),
    rerun: () => session.rerun(),
    copyVmServiceUri: () => session.copyUri('vm'),
    copyDtdUri: () => session.copyUri('dtd'),
    pubGetAll: () => session.allProjects('get'),
    cleanAll: () => session.allProjects('clean'),
    openInXcode: () => session.openInXcode(),
    openInAndroidStudio: () => session.openInAndroidStudio(),
    widgetPreview: () => session.widgetPreview(),
    openSidebar: () => session.openSidebar()
  }

  for (const [id, action] of Object.entries(actions)) orca.commands.register(`flutter.${id}`, action)

  async function panelAction(action) {
    try {
      return { message: (await action()) ?? null }
    } catch (error) {
      if (!(error instanceof TabUnavailable) || !error.externalUrl) throw error
      return { message: error.message, externalUrl: error.externalUrl }
    }
  }

  // The panel is a trust boundary: only ids from the table run, never an arbitrary string.
  orca.panels.handle('flutter.do', async ({ id, workspaceId }) => {
    if (workspaceId && session.snapshot().workspaceId !== workspaceId) throw new Error('Workspace changed. Try again.')
    if (id === 'runDebug') return panelAction(() => session.startRun('runDebug'))
    if (!Object.hasOwn(actions, id)) throw new Error(`Unknown Flutter command: ${id}`)
    return panelAction(actions[id])
  })
  orca.panels.handle('flutter.build', (input) => session.startBuild(input))
  orca.panels.handle('flutter.cancelBuild', (input) => session.cancelBuild(input?.workspaceId))
  orca.panels.handle('flutter.context', (input) => session.context(input?.rescan === true))
  orca.panels.handle('flutter.selectPackage', ({ name, workspaceId }) => session.selectPackage(name, workspaceId))
  orca.panels.handle('flutter.devices', async () => ({ devices: await session.devices(), ...session.snapshot() }))
  orca.panels.handle('flutter.launchConfigurations', () => session.launchConfigurations())
  orca.panels.handle('flutter.selectConfiguration', async ({ name, workspaceId }) => ({ message: await session.selectConfiguration(name, workspaceId) }))
  orca.panels.handle('flutter.selectDevice', async ({ id, workspaceId }) => ({ message: await session.selectDevice(id, workspaceId) }))
  orca.panels.handle('flutter.emulators', async () => ({ emulators: await session.emulators() }))
  orca.panels.handle('flutter.launchEmulator', async ({ id }) => ({ message: await session.launchEmulator(id) }))
  orca.panels.handle('flutter.openDevToolsPage', ({ page }) => panelAction(() => session.openDevToolsPage({ page })))
  orca.panels.handle('flutter.project', (input) => session.project(input?.platformTypes))
  orca.panels.handle('flutter.enablePlatform', async ({ platform }) => ({ message: await session.enablePlatform(platform) }))
  orca.panels.handle('flutter.analyze', () => session.analyze())
  orca.panels.handle('flutter.openFile', async ({ path }) => ({ message: await session.openFile(path) }))

  // Runs on an explicit save from an editor tab (not autosave), before the file is written.
  const reloadTimers = new Map()
  orca.hooks.on('editor.save.before', async (event, next) => {
    if (!event.path.endsWith('.dart')) return
    const reload = session.reloadForSave(event)
    let result
    if ((await orca.settings.get('formatOnSave')) === true) {
      const dir = dirname(event.path)
      const formatted = await formatDart(dartCommand(dir, await sdkMode(orca)), event.text, dir)
      if (formatted !== null && formatted !== event.text) result = next({ ...event, text: formatted })
    }
    if (reload && (await orca.settings.get('hotReloadOnSave')) !== false) {
      const previous = reloadTimers.get(event.workspaceId)
      clearTimeout(previous?.timer)
      if (previous?.reload.owner === reload.owner && previous.reload.fullRestart) reload.fullRestart = true
      const timer = setTimeout(() => {
        reloadTimers.delete(event.workspaceId)
        reload().catch((e) => orca.log(String(e?.message ?? e)))
      }, 700)
      reloadTimers.set(event.workspaceId, { timer, reload })
    }
    return result
  })

  process.on('exit', () => session.dispose())
  await session.init()
  orca.events.on('workspace.changed', ({ context }) => session.focus(context?.workspaceId ?? null))
}
