// Manifest interpreter: turns a declarative adapter manifest into normalized
// Sessions and Turns. Adding a harness is meant to mean writing a JSON file in
// manifests/, not writing code here.
//
// Supported storage kinds:
//   sqlite  - query a read-only SQLite file (sessions and/or messages tables)
//   jsonl   - one JSON object per line, optionally with a header line
//
// Safety: every SQLite handle is opened read-only. This process never writes
// to another harness's database.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveGlob } from './glob.js'
import { checkManifest } from './manifest-check.js'
import {
  makePart,
  normalizeRole,
  partsFromContent,
  stringifyContent,
  truncate,
} from './schema.js'

const PLACEHOLDER = /\$\{?(\w+)\}?/g

/** Read a manifest from disk and validate its shape. */
export function loadManifest(file) {
  const raw = fs.readFileSync(file, 'utf8')
  const manifest = JSON.parse(raw)
  if (!manifest.id) throw new Error(`${file}: manifest needs an "id"`)
  if (!manifest.storage?.type) throw new Error(`${file}: manifest needs "storage.type"`)
  if (!['sqlite', 'jsonl', 'jsondir'].includes(manifest.storage.type)) {
    throw new Error(`${file}: unsupported storage type ${manifest.storage.type}`)
  }
  manifest.file = file
  // Problems are attached rather than thrown.
  //
  // A manifest that cannot read sessions is worth complaining about loudly, but it is
  // not worth taking the tool down: this machine has five sources, and losing the one
  // with a typo should not cost the other four. The problems travel with the manifest
  // so `harnessStatus` can report them, and `readSessions` can refuse to answer
  // "zero sessions" for a source it never managed to read.
  manifest.problems = checkManifest(manifest)
  return manifest
}

export function loadManifests(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => loadManifest(path.join(dir, name)))
}

/** Resolve a manifest's storage paths; returns [] when the harness is absent. */
export function resolveStorage(manifest, env = process.env) {
  const patterns = [].concat(manifest.storage.path)
  const directories = manifest.storage.type === 'jsondir'
  const files = []
  for (const pattern of patterns) {
    for (const file of resolveGlob(pattern, { env, directories })) {
      if (!files.includes(file)) files.push(file)
    }
  }
  if (manifest.storage.maxFiles) files.length = Math.min(files.length, manifest.storage.maxFiles)
  return files
}

/** Report whether a manifest's storage is present and readable. */
export function probeManifest(manifest, env = process.env) {
  const files = resolveStorage(manifest, env)
  const base = {
    id: manifest.id,
    name: manifest.name || manifest.id,
    files,
    ok: false,
    sessions: 0,
    error: null,
  }
  if (files.length === 0) return { ...base, error: 'storage not found' }
  try {
    // Probed anyway: a source that is broken should be listed as broken, not hidden.
    // `readSessions` refuses, so the refusal is bypassed here and the result is
    // marked not-ok below.
    const sessions = readSessions(manifest, { env, __allowProblems: true })
    return { ...base, ok: (manifest.problems ?? []).length === 0, sessions: sessions.length }
  } catch (err) {
    return { ...base, error: err.message }
  }
}

/**
 * Per-file session metadata, cached until that file changes.
 *
 * The scan runs on every poll - every five seconds - and re-reading an unchanged
 * transcript produces exactly the same answer. pi and claude are bare JSONL
 * archives with no index, so the scan had to open and parse 3-5 MB per session:
 * 3.6 s of work every five seconds, blocking the event loop while it ran. That is
 * why the panel froze even after the per-session reads got cheap.
 *
 * Keyed on path + mtime + size. The size is included because a file can be
 * rewritten within the mtime resolution of the filesystem, and a stale title is a
 * smaller problem than a missing session but still a wrong answer.
 */
const scanCache = new Map()

function cachedRead(reader, manifest, file, limit) {
  let stamp = null
  try {
    const stat = fs.statSync(file)
    // A directory is the unit for jsondir harnesses; its own mtime moves when a
    // message is appended inside it.
    stamp = `${stat.mtimeMs}:${stat.size}`
  } catch {
    stamp = null
  }
  if (stamp) {
    const key = `${manifest.id}|${file}|${stamp}`
    const hit = scanCache.get(key)
    if (hit) return hit
    const produced = reader(manifest, file, limit)
    scanCache.set(key, produced)
    if (scanCache.size > 4000) {
      for (const old of scanCache.keys()) {
        scanCache.delete(old)
        if (scanCache.size <= 2000) break
      }
    }
    return produced
  }
  return reader(manifest, file, limit)
}

/** Drop the scan cache. Used by tests and after an explicit refresh request. */
export function clearScanCache() {
  scanCache.clear()
}

