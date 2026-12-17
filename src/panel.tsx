// The worker owns session state. The panel only keeps transient UI choices for this workspace.
import {
  atom,
  Badge,
  Button,
  Select,
  shell,
  Collapsible,
  Grid,
  Heading,
  IconButton,
  List,
  ListItem,
  Row,
  Stack,
  Text,
  plugin,
  on,
  read,
  set
} from 'orca'

type Device = { id: string; name: string; platform: string; platformType?: string | null; emulatorId?: string | null }
type Emulator = { id: string; name: string; platform: string; platformType?: string | null }
type Build = { target: string; mode: string; state: string; logs: string[]; directory: string | null }
type Snapshot = {
  build?: Build | null
  workspaceId: string | null
  projects: string[]
  packageName: string | null
  device: { id: string; name: string } | null
  configuration: string | null
  state: string
  progress?: string
  error?: string
  logs?: string[]
  session: { title: string; device: string | null; mode: string; canReload: boolean } | null
}
type LaunchConfiguration = { name: string; program?: string; deviceId?: string; flutterMode?: string; preCommand: string | null }
type Project = { platforms: string[]; extensions: string[] }
type Problem = { severity: string; file: string; line: number; message: string; display: string }

// DevTools routes in the order of the Dart-Code sidebar (mirrored in run.mjs DEVTOOLS_PAGES).
// `needsSession`: greyed while nothing runs, as in the original.
const DEVTOOLS_PAGES: { id: string; title: string; icon: string; needsSession?: boolean }[] = [
  { id: 'inspector', title: 'Flutter Inspector', icon: 'search', needsSession: true },
  { id: 'performance', title: 'Performance', icon: 'activity' },
  { id: 'cpu-profiler', title: 'CPU Profiler', icon: 'gauge' },
  { id: 'memory', title: 'Memory', icon: 'database' },
  { id: 'network', title: 'Network', icon: 'globe' },
  { id: 'logging', title: 'Logging', icon: 'file-text', needsSession: true },
  { id: 'app-size', title: 'App Size', icon: 'package' },
  { id: 'deep-links', title: 'Deep Links', icon: 'link' },
  { id: 'dtd', title: 'DTD Tools', icon: 'settings' }
]

const status = atom('idle')
const progress = atom('')
const runError = atom('')
const logLines = atom<string[]>([])
const mode = atom('')
const build = atom<Build | null>(null)
const buildKind = atom('apk:debug')
const building = () => ['building', 'cancelling'].includes(read(build)?.state ?? '')
const pending = atom(false)

let workspaceId: string | null = null
let generation = 0
const packages = atom<string[] | null>(null)
const activePackage = atom<string | null>(null)
const devices = atom<Device[]>([])
const emulators = atom<Emulator[]>([])
const selected = atom<string | null>(null)
const session = atom<Snapshot['session']>(null)
const project = atom<Project>({ platforms: [], extensions: [] })
const problems = atom<Problem[] | null>(null)
const configs = atom<LaunchConfiguration[]>([])
const configuration = atom<string | null>(null)
const result = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)

function fail(error: unknown): void {
  const text = error instanceof Error ? error.message : String(error)
  set(result, { tone: 'danger', text: text.replace(/(?:https?|wss?):\/\/\S+/g, '[link]').slice(0, 1500) })
}

function apply(snapshot: Snapshot): void {
  if (snapshot.workspaceId !== workspaceId) return
  set(packages, snapshot.projects)
  set(activePackage, snapshot.packageName)
  set(selected, snapshot.device?.id ?? null)
  set(configuration, snapshot.configuration ?? null)
  set(session, snapshot.session ?? null)
  set(build, snapshot.build ?? null)
  set(status, snapshot.state)
  set(progress, snapshot.progress ?? '')
  set(runError, snapshot.error ?? '')
  set(logLines, snapshot.logs ?? [])
}

async function guarded(work: () => Promise<string | void>): Promise<void> {
  const request = generation
  try {
    const message = await work()
    if (request === generation) set(result, message ? { tone: 'success', text: message } : null)
  } catch (error) {
    if (request === generation) fail(error)
  }
}

