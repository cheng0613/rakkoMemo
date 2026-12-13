import { archiveFiles } from './archive.js'
// Cross-session synthesis: what a project knows, not what one conversation did.
//
// The handoff summarised a single session. That is the wrong unit for this tool's
// purpose - an external memory that other agents draw on. A project's state is
// spread over many conversations, and a decision made three sessions ago simply is
// not in the one being handed off. Until now the wiki page accumulated decisions
// across sessions, but the summary above them still described one conversation,
// so the two disagreed about what the project looked like.
//
// Feeding raw transcripts is not an option. A real project directory on this
// machine holds 38 substantial sessions; at 60 KB of transcript each that is over
// two megabytes of input, far past any context and pointless to attempt. So this
// works on the compressed overviews - each session already reduced to a few KB -
// which is exactly why layered compression had to come first.
//
// The result is a project brief: what the work is, what was settled and why, what
// is still open, and which sessions each statement came from. Attribution matters
// as much as the content: a claim without a session id cannot be checked, and an
// unchecked claim is what this whole system exists to avoid.

import { dataDir } from './paths.js'
import { projectKey } from './project.js'
import { isRelayStub } from './related.js'

const SYNTHESIS_SYSTEM = `You are writing the project brief for a handoff document. The input is one summary per past session on this project, each labelled with its session id and date.

Rules:
- Write in the same language the session summaries use.
- State only what the summaries state. Never invent. Mark uncertainty as 未确认.
- Every claim must be attributed with the session id it came from, in the form （cindy:4610fe50）.
- Where sessions disagree, say so and give both. Do not silently pick one.
- Prefer the most recent statement when a choice was revised, but note that it was revised.
- Do not include secrets, keys or tokens.

Output exactly these sections:

## 项目目标
Two or three sentences: what this project is for. Synthesise across sessions, do not just quote the first one.

## 已定事项
Bullets. Choices that are settled, each with its session id and the reason when given. If a later session revised an earlier choice, state the final one and note the revision.

## 当前进展
What exists now, grouped by area of work rather than by session. Note which session established each state.

## 悬而未决
Bullets. Open questions, blocked work, and things decided differently across sessions. Attribute each.

## 应避开的路
Bullets. Approaches already tried and abandoned, with the session that established they fail. This is the most valuable section: it is what stops the next agent repeating known mistakes. Write 无 if there is nothing.

## 会话索引
For each input session, one line: session id, date, and one clause saying what it contributed.`

/**
 * Sessions that belong in a project brief.
 *
 * Shares the criteria used elsewhere, for the same reasons: a two-turn probe is
 * not a piece of project history, and a session whose title is a delivered packet
 * is residue from an earlier transfer. Aggregating either would fill the brief
 * with noise and make it look richer than the project actually is.
 */
export function aggregateCandidates(sessions, source, { turnCounts = null, minTurns = 8, limit = 12 } = {}) {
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
    out.push({ session, turns })
  }

  // Largest first, then most recent: the brief should lean on the sessions that
  // actually carry the project's history.
  out.sort((a, b) => {
    const byTurns = (b.turns ?? 0) - (a.turns ?? 0)
    if (byTurns !== 0) return byTurns
    return (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0)
  })
  return out.slice(0, limit)
}

/** How many characters of overviews to feed the synthesis model. */
const DEFAULT_BUDGET = 40000

/**
 * Compose the input for the synthesis call.
 *
 * Each session contributes its compressed overview, or its chunk summaries when
 * no overview exists (a session short enough to be one chunk). The budget is
 * shared fairly: a session with a huge overview does not crowd out the rest,
 * because the brief is about the project, not about its longest conversation.
 */
export function composeBriefInput(entries, { budget = DEFAULT_BUDGET } = {}) {
  const usable = entries.filter((e) => e?.text && String(e.text).trim())
  if (usable.length === 0) return { text: '', used: [], dropped: [] }

  const perSession = Math.max(1200, Math.floor(budget / usable.length))
  const used = []
  const dropped = []
  const blocks = []

  for (const entry of usable) {
    const header = [
      `## 会话 ${entry.harness}:${entry.id}`,
      entry.title ? `标题：${entry.title}` : null,
      entry.updatedAt ? `时间：${new Date(entry.updatedAt).toISOString().slice(0, 10)}` : null,
    ]
      .filter(Boolean)
      .join('\n')

    const body = String(entry.text)
    // Trim per session, and say so: a silently shortened input would make the
    // brief look like it covered more than it did.
    const trimmed = body.length > perSession ? `${body.slice(0, perSession)}\n… [本会话摘要已截断]` : body
    used.push({ harness: entry.harness, id: entry.id, chars: trimmed.length })
    blocks.push(`${header}\n\n${trimmed}`)
  }

  for (const entry of entries) {
    if (!entry?.text || !String(entry.text).trim()) {
      dropped.push({ harness: entry?.harness, id: entry?.id, reason: 'no summary' })
    }
  }

  return { text: blocks.join('\n\n---\n\n'), used, dropped }
}

