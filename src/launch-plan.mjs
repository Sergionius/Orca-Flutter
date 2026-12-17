import { realpathSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { runCommandText, shellQuote } from './launch.mjs'
import { isInside, validDeviceId } from './run.mjs'
import { flutterCommand } from './sdk.mjs'

// Only expand variables whose values we know. Never pass unresolved commands or prompts to a shell.
export function launchPlan(config, ws, kind, device, sdkMode) {
  const root = ws.path
  function expand(value) {
    if (typeof value !== 'string') throw new Error('Expected a string in launch configuration')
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
  const verb = attach ? 'attach' : mode === 'debug' ? 'run' : `run --${mode}`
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
  const assignments = Object.entries(env).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid launch environment variable name')
    return `${key}=${shellQuote(expand(value))}`
  })
  if (assignments.length && process.platform === 'win32') throw new Error('Launch env requires a POSIX terminal')
  const flutter = flutterCommand(cwd, sdkMode)
  const base = [...(assignments.length ? ['env', ...assignments] : []), flutter, verb].join(' ')
  const command = runCommandText(base, args, null, id)
  const steps = [config.preCommand, config.cwd && `cd ${shellQuote(cwd)}`, command].filter(Boolean)
  return { command: steps.join(' && '), mode, deviceId, cwd, attach }
}