// 120 s is the longest a request may wait: Pub Get for All Projects and starting DevTools take longer than the 30 s default.
const fallback = atom<{ message: string; externalUrl: string } | null>(null)

function panelAction(name: 'flutter.do' | 'flutter.openDevToolsPage', input: { id: string } | { page: string }) {
  const request = generation
  set(fallback, null)
  set(result, null)
  return guarded(async () => {
    const reply = await plugin.request(name, { ...input, workspaceId }, { timeoutMs: 120000 })
    if (request !== generation) return
    if (!reply.externalUrl) return reply.message
    set(fallback, { message: reply.message, externalUrl: reply.externalUrl })
  })
}

const act = (id: string) => panelAction('flutter.do', { id })

async function selecting(action: () => Promise<void>) {
  const request = generation
  set(pending, true)
  try { await action() } finally { if (request === generation) set(pending, false) }
}

// Platform types of the devices and emulators decide which "Enable <platform>" rows show (Dart-Code device_manager.ts).
async function refreshProject(): Promise<void> {
  const request = generation
  try {
    const types = [...read(devices).map((d) => d.platformType), ...read(emulators).map((e) => e.platformType)].filter(Boolean)
    const data = await plugin.request('flutter.project', { platformTypes: types }, { timeoutMs: 30000 })
    if (request === generation) set(project, data)
  } catch (error) {
    if (request === generation) fail(error)
  }
}

async function refreshDevices(): Promise<void> {
  const request = generation
  try {
    const { devices: list, ...snapshot } = await plugin.request('flutter.devices', {}, { timeoutMs: 60000 })
    if (request !== generation) return
    set(devices, list)
    apply(snapshot)
    void refreshProject()
  } catch (error) {
    if (request === generation) fail(error)
  }
}

async function refreshEmulators(): Promise<void> {
  const request = generation
  try {
    const { emulators: list } = await plugin.request('flutter.emulators', {}, { timeoutMs: 60000 })
    if (request !== generation) return
    set(emulators, list as Emulator[])
    void refreshProject()
  } catch (error) {
    if (request === generation) fail(error)
  }
}

// The Dart and Flutter entries of .vscode/launch.json, as the Dart-Code extension lists them.
async function refreshConfigurations(): Promise<void> {
  const request = generation
  try {
    const found = await plugin.request('flutter.launchConfigurations', {}, { timeoutMs: 30000 })
    if (request !== generation || found.workspaceId !== workspaceId) return
    set(configs, found.configurations)
    set(configuration, found.selected ?? null)
  } catch (error) {
    if (request === generation) fail(error)
  }
}

const pickConfiguration = (name: string) =>
  guarded(async () => {
    const message = (await plugin.request('flutter.selectConfiguration', { name, workspaceId }, { timeoutMs: 30000 })).message
    void refreshConfigurations()
    return message
  })

const pick = (id: string) =>
  guarded(async () => (await plugin.request('flutter.selectDevice', { id, workspaceId }, { timeoutMs: 60000 })).message)

// Starts the emulator or simulator, then looks for the new device while it boots.
const launchEmulator = (id: string) =>
  guarded(async () => {
    const message = (await plugin.request('flutter.launchEmulator', { id })).message
    const request = generation
    if (typeof setTimeout === 'function') for (const seconds of [15, 30, 60]) setTimeout(() => {
      if (request === generation && read(activePackage)) void refreshDevices()
    }, seconds * 1000)
    return message
  })

const enablePlatform = (platform: string) =>
  guarded(async () => (await plugin.request('flutter.enablePlatform', { platform })).message)

// A DevTools page opens in a browser tab inside Orca, connected to the running app.
const openDevTools = (page: string) => panelAction('flutter.openDevToolsPage', { page })

const analyze = () =>
  guarded(async () => {
    set(problems, null)
    const found = await plugin.request('flutter.analyze', {}, { timeoutMs: 120000 })
    set(problems, found.problems)
    return found.problems.length === 0 ? 'No problems found.' : `${found.problems.length} problems.`
  })

