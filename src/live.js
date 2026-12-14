// Keeping the memory current while work is happening.
//
// Stage 8 of `docs/MEMORY-LAYER-PLAN.md` asked when to write memory, and deferred the
// answer pending a week of observation. The observation never happened, and the reason
// is in the framing: it asked when the USER should archive, when the actual question is
// when the MEMORY should catch up.
//
// The store already rescans every harness's storage on a timer - five seconds, by
// default - because the session list has to stay fresh. That scan is the signal. A
// session whose `updatedAt` moved is a session with new turns, and its page is now out
// of date. Nobody has to remember to do anything.
//
// What this deliberately does NOT do:
//
//   - Call a model. The scan is free, so the catch-up it triggers must be free too;
//     a background timer that spends quota gets switched off the first time someone
//     reads a bill.
//   - Archive. Compression costs money and writes megabytes; the page is refreshed from
//     what is already compressed. A session with no compression yet is left alone until
//     an explicit `digest` run, which is a decision with a price tag.
//   - Touch a page that is newer than the session. A page someone edited by hand, or
//     one written by `relay_note` after the session went quiet, is the fresher record.
//
// The effect is that a project page written this morning absorbs this afternoon's
// decisions without anyone running a command.

import fs from 'node:fs'
import path from 'node:path'
import { writeCachedPage } from './page-writer.js'
import { readCompressed } from './compress.js'
import { projectSlug, wikiRoot } from './wiki.js'

/**
 * Which sessions have moved since their page was written.
 *
 * A page records `source_session` and `updated` in its front matter. Comparing the two
 * against the session asks the only question that matters - is the page older than the
 * work it describes - without keeping a second state file that could drift.
 */
export function stalePages(store, config) {
  const root = wikiRoot(config)
  const projectsDir = path.join(root, 'projects')
  if (!fs.existsSync(projectsDir)) return []

  const out = []
  const seen = new Set()
  for (const session of store.list()) {
    if (!session.cwd) continue
    const slug = projectSlug(session.cwd)
    if (!slug || seen.has(slug)) continue
    const file = path.join(projectsDir, `${slug}.md`)
    let page
    try {
      page = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const written = Date.parse(/^updated:\s*(.+)$/m.exec(page)?.[1]?.trim() ?? '')
    const sessionAt = Number(session.updatedAt) || 0
    if (!Number.isFinite(written) || !sessionAt) continue
    // A minute of slack: the page is written during the same second the session was
    // last saved more often than not, and rewriting it on a tie would make the free
    // tier run forever.
    if (sessionAt <= written + 60_000) continue
    // Only projects whose sessions are already compressed. Refreshing a page from
    // nothing would replace its content with a stub.
    // The session's own update time is the anchor: there is no archive to bind a cache
    // to here, and `readCompressed` treats "no anchor at all" as unverifiable and
    // returns null. Passing it is what makes a cached compression readable at all -
    // without it, every project on this machine reported zero compressed sessions.
    let compressed = null
    try {
      compressed = readCompressed(config, session, null, session.updatedAt ?? null) ?? null
    } catch {
      compressed = null
    }
    if (!compressed) continue
    seen.add(slug)
    out.push({ slug, file, session, compressed })
  }
  return out
}

/**
 * Refresh the pages that are behind, and report what changed.
 *
 * Bounded on purpose. The first run on a machine with hundreds of stale pages should
 * not turn a startup into a batch job; the caller gets a count and the rest happens on
 * the next tick, which is seconds away.
 */
export async function catchUp(store, config, { limit = 3 } = {}) {
  const stale = stalePages(store, config).slice(0, limit)
  const written = []
  const failed = []
  for (const item of stale) {
    try {
      await writeCachedPage(config, store, item.session, item.compressed)
      written.push(item.slug)
    } catch (err) {
      failed.push({ slug: item.slug, reason: err.message })
    }
  }
  return { written, failed }
}

/**
 * Run `catchUp` whenever the store rescans.
 *
 * Returns a function that unsubscribes. Errors are swallowed into the result rather
 * than thrown: this runs inside a timer, and an exception here must not stop the scan
 * that the whole panel depends on.
 */
export function livePages(store, config, { intervalMs = 60_000 } = {}) {
  let last = 0
  let running = false
  const tick = async () => {
    // A guard rather than a queue: if the last catch-up is still running, this scan's
    // signal is dropped and the next one picks it up. Page writes are idempotent, so a
    // missed signal costs one interval, not a lost update.
    if (running) return
    const now = Date.now()
    if (now - last < intervalMs) return
    running = true
    last = now
    try {
      const result = await catchUp(store, config)
      if (result.written.length || result.failed.length) {
        const parts = []
        if (result.written.length) parts.push(`refreshed ${result.written.join(', ')}`)
        if (result.failed.length) parts.push(`failed ${result.failed.map((f) => f.slug).join(', ')}`)
        process.stderr.write(`live: ${parts.join('; ')}\n`)
      }
    } catch (err) {
      process.stderr.write(`live: ${err.message}\n`)
    } finally {
      running = false
    }
  }
  const listener = () => void tick()
  const off = typeof store.on === 'function' ? store.on(listener) : () => {}
  // The first pass runs now rather than on the first scan: a page that is already
  // stale should not wait five seconds for the panel to poll.
  void tick()
  return off
}
