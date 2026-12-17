#!/usr/bin/env node
import { resolve } from 'node:path'
import { projectRoot, refreshMode, requestAgent } from '../src/agent.mjs'

const args = process.argv.slice(2)
const json = args.includes('--json')
if (json) args.splice(args.indexOf('--json'), 1)
const usage = `Usage: flutter-toolkit <status|logs|reload|restart|refresh> [files...] [--project <directory>] [--json]
Run from the package or a subdirectory. refresh chooses a mode from changed files, e.g.
  flutter-toolkit refresh lib/widgets/header.dart lib/models/user.dart`

async function main() {
  if (!args.length || args.includes('--help') || args.includes('-h')) return { ok: true, message: usage }
  const index = args.indexOf('--project')
  const dir = index < 0 ? process.cwd() : args.splice(index, 2)[1]
  const action = args.shift()
  if (!dir || !['status', 'logs', 'reload', 'restart', 'refresh'].includes(action) || (action === 'refresh') !== !!args.length) {
    return { ok: false, code: 'usage', error: usage }
  }
  const root = projectRoot(dir)
  const mode = action === 'refresh' ? refreshMode(root, args.map((f) => resolve(dir, f))) : action
  if (!mode) return { ok: true, skipped: true, message: 'No app changes.' }
  return requestAgent(root, mode)
}

const result = await main().catch((e) => ({ ok: false, error: e.message }))
if (json) console.log(JSON.stringify(result))
else if (!result.ok) console.error(result.error)
else if (result.logs) console.log(result.logs.join('\n'))
else if (result.message) console.log(result.message)
else console.log([result.state, result.mode, result.device, result.progress, result.error].filter(Boolean).join(' · '))
if (!result.ok) process.exitCode = result.code === 'usage' ? 2 : result.code === 'no_session' ? 3 : 6
