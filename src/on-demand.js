// Compressing a project the moment an agent asks about it.
//
// The alternatives were both measured and both wrong for this machine:
//
//   everything up front   485 sessions to compress, 76-278s each, roughly eight hours
//                         and the matching token bill - spent on 374 sessions of fifty
//                         turns or fewer that nobody may ever ask about
//   nothing automatic     `sessionbus digest` has to be remembered, and it was not:
//                         18 of 580 sessions compressed, four project pages
//
// A memory layer is queried, not preloaded. So the page is built when someone reads it,
// from that project's own sessions, and cached - which the existing compression cache
// already makes free on every later read. `src/live.js` then keeps it current.
//
// What this costs is honest: the first question about an uncompressed project is slow,
// because the answer is being written. That is stated in the reply rather than hidden
// behind a spinner, and a caller that cannot wait can pass `budget: 0` to get whatever
// already exists.
//
// The one rule it keeps from the rest of the codebase: nothing here runs a model unless
// an agent actually asked. A background job that spends quota gets switched off.

import { compressSession, readCompressed, writeCompressed } from './compress.js'
import { writeCachedPage } from './page-writer.js'
import { groupByProject, isAddressPath } from './projects.js'
import { projectSlug } from './wiki.js'

/**
 * The sessions that belong to a project slug, largest first.
 *
 * Largest first is deliberate: a project's page is described by its biggest sessions
 * (the rule `renderProjectPage` already follows), so a tight budget spends itself where
 * there is most to say.
 */
export function sessionsForSlug(store, slug, { limit = 3 } = {}) {
  const all = store.list()
  const inProject = []
  for (const s of all) {
    if (!s.cwd || isAddressPath(s.cwd)) continue
    if (projectSlug(s.cwd) !== slug) continue
    if ((s.turnCount ?? 0) === 0) continue
    inProject.push(s)
  }
  inProject.sort((a, b) => (b.turnCount ?? 0) - (a.turnCount ?? 0))
  return inProject.slice(0, limit)
}

/**
 * Make sure a project has a page, compressing its sessions if it does not.
 *
 * `budget` is the number of sessions that may be compressed in this call. 0 means
 * "do not spend anything, tell me what is missing" - which is what the index and the
 * panel use, because neither should quietly start a bill.
 *
 * Returns what happened, including the cost, so the caller can say so out loud.
 */
/**
 * Write a project page from compressions that already exist. Never calls a model.
 *
 * Kept separate from `ensureProjectPage` because the two are asked at different moments:
 * this one is safe to run from an index render or a panel refresh, and the other is the
 * deliberate purchase.
 *
 * Measured before it existed: `relay_wiki(project, budget: 0)` answered "call again with
 * budget=1" for `rakkomemo`, which already had a compression on disk. The page was free
 * and it asked for money instead.
 */
export async function pageFromCache(store, config, slug, { maxTurns = 400 } = {}) {
  // Every session, not just the largest few: `sessionsForSlug` sorts by size, and the
  // largest session of a busy project is often the one that has never been compressed.
  // Measured on `rakkomemo`: its top three sessions had no cache and its fifth did, so a
  // head-only check said "no compression on disk" while one sat there.
  const sessions = sessionsForSlug(store, slug, { limit: Infinity })
  const withCache = sessions
    .map((session) => {
      try {
        return { session, cached: readCompressed(config, session, null, session.updatedAt ?? null) }
      } catch {
        return { session, cached: null }
      }
    })
    .filter((row) => row.cached)

  if (withCache.length === 0) return { ok: false, reason: 'no compression on disk' }

  const lead = withCache[0]
  await writeCachedPage(config, store, lead.session, lead.cached, { maxTurns })
  return { ok: true, slug, sessions: withCache.length, compressedNow: [] }
}

export async function ensureProjectPage(store, config, summarizer, slug, { budget = 2, maxTurns = 400 } = {}) {
  const sessions = sessionsForSlug(store, slug)
  if (sessions.length === 0) {
    return { ok: false, reason: 'no sessions for this project', slug }
  }

  const compressedNow = []
  const already = []
  const skipped = []

  for (const session of sessions) {
    let cached = null
    try {
      cached = readCompressed(config, session, null, session.updatedAt ?? null) ?? null
    } catch {
      cached = null
    }
    if (cached) {
      already.push(session.key)
      continue
    }
    if (compressedNow.length >= budget) {
      skipped.push(session.key)
      continue
    }
    const turns = store.turnsFor(session.key, { maxTurns }) || []
    if (turns.length === 0) {
      skipped.push(session.key)
      continue
    }
    try {
      const result = await compressSession({ turns, summarizer, config })
      writeCompressed(config, session, result, null, session.updatedAt ?? null)
      compressedNow.push(session.key)
    } catch (err) {
      skipped.push(`${session.key} (${err.message})`)
    }
  }

  // The page is written from whatever compression exists now, including the ones just
  // made. Writing it needs a compression to describe; without one there is nothing to
  // render and the caller is told the project is still unindexed.
  const lead = sessions.find((s) => {
    try {
      return Boolean(readCompressed(config, s, null, s.updatedAt ?? null))
    } catch {
      return false
    }
  })
  if (!lead) {
    return {
      ok: false,
      reason: 'no compression available and none could be made',
      slug,
      compressedNow,
      skipped,
    }
  }

  const cached = readCompressed(config, lead, null, lead.updatedAt ?? null)
  await writeCachedPage(config, store, lead, cached, { maxTurns })

  return {
    ok: true,
    slug,
    compressedNow,
    already,
    skipped,
    remaining: sessions.length - already.length - compressedNow.length,
  }
}