const openProblem = (file: string) =>
  guarded(async () => (await plugin.request('flutter.openFile', { path: file })).message)

async function loadWorkspace(rescan = false, name?: string) {
  const request = ++generation
  set(mode, '')
  set(buildKind, 'apk:debug')
  set(build, null)
  set(pending, false)
  set(packages, null)
  set(activePackage, null)
  set(configs, [])
  set(project, { platforms: [], extensions: [] })
  set(problems, null)
  set(result, null)
  set(fallback, null)
  try {
    const data = name ? await plugin.request('flutter.selectPackage', { name, workspaceId }) : await plugin.request('flutter.context', { rescan })
    if (request !== generation || data.workspaceId !== workspaceId) return
    apply(data)
    if (!data.packageName) return
    void refreshConfigurations()
    void refreshDevices()
    void refreshEmulators()
  } catch (error) {
    if (request !== generation) return
    set(packages, [])
    fail(error)
  }
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: { subscriptions: unknown[] }): void {
  // A components panel can remount in the same JS module after the sidebar is hidden.
  workspaceId = null
  generation++
  ctx.subscriptions.push(plugin.on('flutter.state', apply))
  ctx.subscriptions.push(on('workspace.changed', ({ context }) => {
    const id = context?.workspaceId ?? null
    if (!id) {
      generation++
      workspaceId = null
      set(packages, [])
      set(result, null)
      return
    }
    if (id === workspaceId) return
    workspaceId = id
    set(configuration, null)
    set(devices, [])
    set(emulators, [])
    set(selected, null)
    set(session, null)
    void loadWorkspace()
  }))
}

function Controls() {
  const current = read(session)
  const state = read(status)
  const busy = !!current || read(pending) || building()
  const canReload = state === 'running' && current?.mode === 'debug' && current.canReload
  const configsList = read(configs)
  const config = configsList.find((c) => c.name === read(configuration))
  const runMode = current?.mode || read(mode) || config?.flutterMode || 'debug'
  const target = config?.deviceId ?? read(selected)
  const list = read(devices)
  const choices = list.map((d) => ({ value: d.id, label: d.name }))
  if (target && !list.some((d) => d.id === target)) choices.unshift({ value: target, label: `${target} · unavailable` })
  const logs = read(logLines)
  const message = read(result)
  const error = message?.tone === 'danger' ? message.text : read(runError)
  const needsDevice = !target && list.length > 1 && !current
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading>Flutter</Heading>
        <Badge tone={error ? 'danger' : state === 'running' ? 'success' : current ? 'warning' : 'neutral'}>{error ? 'Error' : state.charAt(0).toUpperCase() + state.slice(1)}</Badge>
        <IconButton icon="refresh" tooltip="Refresh devices and configurations" label="Refresh" disabled={busy} onPress={() => void loadWorkspace(true)} />
      </Row>
      <Row gap="xs" wrap>
        <Button size="sm" icon="play" disabled={busy || needsDevice} onPress={() => void act(runMode === 'profile' ? 'runProfile' : runMode === 'release' ? 'runRelease' : read(mode) ? 'runDebug' : 'run')}>Run</Button>
        <Button size="sm" variant="outline" icon="zap" disabled={!canReload} onPress={() => void act('hotReload')}>Reload</Button>
        <Button size="sm" variant="outline" icon="refresh" disabled={!canReload} onPress={() => void act('hotRestart')}>Restart</Button>
        <IconButton size="sm" tone="danger" icon="stop" label="Stop" tooltip="Stop" disabled={!current || state === 'stopping'} onPress={() => void act('stop')} />
      </Row>
      {read(pending) ? <Text muted>Updating selection…</Text> : needsDevice ? <Text muted>Select a device to run.</Text> : null}
      {current ? <Text muted truncate>{[current.device, current.mode, read(progress)].filter(Boolean).join(' · ')}</Text> : null}
      {error ? <Text tone="danger">{error.split('\n')[0].slice(0, 180)}</Text> : message ? <Text muted size="xs" truncate>{message.text}</Text> : null}
      {error.length > 180 || error.includes('\n') ? <Collapsible title="Error details"><Text size="xs">{error}</Text></Collapsible> : null}
      {logs.length ? <Collapsible title="Run output"><Text size="xs">{logs.join('\n').slice(-10000)}</Text></Collapsible> : null}
      <Select label="Configuration" value={config?.name ?? '__default__'} disabled={busy || !configsList.length}
        options={[{ value: '__default__', label: 'Default' }, ...configsList.map((c) => ({ value: c.name, label: c.name }))]}
        onChange={(v) => { set(mode, ''); void selecting(() => pickConfiguration(v === '__default__' ? '' : v)) }} />
      {config?.preCommand ? <Text tone="warning" size="xs">{`Before run: ${config.preCommand}`}</Text> : null}
      <Select label="Device" value={target ?? ''} disabled={busy || !!config?.deviceId || !choices.length} placeholder="Select device"
        options={choices.length ? choices : [{ value: 'none', label: 'No device', disabled: true }]} onChange={(v) => void selecting(() => pick(v))} />
      <Select label="Mode" value={runMode} disabled={busy} options={['debug', 'profile', 'release'].map((v) => ({ value: v, label: v.charAt(0).toUpperCase() + v.slice(1) }))} onChange={(v) => set(mode, v)} />
    </Stack>
  )
}