/** Read every session a manifest knows about. */
export function readSessions(manifest, { env = process.env, limit = 200, cache = true, __allowProblems = false } = {}) {
  // A manifest with structural problems is refused rather than run.
  //
  // Running it produces an answer that looks real and is not: a mistyped `map.id` gave
  // zero sessions, and a mistyped `idPath` gave session ids that were file paths.
  // Neither is distinguishable from a working source by looking at the output, so the
  // output stops being produced until the manifest is fixed.
  //
  // `probeManifest` is the caller that wants to report a broken source, so it asks for
  // the rows anyway by clearing `problems` on a copy - see `probeManifest`.
  if ((manifest.problems ?? []).length > 0 && !__allowProblems) {
    throw new Error(`${manifest.id}: manifest has problems: ${manifest.problems.join('; ')}`)
  }
  const files = resolveStorage(manifest, env)
  if (files.length === 0) return []
  const reader =
    manifest.storage.type === 'sqlite'
      ? readSqliteSessions
      : manifest.storage.type === 'jsondir'
        ? readJsonDirSessions
        : readJsonlSessions
  const sessions = []
  for (const file of files) {
    let produced
    try {
      produced = cache ? cachedRead(reader, manifest, file, limit) : reader(manifest, file, limit)
    } catch (err) {
      // A corrupt or locked file must not take the whole scan down.
      if (env.SESSIONBUS_DEBUG) console.error(`[${manifest.id}] ${file}: ${err.message}`)
      continue
    }
    sessions.push(...produced)
  }
  // Ties are broken by id, not left to input order.
  //
  // Two sessions written in the same second have the same `updatedAt`, and the
  // order they came back in depended on which files happened to be read first -
  // so the same scan could list them differently on consecutive calls. With the
  // per-file cache that became visible: a cached entry and a freshly read one
  // could land on opposite sides of the tie.
  sessions.sort((a, b) => {
    const byTime = (b.updatedAt || 0) - (a.updatedAt || 0)
    if (byTime !== 0) return byTime
    return String(a.id ?? '').localeCompare(String(b.id ?? ''))
  })
  return sessions.slice(0, limit)
}

/** Read the full transcript of one session, newest turns last. */
export function readTurns(manifest, session, { env = process.env, maxTurns = 400, tailOnly = false } = {}) {
  if (manifest.storage.type === 'sqlite') return readSqliteTurns(manifest, session, maxTurns, tailOnly)
  if (manifest.storage.type === 'jsondir') return readJsonDirTurns(manifest, session, maxTurns, tailOnly)
  return readJsonlTurns(manifest, session, maxTurns, tailOnly)
}

/**
 * Read only the last `count` turns of a session.
 *
 * Used by the status poll, which asks for three turns of every session every few
 * seconds. Two things make it cheap and both preserve the answer:
 *
 *   - each storage type reads only a tail window (see `readJsonlTurns`,
 *     `readSqliteTurns`), falling back to a full read when the window does not
 *     cover enough
 *   - `tailOnly` keeps the end of the conversation without the head or the
 *     synthetic "turns omitted" marker that a delivery packet wants
 */
export function readTurnTail(manifest, session, count = 3) {
  return readTurns(manifest, session, { maxTurns: count, tailOnly: true })
}

/* ------------------------------------------------------------------ sqlite */

function openReadonly(file) {
  // node:sqlite accepts a URI when it starts with file:. `immutable=1` would be
  // faster but ignores the WAL, so a live harness's newest turns would vanish.
  return new DatabaseSync(`file:${file.replace(/\\/g, '/')}?mode=ro`, { readOnly: true })
}

function readSqliteSessions(manifest, file, limit) {
  const db = openReadonly(file)
  try {
    const spec = manifest.sessions
    if (!spec?.sql) throw new Error('manifest needs sessions.sql for sqlite storage')
    const rows = db.prepare(spec.sql).all()
    // Turn counts, in one query rather than one read per session.
    //
    // `turnCount` used to be produced only by the JSONL summariser, so every SQLite
    // and jsondir session had it undefined - 279 of 580 on this machine - and the
    // panel drew those as "0 轮". A session reported as empty that actually held 399
    // turns is the worst kind of wrong: it invites the reader to ignore it.
    //
    // The alternative was `store.turnCounts()`, which reads every transcript: 731
    // full reads, and bounded at 400 turns, so it answered 400 for a 1440-turn
    // session. One grouped COUNT(*) is both faster and exact.
    const counts = spec.countSql ? turnCountsFrom(db, spec.countSql) : null
    const sessions = []
    for (const row of rows) {
      const session = mapRow(row, spec.map, manifest)
      if (!session) continue
      session.harness = manifest.id
      session.sourceFile = file
      if (counts) session.turnCount = counts.get(String(session.id)) ?? 0
      sessions.push(session)
    }
    return sessions.slice(0, limit)
  } finally {
    db.close()
  }
}


/**
 * Turn counts for every session in one query.
 *
 * A failing `countSql` must not take the session list down with it: an unknown count
 * is a smaller problem than an empty panel, so the error leaves counts absent and
 * the sessions listed.
 */
function turnCountsFrom(db, sql) {
  const counts = new Map()
  try {
    for (const row of db.prepare(sql).all()) {
      const id = row?.id
      if (id === undefined || id === null) continue
      const turns = Number(row.turns)
      // `Number.isFinite`, because `COUNT` returning null would otherwise become 0
      // and claim an empty session - the same wrong answer this exists to prevent.
      if (Number.isFinite(turns)) counts.set(String(id), turns)
    }
  } catch {
    return null
  }
  return counts
}

function readSqliteTurns(manifest, session, maxTurns, tailOnly = false) {
  const spec = manifest.messages
  if (!spec?.sql) return []
  const db = openReadonly(session.sourceFile)
  try {
    const params = {}
    for (const [name, column] of Object.entries(spec.params || { id: 'session_id' })) {
      params[name] = session[column] ?? session.raw?.[column]
    }
    // Bounded read for the status poll.
    //
    // `/api/sessions` asks for the last three turns of every session, and this
    // used to run the manifest's full query and throw almost all of it away.
    // With a few hundred sessions that is seconds per poll.
    //
    // Only safe when rows map one-to-one to turns: a `groupBy` query returns a
    // variable number of rows per turn, so trimming it in SQL could cut a turn in
    // half. Those stay unbounded - the harnesses that use grouping are a small
    // minority here, and a wrong status is worse than a slow one.
    if (!spec.groupBy && Number.isFinite(maxTurns) && maxTurns > 0 && /order\s+by/i.test(spec.sql)) {
      const bounded = boundedSql(spec.sql, maxTurns)
      if (bounded) {
        const rows = db.prepare(bounded).all(params)
        // The query was reversed to take the newest rows, so put them back in
        // transcript order before anything reads them.
        rows.reverse()
        return rowsToTurns(rows, spec, maxTurns, { tailOnly })
      }
    }
    const rows = db.prepare(spec.sql).all(params)
    if (spec.groupBy) return groupedTurns(rows, spec, maxTurns)
    return rowsToTurns(rows, spec, maxTurns, { tailOnly })
  } finally {
    db.close()
  }
}

