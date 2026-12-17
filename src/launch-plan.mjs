import { realpathSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { isInside, validDeviceId } from './run.mjs'
import { flutterCommand } from './sdk.mjs'

// Only expand variables whose values we know. Never pass unresolved commands or prompts to a shell.
export function launchPlan(config, ws, kind, device, sdkMode) {
  const root = ws.path
  function expand(value) {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new Error('Invalid terminal argument in launch configuration')
    return value.replace(/\$\{([^}]+)\}/g, (_, key) => {
      if (key === 'workspaceFolder' || key === 'workspaceRoot') return root
      if (key === 'workspaceFolderBasename') return basename(root)
      throw new Error(`Unsupported launch variable: ${key}`)
    })
  }
  const cwd = config.cwd ? resolve(root, expand(config.cwd)) : root
  if (config.cwd) {
    const base = realpathSync(root)
    const dir = realpathSync(cwd)
    if ((base !== dir && !isInside(base, dir)) || !statSync(dir).isDirectory()) throw new Error('Launch cwd must be a directory inside the workspace')
  }
  const attach = kind.args === 'attach' || (kind.args === 'run' && config.request === 'attach')
  const mode = !attach && kind.args === 'run' ? config.flutterMode ?? kind.mode : kind.mode
  if (!['debug', 'profile', 'release'].includes(mode)) throw new Error('Invalid flutterMode')
  const verb = attach ? 'attach' : 'run'
  if (config.toolArgs != null && !Array.isArray(config.toolArgs)) throw new Error('toolArgs must be an array')
  const args = [...(config.toolArgs ?? []), ...config.args].map(expand)
  if (config.program && !attach && !args.some((arg) => /^(?:--target|-t)(?:=|$)/.test(arg))) {
    args.push('--target', expand(config.program))
  }
  const explicitDevice = args.findIndex((arg) => /^(?:--device-id|-d)(?:=|$)/.test(arg))
  const id = explicitDevice < 0 ? (config.deviceId ?? device?.id) : null
  if (id != null && !validDeviceId(id)) throw new Error('Invalid launch deviceId')
  const deviceId = explicitDevice < 0 ? id : args[explicitDevice].split('=')[1] ?? args[explicitDevice + 1]
  const env = config.env ?? {}
  if (typeof env !== 'object' || Array.isArray(env)) throw new Error('Launch env must be an object')
  const environment = Object.fromEntries(Object.entries(env).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid launch environment variable name')
    return [key, expand(value)]
  }))
  if (deviceId === 'all' || (deviceId != null && !validDeviceId(deviceId))) throw new Error('Select one Flutter device')
  if (args.some((arg) => /^--(?:no-?)?machine(?:=|$)/.test(arg))) throw new Error('The plugin manages --machine automatically.')
  const [file, ...prefix] = flutterCommand(cwd, sdkMode).split(' ')
  const argv = [...prefix, verb, '--machine']
  if (!attach && mode !== 'debug') argv.push(`--${mode}`)
  argv.push(...args)
  if (id) argv.push('-d', id)
  return { file, argv, env: environment, preCommand: config.preCommand, preCwd: root, mode, deviceId, cwd, attach }
}