/**
 * Build the project brief.
 *
 * @param {object} options
 * @param {object} options.source    The session being handed off.
 * @param {object[]} options.sessions Every known session.
 * @param {Map} options.turnCounts   Turn counts, for filtering.
 * @param {Function} options.overviewFor  Async: session → compressed overview text.
 * @param {object} options.summarizer
 * @returns {Promise<object>} A brief, or a reason it could not be built.
 */
export async function buildProjectBrief({
  source,
  sessions,
  turnCounts,
  overviewFor,
  summarizer,
  config,
  budget = DEFAULT_BUDGET,
  // Optional: session → a string that changes when its overview would. Used only
  // to decide whether a cached brief is still valid.
  stampFor = null,
  cache = true,
  model = null,
} = {}) {
  if (!summarizer?.available) return { ok: false, reason: 'no summarizer configured' }
  if (!source?.cwd) return { ok: false, reason: 'session has no working directory' }

  const candidates = aggregateCandidates(sessions, source, { turnCounts })

  const entries = [
    // The source session is part of its own project's history; leaving it out
    // would make the brief describe everywhere except where the user is.
    { session: source, role: 'source' },
    ...candidates.map((c) => ({ session: c.session, role: 'earlier' })),
  ]

  // The fingerprint is computed BEFORE any compression runs.
  //
  // Overviews are expensive - an uncached session costs a minute of model time -
  // and the fingerprint does not depend on them, only on which sessions are
  // involved and when each was last updated. Building the overviews first made
  // every cached run pay the full cost anyway, which is the opposite of a cache.
  const fingerprintEntries = entries.map((entry) => ({
    key: `${entry.session.harness}:${entry.session.id}`,
    stamp: stampFor ? stampFor(entry.session) : (entry.session.updatedAt ?? null),
  }))
  const fingerprint = briefFingerprint(fingerprintEntries, { model })
  if (cache) {
    const cached = readCachedBrief(config, fingerprint)
    if (cached?.brief) {
      return {
        ok: true,
        brief: cached.brief,
        sessions: cached.sessions ?? [],
        considered: entries.length,
        dropped: cached.dropped ?? 0,
        chars: cached.chars ?? 0,
        cached: true,
        cachedAt: cached.createdAt,
      }
    }
  }

  const withOverviews = []
  for (const entry of entries) {
    let text = null
    try {
      text = await overviewFor(entry.session)
    } catch {
      text = null
    }
    withOverviews.push({
      harness: entry.session.harness,
      id: entry.session.id,
      title: entry.session.title ?? null,
      updatedAt: entry.session.updatedAt ?? null,
      text,
    })
  }

  const composed = composeBriefInput(withOverviews, { budget })
  if (!composed.text.trim()) {
    return { ok: false, reason: 'no session summaries available', sessions: 0 }
  }

  let result
  try {
    result = await summarizer.summarize(composed.text, { system: SYNTHESIS_SYSTEM })
  } catch (err) {
    return { ok: false, reason: err.message, sessions: composed.used.length }
  }
  if (!result?.ok) {
    return { ok: false, reason: result?.error ?? 'synthesis failed', sessions: composed.used.length }
  }

  const payload = {
    brief: result.text,
    // Reported so the packet can say what the brief rests on. A brief that
    // silently covered three of forty sessions would read as the whole project.
    sessions: composed.used.map((e) => ({ harness: e.harness, id: e.id, chars: e.chars })),
    considered: entries.length,
    dropped: composed.dropped.length,
    chars: composed.text.length,
  }
  if (cache) {
    try {
      writeCachedBrief(config, fingerprint, payload)
    } catch {
      /* a cache that cannot be written must not fail the handoff */
    }
  }
  return { ok: true, ...payload, cached: false }
}

/**
 * An overview source that compresses on demand and caches against the archive.
 *
 * A session does not have to be archived to be compressed - reading its turns is
 * enough - but only an archived session gets a durable cache, because only then is
 * there a file whose mtime can invalidate it. Getting this wrong silently dropped
 * every unarchived session from the brief, leaving a project brief built from one
 * conversation and presented as the whole project.
 *
 * @param {object} options
 * @param {object} options.store       Store providing turnsFor.
 * @param {object} options.config
 * @param {object} options.summarizer
 * @param {Function} options.transcriptPath  config+session → archive file path.
 * @param {object} options.fs           Filesystem, injectable for tests.
 * @param {object} options.compress     { readCompressed, writeCompressed, compressSession }.
 */

