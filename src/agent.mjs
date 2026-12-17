import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'

export function projectRoot(cwd) {
  let dir = realpathSync(cwd)
  while (!existsSync(join(dir, 'pubspec.yaml'))) {
    if (dirname(dir) === dir) throw new Error('Run inside a Flutter package or supply --project <directory>.')
    dir = dirname(dir)
  }
  return dir
}

// A socket belongs to the package, never to the frontmost Orca tab. No HTTP listener or shell commands.
function endpoint(root, home, create) {
  const dir = join(home, '.flutter-toolkit')
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('The ~/.flutter-toolkit directory must be private (mode 0700) and owned by you.')
  }
  const hash = createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)
  const path = join(dir, `${hash}.sock`)
  if (Buffer.byteLength(path) > 102) throw new Error('Home directory path too long for Flutter Toolkit socket.')
  return path
}

export function refreshMode(root, files) {
  let mode = null
  for (const file of files) {
    const path = relative(root, resolve(root, file)).split(sep).join('/')
    if (path === '..' || path.startsWith('../')) throw new Error('Changed file is outside the Flutter project.')
    if (/^(pubspec\.(yaml|lock)|assets\/|config\/|lib\/l10n\/.*\.arb$)/.test(path)) mode = 'restart'
    if (!/^lib\/.*\.dart$/.test(path)) continue
    if (/(^|\/)(main(?:_\w+)?|bootstrap|di|inject(?:ion)?|routes?|router|app_config|firebase_options|models?|generated|l10n)([./]|$)|(?:_model|\.g|\.freezed)\.dart$/i.test(path)) mode = 'restart'
    mode ??= 'reload'
  }
  return mode
}

export async function agentCommand(run, action) {
  if (run.done) throw new Error('Flutter session ended.')
  if (action === 'status') return { state: run.state, device: run.device, mode: run.mode, progress: run.progress, error: run.error }
  if (action === 'logs') return { logs: run.logs.slice(-60) }
  if (action !== 'reload' && action !== 'restart') throw new Error('Unsupported Flutter action.')
  const message = await run.restart(action === 'restart', 'manual')
  return { message, performedMode: action }
}

export async function serveAgent(run, home = homedir()) {
  if (process.platform === 'win32') throw new Error('Local agent sockets require macOS or Linux.')
  const path = endpoint(run.root, home, true)
  if (existsSync(path)) {
    const stat = lstatSync(path)
    if (!stat.isSocket()) throw new Error('Invalid Flutter Toolkit socket path.')
    // Never replace another live worker. A crashed worker may have left its socket behind.
    await new Promise((ok, fail) => {
      const probe = createConnection(path, () => { probe.destroy(); fail(new Error('Another worker owns the Flutter agent socket.')) })
      probe.on('error', (e) => {
        try {
          if (e.code === 'ECONNREFUSED' && lstatSync(path).ino === stat.ino) unlinkSync(path)
          else if (e.code !== 'ENOENT') return fail(e)
          ok()
        } catch (error) { fail(error) }
      })
    })
  }
  if (run.done) return
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(3000, () => socket.destroy())
    let input = ''
    function read(chunk) {
      input += chunk
      if (input.length > 32) return socket.destroy()
      if (!input.includes('\n')) return
      socket.off('data', read)
      socket.setTimeout(95000)
      const send = (payload) => socket.end(JSON.stringify(payload) + '\n')
      agentCommand(run, input.trim()).then((value) => send({ ok: true, ...value }), (e) => send({ ok: false, error: e.message }))
    }
    socket.on('data', read)
  })
  await new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(path, ok)
  })
  const close = () => server.close()
  run.closed.then(close)
  server.unref()
  chmodSync(path, 0o600)
  return close
}

export async function requestAgent(root, action, home = homedir()) {
  try {
    const path = endpoint(root, home, false)
    return await new Promise((ok, fail) => {
      const socket = createConnection(path, () => socket.write(`${action}\n`))
      socket.setTimeout(98000, () => socket.destroy(new Error('Flutter Toolkit timed out.')))
      let text = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => { text += chunk })
      socket.on('error', fail)
      socket.on('end', () => {
        try { ok(JSON.parse(text)) } catch { fail(new Error('Incomplete Flutter Toolkit response.')) }
      })
    })
  } catch (e) {
    if (['ENOENT', 'ECONNREFUSED'].includes(e.code)) return { ok: false, code: 'no_session', error: 'No managed Flutter session for this package. Press Run in Orca first.' }
    throw e
  }
}