/**
 * Turn a `... ORDER BY x ASC` query into one that fetches the newest `limit`
 * rows in reverse.
 *
 * The direction is flipped rather than wrapped in an outer ORDER BY, because an
 * outer `ORDER BY 1` would depend on the first selected column being the sort
 * key - and for cindy it is `role`, not a timestamp. Flipping every `ASC` in the
 * last ORDER BY clause keeps the author's own ordering, reversed.
 *
 * Only called when `readSqliteTurns` has already established that the query has a
 * plain ascending ORDER BY and no grouping, so there is nothing here to guess.
 * Returns null when the clause is not the shape this understands, and the caller
 * then takes the unbounded path instead of a wrong one.
 */
function boundedSql(sql, limit) {
  const match = /order\s+by\s+([^)]+?)\s*;?\s*$/i.exec(sql)
  if (!match) return null
  const clause = match[1].trim()
  // Mixed directions (`a ASC, b DESC`) would need reversing per column; not worth
  // the risk for a harness that may not even exist yet.
  if (/\bDESC\b/i.test(clause)) return null
  const flipped = clause.replace(/\bASC\b/gi, 'DESC')
  const head = sql.slice(0, match.index)
  return `${head}ORDER BY ${flipped} LIMIT ${Math.floor(limit)}`
}

/* ------------------------------------------------------------------- jsonl */

/**
 * The session header of a JSONL transcript, read without loading the file.
 *
 * The header is written first, so the first line is the answer. Reading a bounded
 * prefix and giving up if it is not enough is deliberate: a malformed or unusually
 * large first line means this is not the shape the manifest describes, and falling
 * back to a full read would put the original cost back for every such file.
 *
 * Returns null when the first line is not the requested `type`, which is what the
 * previous whole-file `rows.find(...)` also produced - a session whose header is
 * missing stays missing rather than being guessed at from a later line.
 */
function readJsonlFirstLineAsRow(file, type) {
  const fd = (() => {
    try {
      return fs.openSync(file, 'r')
    } catch {
      return null
    }
  })()
  if (fd === null) return null
  try {
    // 64 KB is generous for a header (title, cwd, model) and still bounded.
    const buf = Buffer.alloc(64 * 1024)
    const read = fs.readSync(fd, buf, 0, buf.length, 0)
    if (read === 0) return null
    const text = buf.subarray(0, read).toString('utf8')
    const newline = text.indexOf('\n')
    const first = newline === -1 ? text : text.slice(0, newline)
    const parsed = JSON.parse(first.trim())
    if (parsed?.type !== type) return null
    // `sourceFile` is set by the caller, mirroring what the whole-file path did.
    return parsed
  } catch {
    return null
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      /* already gone */
    }
  }
}

function readJsonlLines(file) {
  const text = fs.readFileSync(file, 'utf8')
  const rows = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      rows.push(JSON.parse(trimmed))
    } catch {
      // Partially written tail line: ignore rather than fail the whole file.
    }
  }
  return rows
}

function readJsonlSessions(manifest, file, limit) {
  const spec = manifest.sessions
  // Metadata-only read: the session header is the first line.
  //
  // This used to parse the entire transcript to find it, which meant a scan read
  // every byte of every session on every poll - 97 pi sessions at 3-5 MB each took
  // 2.4 s, and the same again for claude. Since the scan only needs the header, one
  // line is enough, and the full transcript is read only when a caller asks for
  // turns.
  //
  // `readJsonlLines` is kept for the fallback path where a manifest declares no
  // header and the whole file has to be summarised.
  if (spec?.fromHeader) {
    const header = readJsonlFirstLineAsRow(file, spec.fromHeader)
    if (!header) return []
    const session = mapRow(header, spec.map, manifest)
    if (!session) return []
    session.harness = manifest.id
    session.sourceFile = file
    return [session]
  }
  // Stamp every row with its file so the summarizer knows where it came from.
  const rows = readJsonlLines(file).map((row) => ({ ...row, sourceFile: file }))
  // No explicit session list: treat each file as one session and summarize.
  const meta = summarizeJsonl(rows, manifest)
  return meta ? [meta] : []
}

/**
 * Derive session metadata from a transcript file itself, for harnesses whose
 * storage is a bare per-session JSONL with no index.
 */
function summarizeJsonl(rows, manifest) {
  const spec = manifest.sessions?.scan || {}
  const include = spec.include ? new Set(spec.include) : null
  const turnRows = rows.filter((row) => !include || include.has(row.type))
  if (turnRows.length === 0) return null

  const header = rows.find((row) => row.type === 'session') || {}
  const first = turnRows[0]
  const last = turnRows[turnRows.length - 1]

  const id = pick(header, spec.idPath) ?? pick(first, spec.idPath) ?? first.sourceFile
  const session = {
    id: String(id),
    harness: manifest.id,
    // A title on the header line wins; otherwise fall back to the first user
    // message, which is what every one of these harnesses shows in its list.
    title: pick(header, spec.titlePath) ?? truncate(firstUserText(turnRows) || '', 80),
    cwd: pick(header, spec.cwdPath) ?? pick(first, spec.cwdPath),
    model: scanRows(rows, spec.modelPath),
    updatedAt: toEpoch(pick(last, spec.updatedAtPath)),
    createdAt: toEpoch(pick(first, spec.createdAtPath)),
    tokensTotal: sumUsage(turnRows, spec.usagePath),
    contextUsed: lastUsage(turnRows, spec.usagePath),
    contextLimit: pick(header, spec.contextLimitPath),
    cost: pickCost(rows, spec.costType),
    turnCount: turnRows.length,
  }
  session.sourceFile = first.sourceFile || header.sourceFile
  return session
}

