// Warming the compression cache in the background, after a transfer succeeds.
//
// Why here and not on startup. Compression costs model calls, so warming every
// session on launch would spend the user's quota on projects they may never hand
// off. A completed transfer is the signal that a project matters: the user has
// just done the thing this tool exists for. Warming its other sessions then is
// spending on evidence rather than on a guess.
//
// Three properties matter more than throughput:
//
//   never block   A transfer must finish whether or not warming does. The queue
//                 runs detached, after the handoff has already returned, and a
//                 failure there is never reported as a failure of the transfer.
//   retry         Model calls fail transiently. One attempt would leave a session
//                 permanently cold and every later handoff slow; unlimited retries
//                 would hammer a gateway that is already unhappy. Backoff, capped.
//   idempotent    Two transfers of the same project must not compress the same
//                 session twice at once, so in-flight work is keyed and shared.

import { archiveFiles } from './archive.js'
import { projectKey } from './project.js'
import { isRelayStub } from './related.js'

/** Sessions that are worth warming, in priority order. */
export function warmTargets(sessions, source, { turnCounts = null, minTurns = 8, limit = 20, isWarm = null } = {}) {
  if (!Array.isArray(sessions) || !source?.cwd) return []
  const key = projectKey(source.cwd)
  const out = []

  for (const session of sessions) {
    if (!session || session.id === undefined) continue
    if (session.harness === source.harness && session.id === source.id) continue
    if (!session.cwd || projectKey(session.cwd) !== key) continue
    if (isRelayStub(session.title)) continue
    const turns = turnCounts instanceof Map ? turnCounts.get(`${session.harness}:${session.id}`) ?? null : null
    if (typeof turns === 'number' && turns < minTurns) continue
    // Already warm means the work is done; queuing it again reports progress
    // that is not happening and, on a live process, re-runs the compression.
    if (isWarm && isWarm(session)) continue
    out.push({ session, turns: turns ?? 0 })
  }

  // Largest first: those are the ones a later brief leans on, and the ones whose
  // absence would cost the most time.
  out.sort((a, b) => b.turns - a.turns)
  return out.slice(0, limit)
}

/**
 * A detached warming queue.
 *
 * One instance per process. Work is added after a transfer; the queue drains in
 * the background on its own, and nothing awaits it.
 */
export function createWarmer({
  overviewFor,
  log = () => {},
  maxAttempts = 3,
  baseDelayMs = 2000,
  concurrency = 2,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const inFlight = new Map()
  const queue = []
  const stats = { queued: 0, done: 0, failed: 0, skipped: 0, running: 0 }

  /** Already warm? Then there is nothing to do and no model call to make. */
  const seen = new Set()

  /**
   * Add sessions to the queue. Returns immediately.
   *
   * Deliberately synchronous and unawaited: the caller is a finishing handoff,
   * and a warm-up that could delay it would be a warm-up nobody wants.
   */
  function add(sessions, { projectKey: pk = null } = {}) {
    let added = 0
    for (const session of sessions ?? []) {
      const key = `${session.harness}:${session.id}`
      if (seen.has(key) || inFlight.has(key)) {
        stats.skipped += 1
        continue
      }
      seen.add(key)
      queue.push({ key, session, project: pk })
      added += 1
    }
    stats.queued += added
    if (added > 0) drain()
    return added
  }

  function drain() {
    while (stats.running < concurrency && queue.length > 0) {
      const item = queue.shift()
      stats.running += 1
      void runOne(item).finally(() => {
        stats.running -= 1
        drain()
      })
    }
  }

  async function runOne({ key, session, project }) {
    try {
      await withRetry(() => overviewFor(session), { maxAttempts, baseDelayMs, sleep, log, key })
      stats.done += 1
      log('warm ok', { key, project })
    } catch (err) {
      // Recorded, not thrown. A warm-up failure is not a transfer failure, and
      // making it visible as one would be worse than the slowness it causes.
      stats.failed += 1
      log('warm failed', { key, project, error: err.message })
    } finally {
      inFlight.delete(key)
    }
  }

  async function withRetry(fn, { maxAttempts, baseDelayMs, sleep, log, key }) {
    let lastError = null
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await fn()
      } catch (err) {
        lastError = err
        if (attempt === maxAttempts) break
        // Exponential backoff: a gateway that is rate-limiting needs room, and a
        // fixed short delay would just produce the same rejection again.
        const delay = baseDelayMs * 2 ** (attempt - 1)
        log('warm retry', { key, attempt, delay, error: err.message })
        await sleep(delay)
      }
    }
    throw lastError
  }

  return {
    add,
    stats: () => ({ ...stats, pending: queue.length }),
    /** Resolve when the queue is empty. For tests and for a shutdown drain. */
    async idle() {
      while (queue.length > 0 || stats.running > 0) {
        await sleep(25)
      }
    },
  }
}

/**
 * Warm a project's sessions after a successful transfer.
 *
 * Wraps the queue in the one policy the caller should not have to restate: only
 * on success, and never in a way that can fail the handoff.
 *
 * @returns {number} How many sessions were queued. Never throws.
 */
export function warmAfterTransfer({ warmer, store, session, turnCounts, limit = 20, isWarm = null, log = () => {} }) {
  try {
    if (!warmer || !session?.cwd) return 0
    const candidates = warmTargets(store.sessions, session, { turnCounts, limit, isWarm })
    if (candidates.length === 0) return 0
    return warmer.add(
      candidates.map((c) => c.session),
      { projectKey: projectKey(session.cwd) },
    )
  } catch (err) {
    log('warm skipped', { error: err.message })
    return 0
  }
}

/**
 * Is this session's compression already cached and still valid?
 *
 * The same check the reader makes, so "warm" means the same thing everywhere:
 * a cache entry whose anchor - the archive, or the session's update time when
 * there is no archive - has not moved.
 */
export function makeIsWarm({ config, transcriptPath, fs, compress }) {
  return (session) => {
    // `transcriptPath` is a directory now, so statting it would report the directory's
    // size - a constant - and every session would look warm or cold for the wrong
    // reason. Summed over the files that hold turns instead.
    const files = archiveFiles(config, session)
    let stat = null
    if (files.length > 0) {
      let size = 0
      let mtimeMs = 0
      for (const file of files) {
        try {
          const s = fs.statSync(file)
          size += s.size
          if (s.mtimeMs > mtimeMs) mtimeMs = s.mtimeMs
        } catch {
          continue
        }
      }
      stat = { size, mtimeMs }
    }
    return Boolean(compress.readCompressed(config, session, stat, session.updatedAt ?? null))
  }
}