/**
 * Size and mtime of a session's archive, summed across its version files.
 *
 * Null when nothing is archived, which `readCompressed` treats as "use the session's
 * update time instead" - the same rule as before, now fed a number that means
 * something.
 */
function archiveFingerprint(config, session) {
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
  // A single file's shape, so `readCompressed` needs no change: it compares `size`
  // and `mtimeMs` and does not care how many files those came from.
  return { size, mtimeMs }
}

export function overviewSource({ store, config, summarizer, transcriptPath, fs, compress }) {
  const memo = new Map()

  return async function overviewFor(session) {
    const key = `${session.harness}:${session.id}`
    if (memo.has(key)) return memo.get(key)

    // The archive is a directory of version files now, so `stat` on it returns the
    // directory's own size - a constant - instead of how much transcript there is.
    // A cache keyed on that constant would look valid after the conversation had
    // changed again, which is the one thing a compression cache must not do.
    //
    // So the fingerprint is summed over the files that actually hold turns.
    const stat = archiveFingerprint(config, session)

    const updatedAt = session.updatedAt ?? null
    {
      const cached = compress.readCompressed(config, session, stat, updatedAt)
      if (cached) {
        const text = cached.overview || flattenParts(cached)
        memo.set(key, text)
        return text
      }
    }

    const turns = store.turnsFor(key, { maxTurns: Infinity }) || []
    if (turns.length === 0) {
      memo.set(key, null)
      return null
    }

    let result
    try {
      result = await compress.compressSession({ turns, summarizer, config })
    } catch {
      memo.set(key, null)
      return null
    }
    const text = result.overview || flattenParts(result)
    memo.set(key, text)
    // Written even without an archive, bound to the session's update time.
    //
    // Skipping it meant an unarchived session's compression was discarded as soon
    // as it was produced, so background warming could never make a later handoff
    // faster - it did the work and threw it away.
    compress.writeCompressed(config, session, result, stat, updatedAt)
    return text
  }
}

/** When a session has no overview, its part summaries still carry its content. */
function flattenParts(result) {
  const parts = (result?.parts ?? []).map((p) => p.text).filter(Boolean)
  return parts.length > 0 ? parts.join('\n') : null
}

/* ---------------------------------------------------------------- caching */

import fsNode from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

/** Where briefs are kept. User level, beside the archive and wiki. */
export function briefCacheDir(config) {
  const dir = dataDir(config)
  return path.join(dir, 'briefs')
}

/**
 * A fingerprint of everything the brief was built from.
 *
 * Keyed on the set of contributing sessions and, for each, the state that its
 * overview came from. Getting this wrong is worse than having no cache: a brief
 * that silently describes a project as it was an hour ago looks current and is
 * not - the exact failure this system exists to prevent.
 *
 * Archive mtime is included when there is an archive, and the session's
 * updatedAt when there is not, because that is what the compression was made
 * from in each case.
 */
export function briefFingerprint(entries, { model = null } = {}) {
  const hash = createHash('sha256')
  hash.update(String(model ?? ''))
  // Only the inputs: which sessions, and the state each overview was made from.
  //
  // The summary text itself is deliberately not part of this. It is a model
  // output, so the same input produces a different length and wording every run;
  // including it made every fingerprint unique and the cache never hit once.
  for (const entry of [...entries].sort((a, b) => String(a.key).localeCompare(String(b.key)))) {
    hash.update(`|${entry.key}|${entry.stamp ?? ''}`)
  }
  return hash.digest('hex').slice(0, 24)
}

export function readCachedBrief(config, fingerprint) {
  const file = path.join(briefCacheDir(config), `${fingerprint}.json`)
  try {
    const cached = JSON.parse(fsNode.readFileSync(file, 'utf8'))
    if (cached?.fingerprint !== fingerprint || !cached?.brief) return null
    return cached
  } catch {
    return null
  }
}

export function writeCachedBrief(config, fingerprint, payload) {
  const dir = briefCacheDir(config)
  fsNode.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${fingerprint}.json`)
  // Temp file then rename: a crash mid-write would leave a brief that parses as
  // truncated and would be shown as if it were complete.
  const tmp = `${file}.${process.pid}.tmp`
  fsNode.writeFileSync(tmp, JSON.stringify({ fingerprint, createdAt: new Date().toISOString(), ...payload }), 'utf8')
  fsNode.renameSync(tmp, file)
  return file
}