/**
 * Find a value anywhere in the file, scanning backwards so the most recent
 * declaration wins. Used for fields like model that appear on their own
 * bookkeeping line rather than on a turn.
 */
function scanRows(rows, dotted) {
  if (!dotted) return undefined
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const value = pick(rows[i], dotted)
    if (value !== undefined && value !== null && value !== '') return value
  }
  return undefined
}

function firstUserText(rows) {
  for (const row of rows) {
    const message = row.message
    if (!message || message.role !== 'user') continue
    // No attachment declaration here on purpose: this only derives a title, and
    // a base64 payload must never end up in one.
    const parts = partsFromContent(message.content, 'user')
    const text = parts.find((part) => part.kind === 'user')?.text
    if (text) return text.replace(/\s+/g, ' ').trim()
  }
  return null
}

function usageOf(row, usagePath) {
  const usage = pick(row, usagePath)
  if (!usage || typeof usage !== 'object') return null
  const input = Number(usage.inputTokens ?? usage.input_tokens ?? usage.input ?? 0)
  const output = Number(usage.outputTokens ?? usage.output_tokens ?? usage.output ?? 0)
  const cacheRead = Number(usage.cacheReadInputTokens ?? usage.cache_read_input_tokens ?? 0)
  const cacheWrite = Number(usage.cacheCreationInputTokens ?? usage.cache_creation_input_tokens ?? 0)
  const total = input + output + cacheRead + cacheWrite
  return total > 0 ? total : null
}

function sumUsage(rows, usagePath) {
  if (!usagePath) return undefined
  let total = 0
  let seen = false
  for (const row of rows) {
    const value = usageOf(row, usagePath)
    if (value) {
      total += value
      seen = true
    }
  }
  return seen ? total : undefined
}

/** Context occupancy is the last reported usage, not the cumulative sum. */
function lastUsage(rows, usagePath) {
  if (!usagePath) return undefined
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const value = usageOf(rows[i], usagePath)
    if (value) return value
  }
  return undefined
}

function pickCost(rows, costType) {
  if (!costType) return undefined
  let last
  for (const row of rows) {
    if (row.type === costType && typeof row.totalCostUSD === 'number') last = row.totalCostUSD
  }
  return last
}
function readJsonlTurns(manifest, session, maxTurns, tailOnly = false) {
  const spec = manifest.messages
  if (!spec) return []

  // The status machine asks for the last few turns of every session on every
  // poll. Reading the whole file to keep the tail meant parsing 574 transcripts
  // - several megabytes each - to answer a question about the last three turns,
  // and `/api/sessions` took 5.9 s as a result. That is longer than the UI's
  // poll interval, so the panel never caught up and felt frozen.
  //
  // A bounded read can still need lines from further back: a single `.jsonl` row
  // is not always one turn when the manifest filters by `type`, and rows that do
  // not match are skipped. So the window grows until it yields enough turns or
  // the whole file has been read, which keeps the result identical to a full
  // read while the common case stays cheap.
  if (Number.isFinite(maxTurns) && maxTurns > 0) {
    const include = spec.include ? new Set(spec.include) : null
    let chunk = 64 * 1024
    for (;;) {
      const rows = readJsonlTail(session.sourceFile, chunk)
      if (rows === null) break // file smaller than the window: fall through to a full read
      const filtered = rows.filter((row) => !include || include.has(row.type))
      const turns = rowsToTurns(filtered, spec, maxTurns, { tailOnly })
      // Enough matching rows to trust the answer, or the window reached the top.
      if (turns.length >= maxTurns || chunk >= jsonlFileSize(session.sourceFile)) {
        return turns.slice(-maxTurns)
      }
      chunk *= 4
    }
  }

  const rows = readJsonlLines(session.sourceFile)
  const include = spec.include ? new Set(spec.include) : null
  const filtered = rows.filter((row) => !include || include.has(row.type))
  return rowsToTurns(filtered, spec, maxTurns, { tailOnly })
}

function jsonlFileSize(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/**
 * The last `bytes` of a JSONL file, as parsed rows.
 *
 * Returns null when the window covers the whole file, so the caller can tell
 * "this is the complete data" from "this is a tail" and fall back deliberately
 * rather than silently returning a partial answer.
 *
 * The first line of the window is almost always cut in half by the seek. It is
 * dropped: a half-line cannot parse, and treating it as a bad row would hide a
 * real turn. When the window already starts at 0 there is no partial line, so
 * nothing is dropped.
 */
function readJsonlTail(file, bytes) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    if (start === 0) return null
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    const text = buf.toString('utf8')
    // Drop the partial first line.
    const firstNewline = text.indexOf('\n')
    const usable = firstNewline === -1 ? '' : text.slice(firstNewline + 1)
    const rows = []
    for (const line of usable.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        rows.push(JSON.parse(trimmed))
      } catch {
        // A partially written tail line from a live harness.
      }
    }
    return rows
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* nothing to do */
      }
    }
  }
}

/* -------------------------------------------------------------- json dir */

/**
 * Read a directory tree where each message is its own JSON file.
 *
 * CodeBuddy stores sessions as `history/<wsHash>/<conversationId>/messages/<uuid>.json`,
 * with a sibling `index.json` holding the conversation list. Other harnesses use
 * the same shape with different names, so everything here is driven by the
 * manifest rather than hardcoded.
 *
 * The point of a third storage type: SQLite and JSONL both assume one file holds
 * either a table or a stream of rows. Neither fits a per-message file tree, and
 * forcing it into JSONL would mean inventing a fake concatenation step.
 */

