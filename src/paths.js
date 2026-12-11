// Where this tool keeps its data, and the names it answers to.
//
// One place, because the same directory is reached from six modules and a
// half-completed rename is the worst outcome: the wiki in one place, the archive
// in another, and neither complete.
//
// The rename from sessionbus to rakko-memo is deliberate but must not strand data
// already on disk. So the new location is preferred, the old one is still read
// when it is the only one present, and the environment variables accept both
// spellings. Nothing is ever written to the old path once the new one exists -
// two live directories would drift apart, which is a worse failure than either
// name alone.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const APP_DIR_NAME = '.rakko-memo'
export const LEGACY_DIR_NAME = '.sessionbus'

/** Environment variables, new spelling first. */
const ENV_DIR = 'RAKKO_MEMO_DIR'
const ENV_DIR_LEGACY = 'SESSIONBUS_DIR'

/**
 * The data directory.
 *
 * Order of preference:
 *   1. an explicit `relay.dir` in the config
 *   2. RAKKO_MEMO_DIR, or the old SESSIONBUS_DIR
 *   3. ~/.rakko-memo if it exists
 *   4. ~/.sessionbus if that is what exists - an un-migrated install keeps working
 *   5. ~/.rakko-memo, for a fresh install
 */
export function dataDir(config = null, env = process.env) {
  const configured = config?.relay?.dir
  if (configured) return configured

  const fromEnv = env[ENV_DIR] || env[ENV_DIR_LEGACY]
  if (fromEnv) return fromEnv

  const home = os.homedir()
  const modern = path.join(home, APP_DIR_NAME)
  const legacy = path.join(home, LEGACY_DIR_NAME)

  if (exists(modern)) return modern
  if (exists(legacy)) return legacy
  return modern
}

/**
 * Where the wiki lives. Never inside a project by default.
 *
 * Lives here rather than in `wiki.js` because several modules need to resolve it
 * and only `wiki.js` is about *writing* the wiki. Keeping the resolver next to
 * the data directory also means a caller that only wants the path does not pull
 * in the renderer.
 */
export function wikiRoot(config) {
  const dir = config?.wiki?.dir
  if (dir) return path.resolve(dir)
  return path.join(dataDir(config), 'wiki')
}

/** Where a fresh install writes, regardless of what exists. */
export function preferredDataDir(env = process.env) {
  const fromEnv = env[ENV_DIR] || env[ENV_DIR_LEGACY]
  if (fromEnv) return fromEnv
  return path.join(os.homedir(), APP_DIR_NAME)
}

/**
 * Read an environment variable under either spelling.
 *
 * Both are accepted indefinitely: a rename that breaks somebody's existing shell
 * profile or service definition is a rename they will undo.
 */
export function envValue(name, env = process.env) {
  const modern = `RAKKO_MEMO_${name}`
  const legacy = `SESSIONBUS_${name}`
  return env[modern] ?? env[legacy] ?? null
}

/** Is this install still on the old directory name? */
export function needsMigration() {
  const home = os.homedir()
  const legacy = path.join(home, LEGACY_DIR_NAME)
  const modern = path.join(home, APP_DIR_NAME)
  return exists(legacy) && !exists(modern)
}

function exists(p) {
  try {
    fs.statSync(p)
    return true
  } catch {
    return false
  }
}
