// Keyword search over the archive.
//
// Deliberately not a vector index. Three reasons, in order of weight:
// - No new dependency and no provider cost, so it works offline and cannot fail
//   in the one situation that matters most: the source agent's quota is dead and
//   nothing can call an embedding API.
// - The archive is small enough (a session is ~30-400 KB of JSONL) that a linear
//   scan is fast, and there is no index to keep in sync or corrupt.
// - It is honest about what it cannot do. Synonyms are missed: a search for
//   "Electron" will not find a turn that says "桌面壳". Vector search could fix
//   that later behind the same interface, without changing callers.
//
// Results are fragments, not whole turns. A caller asking a question wants the
// sentence that answers it, not the 40 KB tool output around it.

import fs from 'node:fs'
import path from 'node:path'
import { archiveRoot, blobDir, archiveFiles } from './archive.js'

const DEFAULT_LIMIT = 8
const MAX_LIMIT = 50
/** Characters of context kept around a match. */
const SNIPPET_RADIUS = 160

/**
 * Search archived transcripts.
 *
 * @param {object} config
 * @param {object} options
 * @param {string} options.query      Space-separated terms; all must appear in a turn.
 * @param {string} [options.harness]  Restrict to one harness.
 * @param {string} [options.project]  Restrict to sessions whose cwd matches.
 * @param {number} [options.limit]
 * @returns {{query: string, terms: string[], scanned: number, matches: object[], truncated: boolean}}
 */
export function searchArchive(config, { query, harness, project, limit = DEFAULT_LIMIT } = {}) {
  const terms = tokenize(query)
  if (terms.length === 0) {
    return { query: String(query ?? ''), terms, scanned: 0, matches: [], truncated: false, error: 'empty query' }
  }

  const cap = clampLimit(limit)
  const root = archiveRoot(config)
  const matches = []
  let scanned = 0
  let truncated = false

  if (!fs.existsSync(root)) {
    return { query: String(query), terms, scanned: 0, matches: [], truncated: false }
  }

  for (const file of transcriptFiles(root, harness)) {
    if (matches.length >= cap) {
      truncated = true
      break
    }
    let lines
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n')
    } catch {
      continue
    }

    // The header carries session-level facts. A project filter has to read it:
    // cwd belongs to the session, not to any turn, so matching turn text would
    // quietly return the wrong sessions instead of reporting that it cannot.
    const header = readHeader(lines)
    if (project && !sessionMatchesProject(header, file, project)) continue

    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue
      let turn
      try {
        turn = JSON.parse(line)
      } catch {
        continue
      }
      if (turn.type === 'header') continue
      scanned += 1

      const hit = matchTurn(turn, terms)
      if (!hit) continue

      matches.push({
        harness: harnessFromPath(root, file),
        session: sessionIdFromPath(file),
        turn: turn.index ?? index,
        role: turn.role,
        at: turn.at ?? null,
        score: hit.score,
        snippet: hit.snippet,
        attachments: attachmentNames(turn),
      })
      if (matches.length >= cap) {
        truncated = true
        break
      }
    }
  }

  // Rank after collecting, so a strong hit in a late file is not lost to an
  // arbitrary file ordering. Ties keep scan order, which is roughly chronological.
  matches.sort((a, b) => b.score - a.score)

  return { query: String(query), terms, scanned, matches, truncated }
}

function tokenize(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
}

/**
 * Every term must appear somewhere in the turn.
 *
 * AND rather than OR: an agent asking "为什么选 Electron" wants turns that
 * mention both, and a loose OR would bury the answer under every turn that
 * happens to contain "为什么".
 */
function matchTurn(turn, terms) {
  const text = turnText(turn)
  if (!text) return null
  const haystack = text.toLowerCase()
  for (const term of terms) {
    if (!haystack.includes(term)) return null
  }

  // Weight by how often the terms occur, and reward matches in prose over matches
  // in tool output: a decision written in a sentence outranks a filename that
  // happens to contain the term.
  let score = 0
  let bestIndex = -1
  let bestWeight = -1
  for (const term of terms) {
    const occurrences = countOccurrences(haystack, term)
    score += Math.min(occurrences, 5)
    const at = haystack.indexOf(term)
    const weight = occurrences
    if (weight > bestWeight) {
      bestWeight = weight
      bestIndex = at
    }
  }
  if (turn.role === 'user') score += 1
  if (turn.role === 'assistant') score += 0.5
  if (attachmentNames(turn).length) score += 1

  return { score, snippet: snippetAround(text, bestIndex, terms) }
}

function countOccurrences(haystack, term) {
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(term, from)
    if (at === -1) return count
    count += 1
    from = at + term.length
  }
}

/** Text of a turn, including attachment names but never payload bytes. */
function turnText(turn) {
  const chunks = []
  for (const part of turn.parts || []) {
    if (part.text) chunks.push(part.text)
    if (part.input !== undefined) chunks.push(typeof part.input === 'string' ? part.input : JSON.stringify(part.input))
    if (part.name) chunks.push(part.name)
    if (part.path) chunks.push(part.path)
  }
  if (turn.error) chunks.push(String(turn.error))
  return chunks.join('\n')
}

function attachmentNames(turn) {
  return (turn.parts || [])
    .filter((p) => p.kind === 'attachment' && p.name)
    .map((p) => p.name)
}