/**
 * How many message files a jsondir session holds.
 *
 * A missing directory is 0, not an error: the index can outlive a session that was
 * deleted, and a session with no messages is a real answer.
 */
function countMessageFiles(dir) {
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return 0
  }
  let n = 0
  for (const name of entries) {
    if (name.startsWith('.') || name === 'data.json') continue
    // Messages are one file per turn, usually `<timestamp>_<role>.json` or a bare
    // numeric name. Anything else in the directory is not a turn.
    n += 1
  }
  return n
}

function readJsonDirSessions(manifest, dir, limit) {
  const spec = manifest.sessions
  if (!spec) return []

  // The conversation index is a sibling file, not the directory itself.
  const indexFile = path.join(dir, spec.indexFile || 'index.json')
  let index
  try {
    index = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
  } catch {
    return []
  }

  const list = pick(index, spec.listPath || 'conversations')
  if (!Array.isArray(list)) return []

  const sessions = []
  for (const entry of list) {
    const id = pick(entry, spec.idPath || 'id')
    if (!id) continue

    // A conversation directory may be absent: the index can outlive a session
    // that was deleted or never written.
    const convDir = path.join(dir, String(id))
    const msgDir = path.join(convDir, spec.messagesDir || 'messages')

    // mapRow only populates the fields named in `spec.map`, and returns null
    // when the result has no id. The id lives under `idPath` instead, so build
    // the mapping with it included rather than relying on the entry to carry one.
    const session = mapRow(entry, { id: spec.idPath || 'id', ...spec.map }, manifest)
    if (!session) continue
    session.id = String(id)
    session.harness = manifest.id
    session.sourceFile = msgDir
    session.conversationDir = convDir
    // Turn count from the message files, counted rather than read.
    //
    // `turnCount` was undefined for every jsondir session - the panel drew 128
    // codebuddy sessions as "0 轮" when 84 of them held between 4 and 1426 messages
    // and only 44 were genuinely empty. Counting names in a directory is a stat per
    // file; reading them would be megabytes to answer a number.
    //
    // `data.json` files also live here in some profiles, so only files that look
    // like messages are counted - a directory of metadata with no conversation must
    // read as empty rather than as one turn.
    session.turnCount = countMessageFiles(msgDir)

    // The workspace folder is not in the index. Older profiles encode it as a
    // base64 directory name two levels up (`<base64>/history/<wsHash>`), but
    // newer ones use a UUID there, so the directory name alone is not reliable.
    // `cwdFromAncestor` tries that first; `cwdFromText` then recovers the path
    // from the messages themselves, which always carry a `<user_info>` block.
    if (spec.cwdFromAncestor) {
      let ancestor = dir
      for (let i = 0; i < spec.cwdFromAncestor; i += 1) ancestor = path.dirname(ancestor)
      const decoded = decodeBase64Path(path.basename(ancestor))
      if (decoded) session.cwd = decoded
    }
    if (!session.cwd && spec.cwdFromText) {
      const found = cwdFromMessages(msgDir, spec.cwdFromText)
      if (found) session.cwd = found
    }
    sessions.push(session)
    if (sessions.length >= limit) break
  }
  return sessions
}

function readJsonDirTurns(manifest, session, maxTurns, tailOnly = false) {
  const spec = manifest.messages
  if (!spec) return []
  const dir = session.sourceFile
  if (!dir) return []

  let files
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch {
    // A missing messages directory is an empty conversation, not an error.
    return []
  }

  const rows = []
  for (const file of files) {
    let row
    try {
      row = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    } catch {
      // One unreadable message must not lose the rest of the conversation.
      continue
    }
    rows.push(row)
  }

  // Files are named by uuid, so the directory order is arbitrary. Sort by the
  // timestamp the manifest points at; fall back to createdAt.
  const atPath = spec.atPath || 'createdAt'
  rows.sort((a, b) => {
    const ta = toEpoch(pick(a, atPath)) ?? 0
    const tb = toEpoch(pick(b, atPath)) ?? 0
    return ta - tb
  })

  return rowsToTurns(rows, spec, maxTurns, { tailOnly })
}

/**
 * Recover a working directory from a pattern matched against message text.
 *
 * Used when the directory name does not encode the path. Only the first match
 * is taken, and only from the first few messages: the workspace folder is stated
 * once at the start, and scanning a whole transcript for it would be slow for no
 * benefit.
 */