function LocalBuild() {
  const job = read(build)
  const locked = building() || !!read(session) || read(pending)
  const [target, buildMode] = read(buildKind).split(':')
  return (
    <Collapsible title="Local build" description={job ? `${job.target.toUpperCase()} · ${job.mode} · ${job.state}` : 'APK, AAB, IPA'}>
      <Stack gap="sm">
        <Select label="Artifact" disabled={locked} value={read(buildKind)} onChange={(v) => set(buildKind, v)} options={[
          { value: 'apk:debug', label: 'APK · Debug' }, { value: 'apk:release', label: 'APK · Release' },
          { value: 'aab:release', label: 'Android App Bundle · Release' }, { value: 'ipa:release', label: 'iOS IPA · Release' }
        ]} />
        <Text muted size="xs">{read(session) ? 'Stop the running app to build.' : 'Uses the selected configuration. Local only, no upload.'}</Text>
        <Row gap="xs">
          <Button icon="hammer" disabled={locked} onPress={() => void guarded(async () => {
            await plugin.request('flutter.build', { workspaceId, packageName: read(activePackage), configuration: read(configuration), target, mode: buildMode })
          })}>Build</Button>
          {building() ? <Button variant="outline" disabled={job?.state === 'cancelling'} onPress={() => void guarded(async () => {
            await plugin.request('flutter.cancelBuild', { workspaceId })
          })}>Cancel</Button> : null}
        </Row>
        {job?.directory ? <Text tone="success">{job.directory}</Text> : null}
        {job?.logs.length ? <Text size="xs" tone={job.state === 'failed' ? 'danger' : 'neutral'}>{job.logs.join('\n').slice(-6500)}</Text> : null}
      </Stack>
    </Collapsible>
  )
}

function Devices() {
  const list = read(devices)
  const { platforms } = read(project)
  // As in the Dart-Code device picker: emulators that are not already running, as "Offline Emulators".
  const running = new Set(list.map((d) => d.emulatorId).filter(Boolean))
  const offline = read(emulators).filter((e) => !running.has(e.id))
  return (
    <Stack gap="xs">
      {!offline.length && !platforms.length ? <Text muted>No additional devices</Text> : null}
      <List label="Platforms">
        {platforms.map((p) => (
          <ListItem key={p} title={`Enable ${p} for this project`} onPress={() => void enablePlatform(p)} />
        ))}
      </List>
      {offline.length > 0 ? (
        <>
          <Text muted size="xs">Offline Emulators</Text>
          <List label="Offline emulators">
            {offline.map((e) => (
              <ListItem key={e.id} icon="play" title={e.name} description={e.platform} onPress={() => void launchEmulator(e.id)} />
            ))}
          </List>
        </>
      ) : null}
    </Stack>
  )
}

