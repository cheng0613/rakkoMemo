// The mirror loop: keep published sessions up to date with their source.
//
// Why a loop at all. A publication is only useful if it reflects the session as it
// is now. Without a loop the "published" copy is a snapshot, which is the model
// this replaces.
//
// Why it only touches published sessions. Reading every session's transcript on a
// timer is exactly what made the panel freeze (see the perf notes in
// docs/ARCHIVE-QUERY-PLAN.md): 574 transcripts re-parsed every few seconds. A
// published session is a deliberate choice, and in practice there will be a
// handful - so the loop's cost is bounded by what the user asked for, not by how
// many sessions happen to exist.
//
// The loop is deliberately sequential and slow. It is a background housekeeping
// task; correctness matters far more than throughput, and one slow harness must
// not cause a burst of writes.

import { publishedSessions, syncPublished, writeFeed } from './publish.js'

/** How often to check, unless overridden. */
export const DEFAULT_INTERVAL_MS = 15000

/**
 * Create a mirror loop.
 *
 * `turnsFor(session)` must return the session's current turns, or null when the
 * harness no longer reports it at all. Returning `[]` for a missing session would
 * be read as "the session became empty", which `syncPublished` would treat as a
 * truncation rather than an absence - and those two deserve different answers.
 *
 * `log` receives one line per interesting event, never per poll: a loop that logs
 * every 15 seconds trains the user to ignore its output.
 */
export function createMirror({
  config,
  turnsFor,
  listPublished = () => publishedSessions(config),
  sync = syncPublished,
  intervalMs = DEFAULT_INTERVAL_MS,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (typeof turnsFor !== 'function') throw new Error('createMirror needs turnsFor(session)')

  const stats = { cycles: 0, synced: 0, appendedTurns: 0, gone: 0, failed: 0, lastCycleAt: null }
  let timer = null
  let running = false

  /**
   * One pass over every published session.
   *
   * Exported through the returned object so tests and the CLI can drive it
   * directly rather than waiting for a timer.
   */
  async function tick() {
    // A cycle that is still running must not be started again: an overlap would
    // write the same transcript twice and make "appended" meaningless.
    if (running) return { skipped: 'in flight' }
    running = true
    const outcomes = []
    try {
      stats.cycles += 1
      stats.lastCycleAt = new Date(now()).toISOString()
      const published = listPublished()

      for (const entry of published) {
        const session = { harness: entry.harness, id: entry.id }
        let turns
        try {
          // Awaited: a harness read may be asynchronous, and silently passing a
          // Promise through would reach `turns.entries` and throw a message that
          // says nothing about the real cause.
          turns = await turnsFor(session)
        } catch (err) {
          // A harness mid-write or locked must not stop the others, and must not be
          // reported as "source gone" - it is still there, just unreadable this
          // second.
          stats.failed += 1
          outcomes.push({ key: `${entry.harness}:${entry.id}`, ok: false, error: err.message })
          continue
        }

        try {
          const result = sync(config, session, turns)
          outcomes.push({ key: `${entry.harness}:${entry.id}`, ...result })
          if (result?.ok) {
            stats.synced += 1
            stats.appendedTurns += result.appended ?? 0
            if (result.sourceGone) {
              // Counted every cycle - it is still true - but announced once. A
              // condition that persists is not a stream of events, and a loop that
              // repeats it every 15 seconds trains the user to ignore the log.
              if (result.changed) {
                stats.gone += 1
                log(`source gone: ${entry.harness}:${entry.id} - the published copy is now the only one`)
              }
            } else if (result.appended > 0) {
              log(`mirrored ${result.appended} new turn(s) into ${entry.harness}:${entry.id}`)
            }
          }
        } catch (err) {
          stats.failed += 1
          outcomes.push({ key: `${entry.harness}:${entry.id}`, ok: false, error: err.message })
        }
      }

      // Rebuilt only when a session actually changed.
      //
      // `syncPublished` already rewrites the feed when it records something, so an
      // unconditional rebuild here would write it a second time on every cycle -
      // a file touched every 15 seconds on a machine where nothing is happening.
      const changedSomething = outcomes.some((o) => o?.ok && o.changed === true)
      if (published.length > 0 && changedSomething) {
        try {
          writeFeed(config)
        } catch (err) {
          log(`feed rebuild failed: ${err.message}`)
        }
      }
      return { outcomes }
    } finally {
      running = false
    }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => {
      tick().catch((err) => log(`mirror cycle failed: ${err.message}`))
    }, intervalMs)
    // Never keep the process alive just to poll: the desktop shell owns the
    // lifetime, and a bare CLI should be able to exit.
    timer.unref?.()
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
  }

  return { tick, start, stop, stats, get running() { return running } }
}