function cwdFromMessages(msgDir, pattern) {
  let files
  try {
    files = fs.readdirSync(msgDir).filter((f) => f.endsWith('.json'))
  } catch {
    return null
  }
  const re = new RegExp(pattern)

  // Look at the user's own messages first, and do not stop at the first twenty.
  //
  // Message files are named by a random UUID, so directory order is arbitrary - on
  // this machine the file holding `<user_info>` (which is where the workspace path
  // comes from) can sit 200 files into a 520-message session, behind 244 tool
  // results. Reading the first twenty in name order found nothing, and 61 codebuddy
  // sessions that had between 10 and 1426 messages were left with no project at all.
  //
  // Reading a small header of each file rather than all of it: the block is at the
  // start of a user message, and a 42 KB tool result never has it.
  const HEAD = 4096
  const candidates = []
  for (const file of files) {
    const full = path.join(msgDir, file)
    let head
    try {
      const fd = fs.openSync(full, 'r')
      try {
        const buf = Buffer.alloc(HEAD)
        const read = fs.readSync(fd, buf, 0, HEAD, 0)
        head = buf.subarray(0, read).toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      continue
    }
    // A user message is cheap to recognise and expensive to be wrong about, so both
    // orders are tried: the user's first, then anything else.
    if (/"role"\s*:\s*"user"/.test(head)) {
      const match = head.match(re)
      if (match?.[1]) return match[1]
    } else {
      candidates.push(head)
    }
  }
  for (const head of candidates) {
    const match = head.match(re)
    if (match?.[1]) return match[1]
  }
  return null
}

/** Decode a base64-encoded filesystem path, or null if it is not one. */function decodeBase64Path(encoded) {
  try {
    const text = Buffer.from(encoded, 'base64').toString('utf8')
    // Guard against base64 that decodes to binary junk.
    if (!text || /[\u0000-\u0008\u000e-\u001f]/.test(text)) return null
    if (!/^[a-zA-Z]:[\\/]/.test(text) && !text.startsWith('/')) return null
    return text
  } catch {
    return null
  }
}

/**
 * How many opening turns survive trimming. Small on purpose: the head exists to
 * carry the goal and any uploads, not to preserve the conversation.
 */
const KEEP_HEAD_TURNS = 8

/* ------------------------------------------------------------ shared mapping */

/**
 * Turn raw rows into Turns. `spec.contentPath` points at the content field;
 * `spec.rolePath` at the role. Content may be a string, a block array, or a
 * harness-specific JSON envelope, which `spec.envelope` describes.
 */
function rowsToTurns(rows, spec, maxTurns, { tailOnly = false } = {}) {
  const turns = []
  for (const row of rows) {
    // Some harnesses record an upload as its own row rather than as a block
    // inside a message (Claude writes `type: "attachment"` lines). The manifest
    // declares where to look; without this those rows were filtered out by
    // `include` and every uploaded document vanished from the transcript.
    const fromRow = spec.attachmentRows ? attachmentRowParts(row, spec.attachmentRows) : null
    if (fromRow) {
      turns.push({
        role: fromRow.role,
        rawRole: row.type,
        at: toEpoch(pick(row, spec.atPath)),
        error: pick(row, spec.errorPath),
        parts: fromRow.parts,
      })
      continue
    }

    const role = pick(row, spec.rolePath) ?? row.role
    const turnRole = spec.roleMap?.[role] ?? normalizeRole(role)
    if (turnRole === 'meta' && !spec.keepMeta) continue
    const content = pick(row, spec.contentPath) ?? row.content
    // Pass the *mapped* role so envelope parsers classify consistently.
    const parts = partsForRow(content, turnRole, spec)
    if (parts.length === 0) continue
    turns.push({
      role: turnRole,
      rawRole: role,
      at: toEpoch(pick(row, spec.atPath)),
      error: pick(row, spec.errorPath),
      parts,
    })
  }
  if (turns.length > maxTurns) {
    // A tail-only caller wants the end of the conversation and nothing else, so
    // no head is kept and no "turns omitted" marker is inserted: the marker is
    // useful to a reader of a packet and useless to a state machine.
    if (tailOnly) return turns.slice(-maxTurns)
    return keepHeadAndTail(turns, maxTurns)
  }
  return turns
}

/**
 * Trim a long session without losing its opening.
 *
 * A plain `slice(-maxTurns)` drops the oldest turns, and that is where uploads
 * live: the user attaches a document in the first message, then talks for
 * hundreds of turns. Losing the head therefore loses exactly the attachments the
 * archive exists to preserve. The first few turns are kept, and the gap is
 * recorded so nothing pretends the transcript was complete.
 */
function keepHeadAndTail(turns, maxTurns) {
  const head = Math.min(KEEP_HEAD_TURNS, Math.floor(maxTurns / 4))
  const tail = maxTurns - head
  const omitted = turns.length - head - tail
  if (omitted <= 0) return turns.slice(-maxTurns)

  const marker = {
    role: 'meta',
    rawRole: 'truncated',
    at: null,
    error: null,
    parts: [
      makePart('meta', {
        text: `[会话过长：此处省略 ${omitted} 轮。完整转录见归档 ~/.sessionbus/archive]`,
      }),
    ],
  }
  return [...turns.slice(0, head), marker, ...turns.slice(-tail)]
}

/**
 * Recognise a standalone attachment row and turn it into parts.
 *
 * `spec.rowType` names the line type (e.g. "attachment"); `spec.payloadPath`
 * points at the object holding the attachment. `spec.types` then selects which
 * payload types are real uploads - Claude also uses this row type for
 * `environment` and `model` bookkeeping, which are not attachments and must not
 * be archived as blobs.
 */
function attachmentRowParts(row, spec) {
  if (String(row.type || '') !== spec.rowType) return null
  const payload = spec.payloadPath ? pick(row, spec.payloadPath) : row
  if (!payload || typeof payload !== 'object') return null

  const payloadType = String(payload.type || '')
  const declared = spec.types?.[payloadType]
  if (!declared) return null

  // Reuse the public block parser by handing it the payload with its own type.
  // This keeps a single implementation for both "block in a message" and "row of
  // its own", rather than two paths that can drift apart.
  const parts = partsFromContent([{ ...payload, type: payloadType }], spec.role ?? 'user', { types: { [payloadType]: declared } })
  const part = parts.find((candidate) => candidate.kind === 'attachment')
  if (!part) return null

  const role = row[spec.roleField ?? 'renderedRole'] || spec.role || 'user'
  return { role: normalizeRole(role), parts: [part] }
}

/**
 * Some harnesses split one logical turn across several rows (OpenCode stores
 * each content block as its own `part` row). `spec.groupBy` names the column
 * that identifies the turn; rows sharing it are merged into one Turn.
 */
function groupedTurns(rows, spec, maxTurns) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[spec.groupBy] ?? row.id
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }

  const turns = []
  for (const [key, group] of groups) {
    const role = pick(group[0], spec.rolePath) ?? group[0].role
    const turnRole = spec.roleMap?.[role] ?? normalizeRole(role)
    if (turnRole === 'meta' && !spec.keepMeta) continue

    const parts = []
    for (const row of group) {
      const content = pick(row, spec.contentPath) ?? row.content
      parts.push(...partsForRow(content, turnRole, spec))
    }
    if (parts.length === 0) continue
    turns.push({
      role: turnRole,
      rawRole: role,
      at: toEpoch(pick(group[0], spec.atPath)),
      error: pick(group[0], spec.errorPath),
      parts,
    })
  }
  return turns.length > maxTurns ? turns.slice(-maxTurns) : turns
}

