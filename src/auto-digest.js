// Building the memory without being asked.
//
// `sessionbus digest` has to be run by hand, and it is not being run: on this machine
// 239 sessions across the twelve largest projects hold seventeen compressions, and one
// project page exists. The mechanism works; nobody remembers to start it.
//
// That is the problem `docs/MEMORY-LAYER-PLAN.md` calls stage 8, "写入时机", deferred
// pending a week of observation. That was the wrong order - the memory is empty, so
// there is nothing to observe. This is the smallest version that makes it grow.
//
// Two tiers, because they cost different things:
//
//   FREE   a session that already has a valid compression only needs its page written.
//          No model call, no tokens. Safe on every start.
//
//   PAID   a session with no compression needs the model. That spends the user's quota,
//          and a memory layer must never quietly do that on a timer. Off unless asked
//          for, and bounded per run even then.
//
// The distinction is not an optimisation. A background job that spends money on startup
// gets disabled the first time someone watches a bill - and then the memory stops growing
// again. Free work can always run; paid work has to be asked for.

import fs from 'node:fs'
import { groupByProject, isAddressPath } from './projects.js'
import { readCompressed } from './compress.js'
import { archiveFiles } from './archive.js'

/** A session's archive fingerprint, summed across its version files. */
function fingerprint(config, session) {
  const files = archiveFiles(config, session)
  if (files.length === 0) return null
  let size = 0
  let mtimeMs = 0
  for (const file of files) {
    try {
      const stat = fs.statSync(file)
      size += stat.size
      if (stat.mtimeMs > mtimeMs) mtimeMs = stat.mtimeMs
    } catch {
      continue
    }
  }
  return { size, mtimeMs }
}

/**
 * What there is to do, without doing any of it.
 *
 * `free` is projects whose sessions all have a valid compression - writing their pages
 * costs nothing. `paid` counts what a model run would have to do, and is only populated
 * when the caller asks for it, so an accidental call cannot imply consent to spend.
 *
 * The group with no project is excluded for the reason `digest` excludes it: 155 sessions
 * whose working directory is a dialogue UUID have nothing in common, and one page listing
 * a LoRA tutorial beside a BaZi question is a page about nothing.
 */
export function planAutoDigest(store, config, { includePaid = false } = {}) {
  const sessions = store.list()
  const projects = groupByProject(sessions).filter((p) => p.key !== 'unknown')
  const free = []
  const paid = []

  for (const project of projects) {
    const key = project.key.toLowerCase()
    const inProject = sessions.filter((s) => !isAddressPath(s.cwd) && (s.cwd || '').toLowerCase() === key)
    const freeSessions = []
    const paidSessions = []
    for (const session of inProject) {
      // An empty session summarises to nothing and is not worth a page.
      if ((session.turnCount ?? 0) === 0) continue
      const cached = readCompressed(config, session, fingerprint(config, session), session.updatedAt ?? null)
      if (cached) freeSessions.push(session)
      else paidSessions.push(session)
    }
    if (freeSessions.length > 0) free.push({ project, sessions: freeSessions })
    if (includePaid && paidSessions.length > 0) paid.push({ project, sessions: paidSessions })
  }

  // Largest first, so a paid run with a small budget spends it where there is most to
  // say rather than on whichever project sorted first.
  paid.sort((a, b) => b.project.turns - a.project.turns)

  return {
    free,
    freeSessions: free.reduce((n, w) => n + w.sessions.length, 0),
    paid,
    paidSessions: paid.reduce((n, w) => n + w.sessions.length, 0),
  }
}

/**
 * Run the free tier: write pages for sessions whose compression already exists.
 *
 * `writePage` is injected because this module has no business knowing how a page is
 * rendered - the caller passes `writeWiki`, and a test can pass a recorder.
 *
 * Stops between sessions rather than mid-write, so an interrupted run leaves whole pages
 * and the next run picks up the rest.
 */
export async function runFreeTier(plan, { writePage, limit = Infinity, onProgress = null } = {}) {
  const done = []
  const failed = []
  let visited = 0
  for (const work of plan.free) {
    for (const session of work.sessions) {
      if (visited >= limit) return { done, failed, stopped: true }
      visited += 1
      try {
        await writePage(session)
        done.push(session.key)
        onProgress?.(session, work.project)
      } catch (err) {
        failed.push({ key: session.key, error: err.message })
      }
    }
  }
  return { done, failed, stopped: false }
}