function DevTools() {
  const link = read(fallback)
  const running = read(session) !== null
  const { extensions } = read(project)
  return (
    <Stack gap="xs">
      <Row justify="between">
        <Heading>DevTools</Heading>
        <IconButton icon="open-external" label="Open DevTools in the browser" onPress={() => void act('openDevTools')} />
      </Row>
      {link ? (
        <Stack gap="xs">
          <Text muted>{link.message}</Text>
          <Button icon="open-external" onPress={() => void guarded(async () => {
            const { opened } = await shell.openExternal(link.externalUrl)
            if (opened && read(fallback)?.externalUrl === link.externalUrl) set(fallback, null)
          })}>Open in browser</Button>
        </Stack>
      ) : null}
      <Grid columns={2} gap="xs">
        {[0, 1].map((column) => (
          <List key={column} label={column === 0 ? 'DevTools pages' : 'More DevTools pages'}>
            {DEVTOOLS_PAGES.filter((_, i) => i % 2 === column).map((p) => (
              <ListItem
                key={p.id}
                icon={p.icon}
                title={p.title}
                disabled={p.needsSession && !running}
                onPress={() => void openDevTools(p.id)}
              />
            ))}
          </List>
        ))}
      </Grid>
      {extensions.length > 0 ? (
        <>
          <Heading>DevTools Extensions</Heading>
          <List label="DevTools extensions">
            {extensions.map((name) => (
              <ListItem key={name} icon="puzzle" title={name} disabled={!running} onPress={() => void openDevTools(`${name}_ext`)} />
            ))}
          </List>
        </>
      ) : null}
    </Stack>
  )
}

type Tool = { id: string; title: string; icon: string }

// What the Dart-Code extension spreads over the debug toolbar, the palette and the Problems, Testing and
// Dependencies views. Orca has none of those, so they are grouped here, collapsed, under one heading.
const TOOL_GROUPS: { title: string; tools: Tool[] }[] = [
  {
    title: 'Session',
    tools: [
      { id: 'attach', title: 'Attach', icon: 'link' },
      { id: 'rerun', title: 'Rerun', icon: 'refresh' }
    ]
  },
  {
    title: 'Debug',
    tools: [
      { id: 'inspectWidget', title: 'Inspect Widget', icon: 'search' },
      { id: 'cancelInspectWidget', title: 'Cancel Inspect', icon: 'close' },
      { id: 'debugPaint', title: 'Debug Paint', icon: 'edit' },
      { id: 'repaintRainbow', title: 'Repaint Rainbow', icon: 'edit' },
      { id: 'slowAnimations', title: 'Slow Animations', icon: 'pause' },
      { id: 'debugBanner', title: 'Debug Banner', icon: 'flag' },
      { id: 'paintBaselines', title: 'Baselines', icon: 'code' },
      { id: 'performanceOverlay', title: 'Perf Overlay', icon: 'activity' },
      { id: 'overridePlatform', title: 'Platform', icon: 'layers' },
      { id: 'toggleBrightness', title: 'Brightness', icon: 'star' },
      { id: 'screenshot', title: 'Screenshot', icon: 'download' },
      { id: 'dumpWidgets', title: 'Widget Tree', icon: 'file-text' },
      { id: 'dumpRenderTree', title: 'Render Tree', icon: 'file-text' }
    ]
  },
  {
    title: 'Project',
    tools: [
      { id: 'pubGet', title: 'Pub Get', icon: 'download' },
      { id: 'pubGetAll', title: 'Pub Get (all)', icon: 'download' },
      { id: 'pubUpgrade', title: 'Pub Upgrade', icon: 'upload' },
      { id: 'pubOutdated', title: 'Pub Outdated', icon: 'info' },
      { id: 'pubAdd', title: 'Pub Add', icon: 'add' },
      { id: 'pubAddDev', title: 'Pub Add (dev)', icon: 'add' },
      { id: 'buildRunner', title: 'build_runner', icon: 'hammer' },
      { id: 'genL10n', title: 'Gen L10n', icon: 'globe' },
      { id: 'clean', title: 'Clean', icon: 'delete' },
      { id: 'cleanAll', title: 'Clean (all)', icon: 'delete' },
      { id: 'dartdoc', title: 'Dart Doc', icon: 'book' }
    ]
  },
  {
    title: 'Tests',
    tools: [
      { id: 'test', title: 'Run Tests', icon: 'check' },
      { id: 'testCoverage', title: 'Coverage', icon: 'gauge' }
    ]
  },
  {
    title: 'SDK',
    tools: [
      { id: 'createProject', title: 'Create Project', icon: 'add' },
      { id: 'doctor', title: 'Flutter Doctor', icon: 'check' },
      { id: 'upgrade', title: 'Flutter Upgrade', icon: 'download' },
      { id: 'widgetPreview', title: 'Widget Preview', icon: 'layers' },
      { id: 'openInXcode', title: 'Open in Xcode', icon: 'code' },
      { id: 'openInAndroidStudio', title: 'Open in Android Studio', icon: 'code' },
      { id: 'copyVmServiceUri', title: 'Copy VM URI', icon: 'copy' },
      { id: 'copyDtdUri', title: 'Copy DTD URI', icon: 'copy' }
    ]
  }
]

