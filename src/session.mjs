import { exec, execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  DEVTOOLS_PAGES,
  isInside,
  enablablePlatforms,
  packageRoots,
  parseExtensionName,
  PLATFORMS,
  parseAnalyze,
  parseDevices,
  parseEmulators,
  validDeviceId
} from './run.mjs'
import { killStale, killTree, pageUrl, startTooling } from './dtd.mjs'
import { callExtension, cancelInspect, toggle as toggleVm, vmWsUrl } from './vm.mjs'
import { dartCommand, flutterCommand, SDK_MODES } from './sdk.mjs'
import { configuredDevice, launchConfigurations as parseLaunchConfigurations, shellQuote } from './launch.mjs'
import { FlutterMachine } from './machine.mjs'
import { refreshMode } from './agent.mjs'
import { launchPlan } from './launch-plan.mjs'
import { buildPlan, LocalBuild } from './build.mjs'
import { flutterProjects } from './projects.mjs'

const execAsync = promisify(exec)
const execFileAsync = promisify(execFile)

// The `orca` CLI opens a browser tab inside Orca (`orca tab create`). Where it lives depends on the install.
const ORCA_CLIS = [process.env.ORCA_CLI, '/Applications/Orca.app/Contents/Resources/bin/orca', 'orca'].filter(Boolean)

// Tab titles like the Dart-Code views: "Flutter DevTools: Inspector", extensions by name.
const pageTitle = (page) => {
  const known = DEVTOOLS_PAGES.find((p) => p.id === page)
  return `Flutter DevTools: ${known ? known.title.replace(/^Flutter /, '') : page.replace(/_ext$/, '')}`
}

// Pages DevTools can show without a running app (Dart-Code isStaticTool).
const STATIC_PAGES = ['deep-links']

// Runs the orca CLI (see ORCA_CLIS) and returns its stdout.
async function orcaCli(args) {
  let last
  for (const cli of ORCA_CLIS) {
    try {
      return (await execFileAsync(cli, args, { timeout: 20_000, windowsHide: true })).stdout
    } catch (error) {
      // Only retry discovery. A CLI that responded has already attempted the command.
      if (error.code !== 'ENOENT') throw error
      last = error
    }
  }
  throw last ?? new Error('orca CLI not found')
}

// A browser tab shows the page title, and DevTools pages have none (the tab would show the url). Waits for the
// page to load, then sets the title and keeps it when the page tries to change it.
async function titleTab(pageId, worktree, title) {
  const where = worktree ? ['--worktree', `path:${worktree}`] : []
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 750))
    const tabs = JSON.parse(await orcaCli(['tab', 'list', ...where, '--json'])).result?.tabs ?? []
    const tab = tabs.find((t) => t.browserPageId === pageId)
    if (!tab) return // closed meanwhile
    if (!tab.loaded) continue
    if (!tab.active) await orcaCli(['tab', 'switch', '--page', pageId, ...where])
    const expression = `(() => { const t = ${JSON.stringify(title)}; const set = () => { if (document.title !== t) document.title = t }; set(); new MutationObserver(set).observe(document.head, { childList: true, subtree: true, characterData: true }) })()`
    await orcaCli(['eval', '--expression', expression, ...where])
    return
  }
}

// `worktree` is the workspace folder: without it Orca uses the worktree of the calling process, which is not ours.
// `title` names the tab; it is set after the page loads, without making the caller wait.
export async function openOrcaTab(url, { split, worktree, title } = {}, cli = orcaCli) {
  const args = ['tab', 'create', '--url', url, '--json', ...(split ? ['--split', split] : []), ...(worktree ? ['--worktree', `path:${worktree}`] : [])]
  let id
  try {
    const reply = JSON.parse(await cli(args))
    if (!reply.ok) throw new Error(reply.error?.code)
    id = reply.result?.browserPageId
  } catch (error) {
    const disabled = [error.stdout, error.stderr, error.message].some((text) => text?.includes('browser_use_disabled'))
    throw new TabUnavailable(url, disabled)
  }
  if (title && id) void titleTab(id, worktree, title).catch(() => {})
}

// Keep VM service tokens out of error messages, logs and panel text. The user must click to open the link.
export class TabUnavailable extends Error {
  constructor(url, disabled) {
    super(disabled ? 'Agent Browser Use is off in Orca.' : 'Orca could not open a browser tab.')
    const target = URL.parse(url)
    if (target?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) &&
        target.port && !target.username && !target.password) this.externalUrl = target.href
  }
}

