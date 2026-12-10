// Which project does a working directory belong to?
//
// The wiki groups sessions by project so that decisions accumulate in one page.
// The key used for that grouping has to be stable across the ways one project
// can appear on disk, or the page silently splits.
//
// Three cases, all observed:
//
//   linked worktree   `git worktree add ../feat` gives a directory outside the
//                     repository whose files are the same project. Keyed by raw
//                     path, it becomes a second page with an empty decision
//                     list - and a search finds half the history. This is the
//                     failure Cindy recorded in its own memory scope resolver
//                     (#2379): a worktree shard held zero records while the main
//                     repo shard held eighty.
//   subdirectory      a session started in `repo/apps/web` is a different
//                     project by intent - it has its own concerns. Isolating it
//                     is the existing behaviour and is kept.
//   not a repo        nothing to normalise; the path stands as given.
//
// Everything falls back to the literal path. A normalisation that guesses wrong
// would merge two unrelated projects into one page, which is worse than a split:
// a split loses half the history, a wrong merge mixes two histories together and
// there is no way to tell afterwards which decision belonged to which.

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

/** Git calls are shallow and repeated per session, so cache by real path. */
const cache = new Map()

const GIT_TIMEOUT_MS = 3000

/**
 * Canonical key for the project a working directory belongs to.
 *
 * For a linked worktree this is `<main worktree>/<relative path>` - worktree
 * root replaced by the main repository root, subdirectory kept. That preserves
 * the existing "a subdirectory is its own scope" rule while removing the worktree
 * split.
 *
 * @param {string} cwd Absolute working directory.
 * @param {object} [options]
 * @param {Function} [options.git] Injection point for tests: called with an
 *   argument list and expected to return stdout, or throw.
 * @returns {string} A key suitable for grouping; never empty for a non-empty cwd.
 */
export function projectKey(cwd, { git = defaultGit, env = process.env } = {}) {
  if (!cwd) return 'unknown'
  const literal = normalizePath(cwd)
  const cached = cache.get(literal)
  if (cached !== undefined) return cached

  const key = resolveKey(cwd, git, env)
  cache.set(literal, key)
  return key
}

function resolveKey(cwd, git, env) {
  const literal = normalizePath(cwd)

  // No `.git` anywhere up the tree means nothing to resolve; skipping the git
  // process keeps the common case (a plain directory) cheap.
  if (!hasGitMarkerUpward(cwd)) return literal

  try {
    const top = git(['rev-parse', '--show-toplevel'], cwd, env).trim()
    if (!top) return literal

    // A linked worktree reports a git-dir inside the shared common dir, e.g.
    // `<main>/.git/worktrees/<name>`. A normal checkout has git-dir == common-dir,
    // and so does a submodule's own checkout, so that comparison is the test.
    const gitDir = resolveAgainst(cwd, git(['rev-parse', '--git-dir'], cwd, env).trim())
    const commonDir = resolveAgainst(cwd, git(['rev-parse', '--git-common-dir'], cwd, env).trim())
    if (!gitDir || !commonDir || gitDir === commonDir) {
      // Ordinary checkout. The directory itself is the project, not the
      // repository root: a session started in `repo/apps/web` is about that
      // sub-project, and collapsing it to the root would merge it with sessions
      // that never touched it.
      return normalizePath(cwd)
    }

    // Linked worktree. The main worktree root is the parent of the common dir
    // when the common dir is named `.git`. If it is not (a bare repo, a
    // `--separate-git-dir` checkout, an unusual layout), do not guess.
    const mainRoot = path.isAbsolute(commonDir) ? commonDir : path.resolve(cwd, commonDir)
    if (path.basename(mainRoot) !== '.git') return normalizePath(top)
    const mainWorkTree = path.dirname(mainRoot)

    // Keep the relative position inside the worktree, so a session started in
    // the worktree's own subdirectory keeps its subdirectory identity.
    const relative = normalizePath(path.relative(normalizePath(top), normalizePath(cwd)))
    if (!relative || relative.startsWith('..')) return normalizePath(mainWorkTree)
    return normalizePath(path.join(mainWorkTree, relative))
  } catch {
    // git missing, timed out, or the directory vanished mid-run. The literal
    // path is always a correct - if possibly finer-grained - answer.
    return literal
  }
}

/** Turn a possibly-relative git output path into an absolute one. */
function resolveAgainst(cwd, value) {
  if (!value) return null
  return normalizePath(path.isAbsolute(value) ? value : path.resolve(cwd, value))
}

/**
 * Is there a `.git` marker at or above this directory?
 *
 * Checked by walking up rather than by running git, so a plain directory costs
 * nothing. Stops at the filesystem root.
 */
function hasGitMarkerUpward(cwd) {
  let dir = path.resolve(cwd)
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return true
    } catch {
      return false
    }
    const parent = path.dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
  return false
}

function defaultGit(args, cwd, env) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  })
}

/** Slashes one way, no trailing slash, case-insensitive on Windows. */
export function normalizePath(value) {
  if (typeof value !== 'string') return ''
  const slashed = value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed
}

/** Drop cached answers - used by tests, and after a worktree is added. */
export function clearProjectKeyCache() {
  cache.clear()
}