// Two columns, like the DevTools pages above.
function ToolList({ tools }: { tools: Tool[] }) {
  return (
    <Grid columns={2} gap="xs">
      {[0, 1].map((column) => (
        <List key={column} label={column === 0 ? 'Tools' : 'More tools'}>
          {tools
            .filter((_, i) => i % 2 === column)
            .map((t) => (
              <ListItem key={t.id} icon={t.icon} title={t.title} onPress={() => void act(t.id)} />
            ))}
        </List>
      ))}
    </Grid>
  )
}

function Problems() {
  const list = read(problems)
  if (list === null) return null
  return (
    <List label="Problems">
      {list.slice(0, 50).map((p, i) => (
        <ListItem
          key={`${p.file}:${p.line}:${i}`}
          icon={p.severity === 'error' ? 'error' : p.severity === 'warning' ? 'warning' : 'info'}
          title={p.message}
          description={`${p.display}:${p.line}`}
          onPress={() => void openProblem(p.file)}
        />
      ))}
    </List>
  )
}

function FlutterTools() {
  return (
    <Stack gap="xs">
      {TOOL_GROUPS.map((group) => (
        <Collapsible key={group.title} title={group.title}>
          <ToolList tools={group.tools} />
        </Collapsible>
      ))}
      <Collapsible title="Problems">
        <Stack gap="xs">
          <List label="Problem tools">
            <ListItem icon="search" title="Analyze" onPress={() => void analyze()} />
            <ListItem icon="wrench" title="Dart Fix" onPress={() => void act('fixApply')} />
            <ListItem icon="code" title="Dart Format" onPress={() => void act('format')} />
          </List>
          <Problems />
        </Stack>
      </Collapsible>
    </Stack>
  )
}

export default function Panel() {
  const last = read(result)
  const roots = read(packages)
  if (!roots) return <Text muted>Checking for Flutter projects…</Text>
  if (!roots.length) return (
    <Stack gap="sm">
      <Text muted>{last?.text ?? 'No Flutter project in this workspace.'}</Text>
      <Button icon="refresh" onPress={() => void loadWorkspace(true)}>Check again</Button>
    </Stack>
  )
  return (
    <Stack gap="md">
      {roots.length > 1 ? <Select label="Package" value={read(activePackage) ?? ''} options={roots.map((v) => ({ value: v, label: v }))} disabled={!!read(session) || building()} onChange={(v) => void loadWorkspace(false, v)} /> : null}
      <Controls />
      <Stack gap="xs">
        <LocalBuild />
        <Collapsible title="Emulators and platforms"><Devices /></Collapsible>
        <Collapsible title="DevTools"><DevTools /></Collapsible>
        <FlutterTools />
      </Stack>
    </Stack>
  )
}