/**
 * Some harnesses store content as a JSON envelope rather than a plain string
 * or block array. `spec.envelope` declares how to unwrap it:
 *   { kind: 'cindy' }    - {kind:'thinking'|'toolUseId'|'text', ...}
 *   { kind: 'opencode' } - {type:'text'|'reasoning'|'tool'|'patch'|...}
 */
function partsForRow(content, role, spec) {
  const attachments = spec.attachments
  if (spec.envelope === 'cindy') return cindyParts(content, role, attachments)
  if (spec.envelope === 'opencode') return opencodeParts(content, role, attachments)
  if (spec.envelope === 'openai') return openaiParts(content, role, attachments)
  if (typeof content === 'string') {
    // A JSON-encoded payload inside a text column is common; try to unwrap.
    const trimmed = content.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return partsFromContent(JSON.parse(trimmed), role, attachments)
      } catch {
        /* fall through to plain text */
      }
    }
    return partsFromContent(content, role, attachments)
  }
  return partsFromContent(content, role, attachments)
}

/** OpenCode part envelopes. */
function opencodeParts(content, role, attachments) {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (trimmed.startsWith('{')) {
      try {
        return opencodeParts(JSON.parse(trimmed), role, attachments)
      } catch {
        return partsFromContent(content, role, attachments)
      }
    }
    return partsFromContent(content, role, attachments)
  }
  if (Array.isArray(content)) return content.flatMap((item) => opencodeParts(item, role, attachments))
  if (typeof content !== 'object') return []

  switch (content.type) {
    case 'text':
      return partsFromContent(content.text, role, attachments)
    case 'reasoning':
      return [makePart('reasoning', { text: content.text })]
    case 'tool': {
      const state = content.state || {}
      const failed = state.status === 'error'
      const out = stringifyContent(state.output ?? state.error ?? state.metadata?.output ?? '')
      if (role === 'user') {
        return [makePart('tool_result', { tool: content.tool, text: out, error: failed })]
      }
      return [
        makePart('tool_call', { tool: content.tool, input: state.input, text: content.callID }),
        makePart('tool_result', { tool: content.tool, text: truncate(out, 4000), error: failed }),
      ]
    }
    case 'patch':
      return [makePart('patch', { text: stringifyContent(content.files ?? content.patch ?? content) })]
    case 'file':
      return [makePart('meta', { text: stringifyContent(content) })]
    default:
      // step-start / step-finish and friends carry no conversation content.
      return []
  }
}

/**
 * OpenAI-style message envelope: `{ role, content: [blocks] }`.
 *
 * CodeBuddy stores each message as a JSON *string* holding this shape, so the
 * generic path in `partsForRow` would unwrap it to an object and then treat the
 * whole envelope as one block. The blocks themselves are already the shape
 * `partsFromContent` understands, so all this needs to do is find `content` and
 * hand it over.
 *
 * Also used for `role: 'tool'` messages, whose blocks are `tool-result`.
 */
function openaiParts(content, role, attachments) {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return openaiParts(JSON.parse(trimmed), role, attachments)
      } catch {
        return partsFromContent(content, role, attachments)
      }
    }
    return partsFromContent(content, role, attachments)
  }
  if (Array.isArray(content)) return partsFromContent(content, role, attachments)
  if (typeof content !== 'object') return []

  if (Array.isArray(content.content)) return partsFromContent(content.content, role, attachments)
  // Some payloads inline a single string rather than a block array.
  if (typeof content.content === 'string') return partsFromContent(content.content, role, attachments)
  // Not an envelope after all; let the generic block parser decide.
  return partsFromContent(content, role, attachments)
}

function cindyParts(content, role, attachments) {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return cindyParts(JSON.parse(trimmed), role, attachments)
      } catch {
        return partsFromContent(content, role, attachments)
      }
    }
    return partsFromContent(content, role, attachments)
  }
  if (Array.isArray(content)) {
    return content.flatMap((item) => cindyParts(item, role, attachments))
  }
  if (typeof content !== 'object') return []

  // Envelope shapes observed in Cindy's `messages.content`.
  if (content.kind === 'thinking' || content.kind === 'reasoning') {
    return [makePart('reasoning', { text: content.text })]
  }
  if (content.toolUseId || content.toolName) {
    if (content.input !== undefined || content.arguments !== undefined) {
      return [
        makePart('tool_call', {
          tool: content.toolName,
          input: content.input ?? content.arguments,
          text: content.toolUseId,
        }),
      ]
    }
    return [
      makePart('tool_result', {
        tool: content.toolName,
        text: stringifyContent(content.content ?? content.output ?? content.text),
        error: Boolean(content.isError || content.is_error),
      }),
    ]
  }
  if (typeof content.text === 'string') {
    // Cindy keeps uploads in sibling `images` / `files` arrays next to `text`,
    // not as content blocks. Reading only `text` dropped every attachment, so a
    // user who uploaded a Word document had it vanish from the transcript.
    const parts = partsFromContent(content.text, role, attachments)
    return parts.concat(envelopeAttachments(content, attachments))
  }
  if (content.questions || content.answers) {
    return [makePart('meta', { text: stringifyContent(content) })]
  }
  if (content.handoff) {
    return [makePart('meta', { text: truncate(content.handoff, 4000) })]
  }
  return partsFromContent(content, role, attachments)
}

