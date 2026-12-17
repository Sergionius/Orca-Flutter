import { lstat, readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'

const skip = new Set(['node_modules', 'build', 'Pods', 'vendor', 'submodules', 'target', 'dist', 'DerivedData'])

// A Dart-only package also has a pubspec. Look for an SDK dependency, not an SDK version constraint.
export async function flutterProjects(root) {
  if (!root) return []
  const queue = [{ dir: root, depth: 0 }]
  const apps = []
  const packages = []
  for (const { dir, depth } of queue) {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    if (entries.some((e) => e.isFile() && e.name === 'pubspec.yaml')) {
      try {
        const file = join(dir, 'pubspec.yaml')
        if ((await lstat(file)).size < 1024 * 1024) {
          const yaml = await readFile(file, 'utf8')
          if (/^(?:[ \t]+sdk\s*:\s*['"]?flutter['"]?\s*(?:#.*)?|[ \t]+flutter\s*:\s*\{\s*sdk\s*:\s*['"]?flutter['"]?\s*\}\s*(?:#.*)?)$/m.test(yaml)) {
            const app = await lstat(join(dir, 'lib/main.dart')).catch(() => null)
            ;(app?.isFile() ? apps : packages).push(relative(root, dir) || '.')
          }
        }
      } catch { /* unreadable or removed during discovery */ }
    }
    if (depth >= 4) continue
    for (const entry of entries) {
      if (queue.length >= 500) break
      if (!entry.isDirectory() || entry.name.startsWith('.') || skip.has(entry.name)) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return [...apps, ...packages].slice(0, 100)
}