// The panel can override the mode configured in launch.json.
const RUN_KINDS = {
  runDebug: { title: 'Flutter: Run', args: 'run --debug', mode: 'debug' },
  run: { title: 'Flutter: Run', args: 'run', mode: 'debug' },
  runProfile: { title: 'Flutter: Run (Profile)', args: 'run --profile', mode: 'profile' },
  runRelease: { title: 'Flutter: Run (Release)', args: 'run --release', mode: 'release' },
  attach: { title: 'Flutter: Attach', args: 'attach', mode: 'debug' }
}

// The sdkMode setting: `auto` follows the project's FVM pin, `fvm` and `flutter` force one.
export async function sdkMode(orca) {
  const mode = await orca.settings.get('sdkMode')
  return SDK_MODES.includes(mode) ? mode : 'auto'
}

async function workspaceContext(orca) {
  const ctx = await orca.host.call('workspace.readContext', {})
  if (!ctx?.workspaceId) throw new Error('Focus a workspace first')
  const { workspaces } = await orca.host.call('workspace.list', {})
  const ws = workspaces.find((w) => w.id === ctx.workspaceId)
  // shortcut: FVM is detected only on this machine; SSH and runtime workspaces use plain `flutter`. Revisit with remote support.
  const path = !ws?.hostId || ws.hostId === 'local' ? (ws?.path ?? null) : null
  const mode = await sdkMode(orca)
  return { id: ctx.workspaceId, path, mode, flutter: flutterCommand(path, mode), dart: dartCommand(path, mode) }
}

// With enter: false the command is typed but not run, so the user can finish it (e.g. the project name).
async function openTerminal(orca, workspaceId, title, text, { enter = true } = {}) {
  const params = { workspaceId, title }
  const { terminalId } = await orca.host.call('terminal.create', enter ? { ...params, command: text } : params)
  if (!enter) await orca.host.call('terminal.sendText', { terminalId, text, enter: false })
  await orca.host.call('terminal.focus', { terminalId })
  return terminalId
}

// The command is built only from constants (`flutter`, `fvm flutter`, `dart`, `fvm dart` and fixed arguments),
// so running it through the shell is safe. Used for quick commands whose output the worker reads.
function runHere(command, ws, { timeout = 60_000 } = {}) {
  if (!ws.path) throw new Error('This needs a local workspace')
  return execAsync(command, { cwd: ws.path, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true })
}