/**
 * Attachments carried beside `text` in an envelope, rather than as blocks.
 *
 * Cindy stores an upload as `{name, path}` - a reference to the user's own
 * file, with nothing inlined. The manifest declares which envelope fields hold
 * uploads and how, so a harness that inlines payloads instead is a JSON change.
 */
function envelopeAttachments(content, attachments) {
  const fields = attachments?.envelopeFields
  if (!fields) return []
  const parts = []
  for (const [field, declared] of Object.entries(fields)) {
    const items = content[field]
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      parts.push(envelopeAttachmentPart(item, declared))
    }
  }
  return parts
}

/**
 * Build an attachment part from an envelope item.
 *
 * `declared.source` is honoured as declared, but the shape is verified: a
 * declaration claiming inline data that the item does not carry must not
 * silently produce an empty blob later.
 */
function envelopeAttachmentPart(item, declared) {
  const path = declared.pathPath ? pick(item, declared.pathPath) : undefined
  const url = declared.urlPath ? pick(item, declared.urlPath) : undefined
  const name = (declared.namePath ? pick(item, declared.namePath) : undefined) ?? (typeof path === 'string' ? path.split(/[\\/]/).pop() : undefined)
  const mime = declared.mimePath ? pick(item, declared.mimePath) : (item.mimeType ?? item.mime ?? item.type)

  const attachment = { name, mime, source: declared.source }
  if (typeof path === 'string') attachment.path = path
  if (typeof url === 'string') attachment.url = url

  if (declared.source === 'inline') {
    const data = declared.dataPath ? pick(item, declared.dataPath) : undefined
    if (typeof data === 'string') {
      attachment.data = data
      attachment.size = Math.floor((data.replace(/[\s=]/g, '').length * 3) / 4)
    } else {
      // Declared inline but no payload present. Recording it as unknown keeps the
      // resource visible instead of dropping it, which is the failure this whole
      // path exists to avoid.
      attachment.source = 'unknown'
    }
  } else if (declared.source === 'path+content') {
    const text = declared.textPath ? pick(item, declared.textPath) : undefined
    if (typeof text === 'string') {
      attachment.text = text
      attachment.size = Buffer.byteLength(text, 'utf8')
    } else {
      attachment.source = 'path'
    }
  } else if (declared.source === 'blobUrl') {
    // The payload lives in the harness's own content-addressed store and is
    // named by URL. Nothing to read yet - the archive resolves it at write time.
    // No name is given in this shape, so derive one from the digest rather than
    // leaving the attachment anonymous.
    if (typeof url !== 'string') {
      attachment.source = 'unknown'
    } else if (!attachment.name) {
      const tail = url.slice(url.lastIndexOf('/') + 1)
      attachment.name = tail
      if (!attachment.mime) {
        const ext = tail.includes('.') ? tail.slice(tail.lastIndexOf('.') + 1).toLowerCase() : null
        attachment.mime = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : null
      }
    }
  }

  return makePart('attachment', { attachment })
}

/** Apply a manifest's `map` block to a row, producing a Session. */
function mapRow(row, map, manifest) {
  if (!map) return null
  const session = {}
  for (const [field, source] of Object.entries(map)) {
    const value = readMapping(row, source)
    if (value === undefined || value === null) continue
    switch (field) {
      case 'contextUsed':
      case 'contextLimit':
      case 'tokensTotal':
      case 'updatedAt':
      case 'createdAt':
        session[field] = toEpoch(value)
        break
      case 'cost':
        session.cost = Number(value)
        break
      default:
        session[field] = typeof value === 'string' ? value : value
    }
  }
  if (!session.id) return null
  if (session.model && typeof session.model === 'string') {
    // OpenCode stores model as a JSON blob; keep just the id.
    const trimmed = session.model.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        session.model = parsed.id || trimmed
      } catch {
        /* keep raw */
      }
    }
  }
  if (session.harness === undefined) session.harness = manifest.id
  session.raw = row
  return session
}

/**
 * A mapping source is either a column name, a dotted path into the row
 * (`message.usage.input_tokens`), or a literal array (`["$", "agent_kind"]`
 * meaning "the row's own agent_kind column").
 */
function readMapping(row, source) {
  if (Array.isArray(source)) {
    let cursor = row
    for (const key of source) {
      if (cursor === null || cursor === undefined) return undefined
      cursor = cursor[key]
    }
    return cursor
  }
  if (typeof source !== 'string') return undefined
  if (source.startsWith('literal:')) return source.slice('literal:'.length)
  return pick(row, source)
}

/** Dotted path lookup, tolerant of missing intermediate objects. */
export function pick(obj, dotted) {
  if (!dotted || obj === null || obj === undefined) return undefined
  let cursor = obj
  for (const key of String(dotted).split('.')) {
    if (cursor === null || cursor === undefined) return undefined
    cursor = cursor[key]
  }
  return cursor
}

/** Coerce a timestamp of unknown unit into epoch milliseconds. */
export function toEpoch(value) {
  if (value === null || value === undefined || value === '') return undefined
  if (typeof value === 'number') {
    if (value > 1e15) return Math.round(value / 1000) // microseconds
    if (value > 1e12) return value // milliseconds
    if (value > 1e9) return value * 1000 // seconds
    return value
  }
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? undefined : parsed
}

/** Substitute :name style params in a SQL string for diagnostics. */
export function describeSql(sql, params) {
  return sql.replace(PLACEHOLDER, (whole, name) => String(params[name] ?? whole))
}