/** A window around the densest match, collapsed to single spaces. */
function snippetAround(text, index, terms) {
  if (index < 0) index = 0
  const start = Math.max(0, index - SNIPPET_RADIUS)
  const end = Math.min(text.length, index + SNIPPET_RADIUS * 2)
  let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim()
  if (start > 0) snippet = `…${snippet}`
  if (end < text.length) snippet = `${snippet}…`
  return snippet
}

/** First line of an archive file, when it is a session header. */
function readHeader(lines) {
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      return parsed?.type === 'header' ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * Does this session belong to the named project?
 *
 * Matches against the session's own cwd and title. Deliberately does *not* fall
 * back to scanning turn text: a session that merely mentions another project's
 * path is not that project, and a loose match would return confidently wrong
 * results. An archive written before headers existed has no cwd to match, so it
 * is excluded rather than guessed at.
 */
function sessionMatchesProject(header, file, project) {
  const needle = String(project).toLowerCase()
  if (!needle) return true
  if (!header) return false
  const cwd = String(header.cwd ?? '').toLowerCase()
  const title = String(header.title ?? '').toLowerCase()
  const slug = cwd.split(/[\\/]/).filter(Boolean).pop() ?? ''
  return cwd.includes(needle) || title.includes(needle) || slug.includes(needle)
}

function* transcriptFiles(root, harness) {
  const blobRoot = blobDir({ archive: { dir: root } })
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (path.join(root, entry.name) === blobRoot) continue
    if (harness && entry.name !== harness) continue
    let files
    try {
      files = fs.readdirSync(path.join(root, entry.name))
    } catch {
      continue
    }
    for (const file of files.filter((f) => f.endsWith('.jsonl')).sort()) {
      yield path.join(root, entry.name, file)
    }
    // And one level deeper, for sessions stored as a directory of version files.
    //
    // The archive is `<harness>/<sessionId>/v0001-<hash>.jsonl` now, so a scan that
    // stopped at `<harness>/` would find the directory, fail the `.jsonl` filter, and
    // silently search nothing at all - which is worse than an error, because the
    // answer looks like "no matches".
    for (const sub of files) {
      if (!sub || sub.endsWith('.jsonl')) continue
      let inner
      try {
        inner = fs.readdirSync(path.join(root, entry.name, sub))
      } catch {
        continue
      }
      for (const file of inner.filter((f) => f.endsWith('.jsonl')).sort()) {
        yield path.join(root, entry.name, sub, file)
      }
    }
  }
}

function harnessFromPath(root, file) {
  return path.relative(root, file).split(path.sep)[0]
}

/**
 * The session id, from either archive layout.
 *
 * `<harness>/<id>.jsonl` -> `<id>`
 * `<harness>/<id>/v0001-<hash>.jsonl` -> `<id>`
 *
 * Taking the basename would work for the first and return the version file's name
 * for the second, which is what a search result then reported as the session - so a
 * caller following the hit would ask about `v0001-29ee6728267c` instead.
 */
function sessionIdFromPath(file) {
  const name = path.basename(file)
  if (name.startsWith('v') && /^v\d{4}/.test(name)) {
    // A version file: its directory is the session.
    return path.basename(path.dirname(file))
  }
  return name.replace(/\.jsonl$/, '')
}

function clampLimit(limit) {
  const n = Number(limit)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT
  return Math.min(Math.floor(n), MAX_LIMIT)
}

/* ---------------------------------------------------------- turn reading */

/**
 * Read turns from an archived session, optionally a window around a position.
 *
 * `around` takes a turn index. `before` / `after` size the window, so an agent
 * that found a hit via search can read the surrounding conversation without
 * pulling the whole transcript.
 */
export function readArchivedTurns(config, { harness, session, around, before = 2, after = 2, limit } = {}) {
  // The archive is a directory of version files, so the read has to go through
  // `archiveFiles` - which also applies the rule that a `-replace` file supersedes
  // what came before it. Opening `<id>.jsonl` here would find nothing for any session
  // archived since the layout changed, and answer null as though it did not exist.
  const files = archiveFiles(config, { harness, id: session })
  if (files.length === 0) return null

  const lines = []
  for (const file of files) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (line.trim()) lines.push(line)
    }
  }

  // Drop the header before indexing, so turn numbers match what relay_search
  // reported. Including it would shift every position by one.
  let header = null
  const turnLines = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line)
      if (parsed?.type === 'header') {
        header = parsed
        continue
      }
    } catch {
      /* keep unparsable lines so they can be reported */
    }
    turnLines.push(line)
  }

  const total = turnLines.length
  let start = 0
  let end = total

  if (Number.isInteger(around)) {
    start = Math.max(0, around - Math.max(0, before))
    end = Math.min(total, around + Math.max(0, after) + 1)
  } else if (Number.isInteger(limit)) {
    end = Math.min(total, Math.max(0, limit))
  }

  const turns = []
  for (const line of turnLines.slice(start, end)) {
    try {
      turns.push(JSON.parse(line))
    } catch {
      turns.push({ unparsable: line.slice(0, 200) })
    }
  }

  // `file` is kept for callers that name a location, but a multi-file archive has no
  // single one - so it is the first version file, and `files` is the whole set.
  return { file: files[0], files, header, total, start, end, turns }
}

function safeSegment(value) {
  return String(value ?? 'unknown').replace(/[^\w.-]/g, '_').slice(0, 120) || 'unknown'
}