// Inactive workspaces keep their own Flutter process. Only the focused one updates the panel.
export function createSession(orca, onChange, spawnFlutter = spawn, onLaunch = null) {
  let device = null
  const runs = new Map()
  const builds = new Map()
  const building = (id) => ['building', 'cancelling'].includes(builds.get(id)?.state)
  const lastKind = new Map()
  const launching = new Set()

  let workspaceId = null
  const preferences = new Map()
  let discovery = null
  let projects = []
  const packageName = () => projects.includes(preferences.get(workspaceId)?.packageName) ? preferences.get(workspaceId).packageName : projects[0]

  async function focusedWorkspace() {
    const ws = await workspaceContext(orca)
    if (ws.id !== workspaceId) throw new Error('Workspace changed. Try again.')
    await discovery
    if (ws.id !== workspaceId) throw new Error('Workspace changed. Try again.')
    const name = packageName()
    const path = name && ws.path ? join(ws.path, name) : ws.path
    return { ...ws, workspaceRoot: ws.path, path, flutter: flutterCommand(path, ws.mode), dart: dartCommand(path, ws.mode) }
  }

  async function context(rescan = false) {
    const id = (await orca.host.call('workspace.readContext', {}))?.workspaceId ?? null
    if (id !== workspaceId || rescan) focus(id, rescan)
    await discovery
    return snapshot()
  }

  async function selectPackage(name, id) {
    if (id !== workspaceId || !projects.includes(name)) throw new Error('Select a package in the current workspace.')
    if (activeRun() || building(id)) throw new Error('Stop Flutter or the build before switching packages.')
    builds.delete(id)
    await remember(id, { packageName: name, configuration: null })
    return snapshot()
  }
  const activeRun = (id = workspaceId) => {
    const run = runs.get(id)
    return run && !run.done ? run : null
  }
  function snapshot() {
    const run = activeRun()
    const output = runs.get(workspaceId)
    return {
      workspaceId, projects, packageName: packageName() ?? null, device, configuration,
      build: builds.get(workspaceId)?.snapshot() ?? null,
      state: run?.state ?? 'idle', progress: run?.progress ?? '', error: output?.error ?? '',
      logs: output?.logs.slice(-25).map((line) => line.slice(0, 400)) ?? [],
      session: run ? { title: run.title, device: run.device, mode: run.mode, canReload: run.supportsRestart !== false } : null
    }
  }
  let tooling = null // Promise of { client, dtd, baseUrl, root, stop }: DTD + DevTools server, started on first use
  let preview = null // { child, url } of `flutter widget-preview start`
  let configuration = null // name of the .vscode/launch.json entry Run appends args from
  let announced = '' // the debug session last sent to DTD, to send only changes
  let registeredVm = null

  // Orca can stop the worker without a chance to clean up, so the pids of what we started are kept and killed next time.
  const rememberPids = (pids) => orca.storage.set('pids', pids.filter(Boolean))

  async function init() {
    killStale(await orca.storage.get('pids'))
    await orca.storage.set('pids', [])
    // Do not assign legacy global picks (including preLaunchTask) to an arbitrary project.
    const saved = await orca.storage.get('workspacePreferences')
    for (const [id, value] of Object.entries(saved ?? {})) {
      const d = value?.device
      preferences.set(id, {
        packageName: typeof value?.packageName === 'string' ? value.packageName : null,
        device: d && validDeviceId(d.id) && typeof d.name === 'string' ? { id: d.id, name: d.name } : null,
        configuration: typeof value?.configuration === 'string' ? value.configuration : null
      })
    }
    await context(true)
  }

  function focus(id, force = false) {
    if (id === workspaceId && !force) return
    workspaceId = id
    projects = []
    const scan = async () => {
      if (!id) return []
      const { workspaces = [] } = await orca.host.call('workspace.list', {})
      const ws = workspaces.find((w) => w.id === id)
      return flutterProjects(ws?.hostId && ws.hostId !== 'local' ? null : ws?.path)
    }
    const pending = scan().catch(() => [])
    discovery = pending
    void pending.then((found) => {
      if (pending !== discovery) return
      projects = found
      onChange()
    })
    device = preferences.get(id)?.device ?? null
    configuration = preferences.get(id)?.configuration ?? null
    onChange()
    void syncTooling()
  }

  async function remember(id, patch) {
    const value = { ...preferences.get(id), ...patch }
    preferences.set(id, value)
    if (workspaceId === id) {
      device = value.device ?? null
      configuration = value.configuration ?? null
      onChange()
      void syncTooling()
    }
    await orca.storage.set('workspacePreferences', Object.fromEntries(preferences))
  }

  async function runCommand({ tool, title, args, enter }) {
    const ws = await focusedWorkspace(orca)
    const cd = ws.path && ws.path !== ws.workspaceRoot ? `cd ${shellQuote(ws.path)} && ` : ''
    const text = `${cd}${ws[tool]} ${args}`
    await openTerminal(orca, ws.id, title, text, { enter: enter !== false })
    return text
  }

  async function devices(workspace) {
    const ws = workspace ?? await focusedWorkspace(orca)
    const { stdout } = await runHere(`${ws.flutter} devices --machine`, ws)
    return parseDevices(stdout)
  }

  // The Dart and Flutter entries of the workspace's .vscode/launch.json, with their preLaunchTask command.
  function launchList(ws) {
    if (!ws.path) return []
    const read = (file) => {
      try {
        return readFileSync(join(ws.path, '.vscode', file), 'utf8')
      } catch {
        return null
      }
    }
    try {
      return parseLaunchConfigurations(read('launch.json'), read('tasks.json'))
    } catch (error) {
      throw new Error(`Invalid .vscode/launch.json or tasks.json: ${error.message}`)
    }
  }

  async function configurations() {
    const ws = await focusedWorkspace(orca)
    const configurations = launchList(ws)
    const selected = preferences.get(ws.id)?.configuration
    return {
      workspaceId: ws.id,
      configurations: configurations.map((c) => ({
        name: c.name, program: c.program ?? null, preCommand: c.preCommand,
        deviceId: configuredDevice(c) ?? null, flutterMode: c.flutterMode ?? null
      })),
      selected: configurations.some((c) => c.name === selected) ? selected : null
    }
  }

  async function selectConfiguration(name, expectedId) {
    const ws = await focusedWorkspace(orca)
    if (expectedId && expectedId !== ws.id) throw new Error('Workspace changed. Select the configuration again.')
    if (!name) {
      await remember(ws.id, { configuration: null })
      return 'Default configuration'
    }
    const found = launchList(ws).find((c) => c.name === name)
    if (!found) throw new Error(`Launch configuration not found: ${name}`)
    await remember(ws.id, { configuration: found.name })
    // Show the project's shell command at selection time.
    return `Configuration: ${found.name}${found.preCommand ? ` (runs \`${found.preCommand}\` before flutter run)` : ''}`
  }

  async function choose(ws, next) {
    await remember(ws.id, { device: { id: next.id, name: next.name } })
    return `Device: ${next.name}`
  }

  async function selectDevice(id, expectedId) {
    const ws = await focusedWorkspace(orca)
    if (expectedId && expectedId !== ws.id) throw new Error('Workspace changed. Select the device again.')
    const found = (await devices(ws)).find((d) => d.id === id)
    if (!found) throw new Error(`Device not found: ${id}`)
    return choose(ws, found)
  }

  async function nextDevice() {
    const ws = await focusedWorkspace(orca)
    const list = await devices(ws)
    if (list.length === 0) throw new Error('No devices found. Start an emulator or connect a device.')
    const at = list.findIndex((d) => d.id === preferences.get(ws.id)?.device?.id)
    return choose(ws, list[(at + 1) % list.length])
  }

  async function emulators() {
    const ws = await focusedWorkspace(orca)
    const { stdout } = await runHere(`${ws.flutter} emulators`, ws)
    return parseEmulators(stdout)
  }

  async function launchEmulator(id) {
    if (!validDeviceId(id)) throw new Error(`Invalid emulator id: ${id}`)
    return runCommand({ tool: 'flutter', title: 'Flutter: Launch Emulator', args: `emulators --launch ${id}` })
  }

  async function startBuild(input) {
    const ws = await focusedWorkspace()
    const name = preferences.get(ws.id)?.configuration ?? null
    if (!ws.path || !packageName() || ws.id !== input.workspaceId || packageName() !== input.packageName || name !== input.configuration) {
      throw new Error('Project or configuration changed. Refresh and try again.')
    }
    if (building(ws.id) || launching.has(ws.id) || activeRun(ws.id)) throw new Error('Stop the current run or build first.')
    const config = name ? launchList(ws).find((c) => c.name === name) : { args: [] }
    if (!config) throw new Error('Select an existing launch configuration.')
    const plan = buildPlan(ws, config, input.target, input.mode)
    const job = new LocalBuild(plan, () => {
      if (workspaceId === ws.id && builds.get(ws.id) === job) onChange()
    }, spawnFlutter)
    builds.set(ws.id, job)
    job.start()
    return job.snapshot()
  }

  function cancelBuild(id) {
    if (!id || id !== workspaceId || !building(id)) throw new Error('No active build in this workspace.')
    builds.get(id).cancel()
    return builds.get(id).snapshot()
  }

  async function startRun(kindId = 'run') {
    const id = workspaceId
    if (!id) throw new Error('Focus a Flutter workspace first.')
    if (building(id)) throw new Error('Wait for the local build to finish.')
    if (launching.has(id) || activeRun(id)) throw new Error('Flutter is already active in this workspace.')
    launching.add(id)
    try {
      const ws = await focusedWorkspace()
      if (ws.id !== id || !ws.path || !packageName()) throw new Error('Select a local Flutter project first.')
      return await launch(ws, kindId)
    } finally {
      launching.delete(id)
    }
  }

  async function launch(ws, kindId) {
    const kind = RUN_KINDS[kindId]
    const { configuration, device } = preferences.get(ws.id) ?? {}
    const chosen = configuration ? launchList(ws).find((c) => c.name === configuration) : null
    if (configuration && !chosen) {
      await remember(ws.id, { configuration: null })
      throw new Error('The saved launch configuration was removed. Select another one or run again for defaults.')
    }
    const plan = launchPlan(chosen ?? { args: [] }, ws, kind, device, ws.mode)
    if (plan.deviceId === device?.id) plan.device = device?.name
    if (plan.deviceId && [...runs.values()].some((r) => !r.done && r.deviceId === plan.deviceId && r.root === plan.cwd)) {
      throw new Error('This project is already running on that device.')
    }
    const run = new FlutterMachine(plan, () => {
      if (runs.get(ws.id) !== run || workspaceId !== ws.id) return
      onChange()
      void syncTooling()
    }, spawnFlutter)
    runs.set(ws.id, run)
    lastKind.set(ws.id, kindId)
    run.start()
    onChange()
    if (run.done) throw new Error(run.error)
    if (onLaunch) await onLaunch(run)
  }

  async function control(action, id = workspaceId) {
    const run = activeRun(id)
    if (!run) throw new Error('Nothing is running in this workspace.')
    const ctx = await orca.host.call('workspace.readContext', {})
    if (ctx?.workspaceId !== id || workspaceId !== id || activeRun(id) !== run) throw new Error('Flutter session changed. Try again.')
    if (action === 'stop') {
      await run.stop()
      if (run.error) throw new Error(run.error)
      return 'Stopped'
    }
    return run.restart(action === 'restart')
  }

  function reloadForSave({ workspaceId: id, path }) {
    const run = activeRun(id)
    if (!run || run.mode !== 'debug' || !isInside(run.root, path)) return null
    const refresh = async () => {
      if (activeRun(id) === run && run.state === 'running') await run.restart(refresh.fullRestart, 'save')
    }
    refresh.fullRestart = refreshMode(run.root, [path]) === 'restart'
    refresh.owner = run
    return refresh
  }

  // `dart analyze` exits non-zero when it finds problems, but the report is still on stdout.
  async function analyze() {
    const ws = await focusedWorkspace(orca)
    let stdout
    try {
      ;({ stdout } = await runHere(`${ws.dart} analyze --format=machine`, ws, { timeout: 120_000 }))
    } catch (error) {
      if (typeof error.stdout !== 'string' || error.stdout === '') throw error
      stdout = error.stdout
    }
    const problems = parseAnalyze(stdout).map((p) => ({ ...p, display: relative(ws.path, p.file).replaceAll('\\', '/') }))
    return { problems }
  }

  // The panel sends the path, so only files inside the focused workspace are opened.
  async function openFile(file) {
    const ws = await focusedWorkspace(orca)
    if (!ws.path || typeof file !== 'string' || !isInside(ws.path, file)) {
      throw new Error('That file is not in the focused workspace')
    }
    const shown = relative(ws.path, file).replaceAll('\\', '/')
    // shortcut: the docs do not say whether editor.open takes an absolute or a workspace-relative path; try both.
    try {
      await orca.host.call('editor.open', { workspaceId: ws.id, path: file })
    } catch {
      await orca.host.call('editor.open', { workspaceId: ws.id, path: shown })
    }
    return `Opened ${shown}`
  }

  // Platforms the project lacks ("Enable web for this project") and DevTools extensions shipped by its packages.
  async function project(platformTypes = []) {
    const ws = await focusedWorkspace(orca)
    if (!ws.path || !existsSync(join(ws.path, 'pubspec.yaml'))) return { platforms: [], extensions: [] }
    const present = readdirSync(ws.path, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    const extensions = []
    try {
      const dir = join(ws.path, '.dart_tool')
      for (const root of packageRoots(readFileSync(join(dir, 'package_config.json'), 'utf8'), dir)) {
        try {
          const name = parseExtensionName(readFileSync(join(root, 'extension', 'devtools', 'config.yaml'), 'utf8'))
          if (name && !extensions.includes(name)) extensions.push(name)
        } catch {
          // package without an extension
        }
      }
    } catch {
      // no package_config.json yet: pub get has not run
    }
    return { platforms: enablablePlatforms(present, Array.isArray(platformTypes) ? platformTypes : []), extensions: extensions.sort() }
  }

  // Same steps as Dart-Code enablePlatformType: `flutter config --enable-<p>` if it is set to false,
  // then `flutter create --platforms <p> --empty .` in the project.
  async function enablePlatform(platform) {
    if (!PLATFORMS.includes(platform)) throw new Error(`Unknown platform: ${platform}`)
    const ws = await focusedWorkspace(orca)
    try {
      const { stdout } = await runHere(`${ws.flutter} config --machine`, ws)
      if (JSON.parse(stdout.slice(stdout.indexOf('{')))[`enable-${platform}`] === false) {
        await runHere(`${ws.flutter} config --enable-${platform}`, ws)
      }
    } catch {
      // keep going: create will say if the platform is unavailable
    }
    return runCommand({ tool: 'flutter', title: `Flutter: Enable ${platform}`, args: `create --platforms ${platform} --empty .` })
  }

  // The Editor service DevTools pages (editor sidebar, property editor) call, as in Dart-Code tooling_daemon.ts.
  const debugSessions = (id = workspaceId) => {
    const run = activeRun(id)
    return run?.appId
      ? [
          {
            id: run.appId,
            name: run.title,
            // DTD only accepts the websocket form (http://... gives "Connection failed").
            vmServiceUri: run.links.vmService ? (vmWsUrl(run.links.vmService) ?? undefined) : undefined,
            flutterMode: run.mode,
            flutterDeviceId: run.deviceId,
            debuggerType: 'Flutter',
            projectRootPath: run.root
          }
        ]
      : []
  }

  async function editorDevices(ws) {
    const present = new Set(readdirSync(ws.path, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name))
    const hasProject = existsSync(join(ws.path, 'pubspec.yaml'))
    return (await devices()).map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      platformType: d.platformType ?? undefined,
      category: { android: 'mobile', ios: 'mobile', web: 'web' }[d.platformType] ?? 'desktop',
      emulator: /^emulator-|simulator/i.test(d.id) || /gphone|sdk |simulator/i.test(d.name),
      ephemeral: false,
      supported: !hasProject || !d.platformType || present.has(d.platformType)
    }))
  }

  async function registerEditor(t, ws) {
    const { client } = t
    const ok = { type: 'Success' }
    await Promise.all([
      client.registerService('Editor', 'getDevices', async () => ({
        type: 'GetDevicesResult',
        devices: await editorDevices(ws),
        selectedDeviceId: device?.id
      })),
      client.registerService('Editor', 'getDebugSessions', () => ({ type: 'GetDebugSessionsResult', debugSessions: debugSessions(ws.id) })),
      // shortcut: Orca gives plugins no cursor events, so there is no active location for the property editor.
      client.registerService('Editor', 'getActiveLocation', () => ({ type: 'ActiveLocation', selections: [] })),
      client.registerService('Editor', 'selectDevice', async ({ deviceId }) => {
        if (typeof deviceId === 'string') await selectDevice(deviceId, ws.id)
        return ok
      }),
      client.registerService('Editor', 'enablePlatformType', async ({ platformType }) => {
        await enablePlatform(platformType)
        return ok
      }),
      client.registerService('Editor', 'hotReload', async () => (await control('reload', ws.id), ok)),
      client.registerService('Editor', 'hotRestart', async () => (await control('restart', ws.id), ok)),
      client.registerService('Editor', 'navigateToCode', async ({ uri }) => {
        if (typeof uri !== 'string' || !uri.startsWith('file:')) throw new Error('Unsupported URI scheme')
        await openFile(fileURLToPath(uri))
        return ok
      }),
      client.registerService(
        'Editor',
        'openDevToolsPage',
        async (params) => (await openDevToolsPage(params), ok),
        { supportsForceExternal: true }
      )
    ])
    // Lets DevTools find the project's packages and their DevTools extensions.
    await client.setWorkspaceRoots([pathToFileURL(ws.path).toString()])
  }

  // DTD and the DevTools server are tied to a workspace (its roots decide which extensions DevTools finds),
  // so a different focused workspace gets its own.
  async function ensureTooling() {
    const ws = await focusedWorkspace(orca)
    if (!ws.path) throw new Error('DevTools needs a local workspace')
    if (tooling) {
      const current = await tooling.catch(() => null)
      if (current?.workspaceId === ws.id && current.root === ws.path && current.client.open) return current
      current?.stop()
      tooling = null
      announced = ''
      registeredVm = null
    }
    tooling = (async () => {
      const t = await startTooling({ dart: ws.dart, cwd: ws.path })
      await rememberPids(t.pids)
      try {
        await registerEditor(t, ws)
      } catch (error) {
        t.stop()
        throw error
      }
      return { ...t, root: ws.path, workspaceRoot: ws.workspaceRoot, workspaceId: ws.id }
    })().catch((error) => {
      tooling = null
      throw error
    })
    return tooling
  }

  // Tells DTD about the selected device and the debug session, so the sidebar and DevTools follow them.
  async function syncTooling() {
    if (!tooling) return
    let t
    try {
      t = await tooling
    } catch {
      return
    }
    if (t.workspaceId !== workspaceId) return
    const state = JSON.stringify({ d: device?.id, s: debugSessions() })
    if (state === announced) return
    const before = announced ? JSON.parse(announced) : { s: [] }
    announced = state
    t.client.postEvent('deviceSelected', { deviceId: device?.id })
    const [now] = debugSessions()
    const [was] = before.s
    if (now && !was) t.client.postEvent('debugSessionStarted', { debugSession: now })
    else if (now) t.client.postEvent('debugSessionChanged', { debugSession: now })
    else if (was) t.client.postEvent('debugSessionStopped', { debugSessionId: was.id })
    const vm = now?.vmServiceUri ?? null
    if (vm !== registeredVm) {
      const old = registeredVm
      registeredVm = vm
      if (old) await t.client.unregisterVmService(old).catch(() => {})
      if (vm) await t.client.registerVmService(vm, now.name).catch((e) => orca.log(String(e?.message ?? e)))
    }
  }

  async function openSidebar() {
    const t = await ensureTooling()
    await openOrcaTab(pageUrl(t.baseUrl, 'editorSidebar', { ide: true }), { split: 'right', worktree: t.workspaceRoot, title: 'Flutter Sidebar' })
    return 'Opened the Flutter sidebar'
  }

  // `page` is a DevTools route: inspector, memory, ..., or <extension>_ext.
  async function openDevToolsPage({ page = 'inspector', debugSessionId, requiresDebugSession } = {}) {
    if (typeof page !== 'string' || !/^[A-Za-z0-9_-]+$/.test(page)) throw new Error(`Invalid DevTools page: ${String(page)}`)
    const t = await ensureTooling()
    const run = activeRun(t.workspaceId)
    if (t.workspaceId !== workspaceId || (debugSessionId && debugSessionId !== run?.appId)) throw new Error('Flutter session changed.')
    const vm = STATIC_PAGES.includes(page) || !run?.links.vmService ? undefined : (vmWsUrl(run.links.vmService) ?? undefined)
    if (requiresDebugSession && !vm) throw new Error('Run the app first')
    await openOrcaTab(pageUrl(t.baseUrl, page, { vmServiceUri: vm }), { worktree: t.workspaceRoot, title: pageTitle(page) })
    return `Opened DevTools ${page}`
  }

  // Dart-Code widget_preview_server.ts: the preview is served by `flutter widget-preview start --machine --web-server`
  // wired to the same DTD and DevTools server, and shown in a view instead of Chrome.
  async function widgetPreview() {
    const ws = await focusedWorkspace()
    if (preview && preview.child.exitCode === null) {
      if (preview.root === ws.path) {
        await openOrcaTab(preview.url, { worktree: ws.workspaceRoot, title: 'Flutter Widget Preview' })
        return 'Opened the widget preview'
      }
      killTree(preview.child.pid)
      preview = null
    }
    const t = await ensureTooling()
    const args = `widget-preview start --machine --web-server --dtd-url ${t.dtd.uri} --devtools-server-address ${t.baseUrl}`
    const child = spawn(`${ws.flutter} ${args}`, { cwd: ws.path, shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    await rememberPids([...((await orca.storage.get('pids')) ?? []), child.pid])
    const url = await new Promise((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error('The widget preview did not start in 3 minutes')), 180_000)
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        let at
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at).trim()
          buffer = buffer.slice(at + 1)
          try {
            for (const event of JSON.parse(line)) {
              if (event.event === 'widget_preview.started' && typeof event.params?.url === 'string') {
                clearTimeout(timer)
                resolve(event.params.url)
              }
            }
          } catch {
            // build output, not an event
          }
        }
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`flutter widget-preview exited with code ${code}`))
      })
    }).catch((error) => {
      killTree(child.pid)
      throw error
    })
    preview = { child, url, root: ws.path }
    await openOrcaTab(url, { worktree: ws.workspaceRoot, title: 'Flutter Widget Preview' })
    return 'Opened the widget preview'
  }

  async function screenshot() {
    const run = activeRun()
    if (!run?.deviceId || !validDeviceId(run.deviceId)) throw new Error('Run Flutter on a device first.')
    const { stdout } = await execFileAsync(run.plan.file, [...(run.plan.file === 'fvm' ? ['flutter'] : []), 'screenshot', '-d', run.deviceId], { cwd: run.root, timeout: 30000 })
    return stdout.trim() || 'Screenshot saved'
  }

  async function vm(name) {
    const uri = activeRun()?.links.vmService
    if (!uri) throw new Error('Nothing is running. Run the app first.')
    if (name === 'dumpWidgets' || name === 'dumpRenderTree') {
      const run = activeRun()
      const result = await callExtension(uri, name === 'dumpWidgets' ? 'ext.flutter.debugDumpApp' : 'ext.flutter.debugDumpRenderTree', {})
      for (const line of String(result?.data ?? '').split('\n')) run.log(line)
      return 'See Run output'
    }
    if (name === 'cancelInspectWidget') {
      await cancelInspect(uri)
      return 'Widget inspection off'
    }
    return `${name}: ${await toggleVm(uri, name)}`
  }

  // Dart-Code dart.rerunLastDebugSession: stop the run (if any) and start the same kind again.
  async function rerun() {
    const id = workspaceId
    if (activeRun()) await control('stop', id)
    if (workspaceId !== id) throw new Error('Workspace changed during rerun.')
    return startRun(lastKind.get(id))
  }

  async function copyUri(what) {
    const value = what === 'dtd' ? (await ensureTooling()).dtd.uri : activeRun()?.links.vmService
    if (!value) throw new Error(what === 'dtd' ? 'No DTD' : 'No VM service. Run the app first.')
    const tool = { darwin: ['pbcopy', []], win32: ['clip', []] }[process.platform] ?? ['xclip', ['-selection', 'clipboard']]
    await new Promise((resolve, reject) => {
      const child = spawn(tool[0], tool[1], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${tool[0]} exited with ${code}`))))
      child.stdin.end(value)
    })
    return 'URI copied'
  }

  // Folders with a pubspec.yaml under the workspace, up to 3 levels deep (Dart-Code projectSearchDepth is 5).
  function projectFolders(root, depth = 3) {
    const skip = new Set(['node_modules', 'build', 'ios', 'android', 'macos', 'linux', 'windows', 'web', 'submodules'])
    const found = []
    const walk = (dir, level) => {
      if (existsSync(join(dir, 'pubspec.yaml'))) found.push(dir)
      if (level >= depth) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && !skip.has(entry.name)) walk(join(dir, entry.name), level + 1)
      }
    }
    walk(root, 0)
    return found
  }

  const isFlutterProject = (dir) => /^\s+sdk:\s*flutter\s*$/m.test(readFileSync(join(dir, 'pubspec.yaml'), 'utf8'))

  // Dart-Code flutter.packages.get.all and flutter.clean.all.
  async function allProjects(task) {
    const ws = await focusedWorkspace(orca)
    if (!ws.path) throw new Error('This needs a local workspace')
    const projects = projectFolders(ws.workspaceRoot).filter(isFlutterProject)
    if (projects.length === 0) throw new Error('No Flutter projects found in this workspace')
    const args = task === 'clean' ? 'clean' : 'pub get'
    const failed = []
    for (const dir of projects) {
      try {
        await execAsync(`${ws.flutter} ${args}`, { cwd: dir, timeout: 300_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true })
      } catch {
        failed.push(basename(dir))
      }
    }
    const done = projects.length - failed.length
    if (failed.length) throw new Error(`flutter ${args} failed in: ${failed.join(', ')} (${done} ok)`)
    return `flutter ${args}: ${done} project${done === 1 ? '' : 's'}`
  }

  // Dart-Code flutter.openInXcode: the iOS workspace, else the macOS one.
  async function openInXcode() {
    if (process.platform !== 'darwin') throw new Error('Xcode is only available on macOS')
    const ws = await focusedWorkspace(orca)
    const target = ['ios', 'macos'].map((p) => join(ws.path ?? '', p, 'Runner.xcworkspace')).find((p) => existsSync(p))
    if (!target) throw new Error('No ios/Runner.xcworkspace or macos/Runner.xcworkspace in this workspace')
    await execFileAsync('open', [target])
    return `Opened ${relative(ws.path, target)}`
  }

  // Dart-Code flutter.openInAndroidStudio, with the Android Studio `flutter config` knows about.
  async function openInAndroidStudio() {
    const ws = await focusedWorkspace(orca)
    const android = join(ws.path ?? '', 'android')
    if (!existsSync(android)) throw new Error('No android folder in this workspace')
    const { stdout } = await runHere(`${ws.flutter} config --machine`, ws)
    const dir = JSON.parse(stdout.slice(stdout.indexOf('{')))['android-studio-dir']
    if (typeof dir !== 'string') throw new Error('Android Studio not found. Run: flutter config --android-studio-dir <path>')
    if (process.platform === 'darwin') await execFileAsync('open', ['-a', dirname(dir), android])
    else {
      const studio = join(dir, 'bin', process.platform === 'win32' ? 'studio64.exe' : 'studio.sh')
      if (!existsSync(studio)) throw new Error(`Android Studio not found at ${studio}`)
      // The IDE runs until the user closes it, so start it detached instead of waiting for it to exit.
      const child = spawn(studio, [android], { detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
    }
    return 'Opened android in Android Studio'
  }

  function dispose() {
    for (const build of builds.values()) build.cancel()
    for (const run of runs.values()) if (!run.done) run.signal('SIGTERM')
    if (preview) killTree(preview.child.pid)
    tooling?.then((t) => t.stop()).catch(() => {})
  }

  return {
    init,
    focus,
    context,
    selectPackage,
    snapshot,
    runCommand,
    devices,
    launchConfigurations: configurations,
    selectConfiguration,
    selectDevice,
    nextDevice,
    emulators,
    launchEmulator,
    startRun,
    startBuild,
    cancelBuild,
    control,
    reloadForSave,
    analyze,
    openFile,
    project,
    enablePlatform,
    widgetPreview,
    openSidebar,
    openDevToolsPage,
    vm,
    screenshot,
    rerun,
    copyUri,
    allProjects,
    openInXcode,
    openInAndroidStudio,
    dispose
  }
}
