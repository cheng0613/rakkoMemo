// Minimal glob support for manifest `storage.path` templates.
// Only what we need: {placeholder} expansion plus `*` within a single path
// segment. No recursion, no brace expansion, no extglob.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Expand {home}, {appData}, {localAppData}, {appDataLocal}, {xdgData}. */
export function expandPlaceholders(template, env = process.env) {
  const home = os.homedir()
  const table = {
    home,
    userProfile: env.USERPROFILE || home,
    appData: env.APPDATA || path.join(home, 'AppData', 'Roaming'),
    appDataLocal: env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    localAppData: env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    xdgData: env.XDG_DATA_HOME || path.join(home, '.local', 'share'),
    xdgConfig: env.XDG_CONFIG_HOME || path.join(home, '.config'),
    programData: env.ProgramData || 'C:\\ProgramData',
  }
  return template.replace(/\{(\w+)\}/g, (whole, key) => {
    if (!(key in table)) throw new Error(`unknown placeholder ${whole} in manifest path`)
    return table[key]
  })
}

/**
 * Resolve a path template that may contain `*` wildcards, one per segment.
 * Returns absolute file paths sorted by mtime descending (newest first).
 */
/**
 * Normalize the first path segment when it is a Windows drive root.
 *
 * `path.join('', 'C:')` returns `'C:'`, which is drive-relative (resolved
 * against the process's current directory on that drive) rather than the root
 * of the drive. Every manifest path starts with a drive letter on Windows, so
 * without this the whole scan silently reads the wrong directory.
 */
function rootSegment(segment) {
  if (/^[a-zA-Z]:$/.test(segment)) return `${segment}${path.sep}`
  return segment
}

export function resolveGlob(template, { env = process.env, mustExist = true, directories = false } = {}) {
  const expanded = expandPlaceholders(template, env)
  const normalized = expanded.replace(/[\\/]+/g, path.sep)
  const segments = normalized.split(path.sep)

  let candidates = ['']
  for (const segment of segments) {
    if (segment === '') continue
    const next = []
    for (const base of candidates) {
      if (!segment.includes('*')) {
        // path.join('', 'C:') yields 'C:', a drive-relative path that silently
        // loses the leading separator on Windows. Re-root it instead.
        next.push(base === '' ? rootSegment(segment) : path.join(base, segment))
        continue
      }
      const dir = base === '' ? rootSegment(segment.replace(/\*/g, '')) : base
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      const re = new RegExp('^' + segment.split('*').map(escapeRe).join('.*') + '$', 'i')
      for (const entry of entries) {
        if (re.test(entry.name)) {
          next.push(base === '' ? path.join(dir, entry.name) : path.join(base, entry.name))
        }
      }
    }
    candidates = next
    if (candidates.length === 0) break
  }

  const files = []
  for (const candidate of candidates) {
    let stat
    try {
      stat = fs.statSync(candidate)
    } catch {
      continue
    }
    // A directory-backed harness (one file per message) needs its session
    // directories, which the file-only default would discard.
    if (directories ? stat.isDirectory() : stat.isFile()) {
      files.push({ file: candidate, mtimeMs: stat.mtimeMs, size: stat.size })
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (mustExist && files.length === 0) return []
  return files.map((f) => f.file)
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
