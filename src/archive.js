// Full-fidelity archive of a session's transcript, plus content-addressed blobs
// for attachments.
//
// Why this exists: the wiki stores a *compressed* handoff packet, and the source
// harness databases are read-only, so before this the original transcript was
// never copied anywhere. If the harness cleaned up or compacted a session, the
// context was gone. Uploads were worse - pi inlines images as base64 with no
// path at all, so deleting the session deleted the image.
//
// The archive is deliberately dumb: one JSONL line per turn, no truncation, no
// selection, no LLM. It answers "what actually happened", not "what matters".
// Distilling is the wiki's job, and the two must not be confused.

import { dataDir } from './paths.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { redactDeep, hitCount } from './redact.js'
import { resolveBlobUrl } from './schema.js'

/** Where archives live. User-level, so no project git can ever commit them. */
export function archiveRoot(config) {
  const dir = config.archive?.dir
  if (dir) return path.resolve(dir)
  return path.join(dataDir(config), 'archive')
}

export function transcriptPath(config, session) {
  return path.join(archiveRoot(config), safeSegment(session.harness), `${safeSegment(session.id)}.jsonl`)
}

export function blobDir(config) {
  return path.join(archiveRoot(config), 'blobs')
}

/**
 * Where the archive remembers how much of a session it already holds.
 *
 * Kept beside the transcript rather than in its header line, because the header
 * is read by code that predates this and changing its shape would mean auditing
 * every reader. A sidecar that only the writer uses can be added and ignored.
 */
export function archiveStatePath(config, session) {
  return path.join(archiveRoot(config), safeSegment(session.harness), `${safeSegment(session.id)}.state.json`)
}

/** What the archive believes it has written. Null when it has never written. */
function readArchiveState(config, session) {
  try {
    const parsed = JSON.parse(fs.readFileSync(archiveStatePath(config, session), 'utf8'))
    if (parsed && Number.isInteger(parsed.turns)) return parsed
  } catch {
    /* absent or unreadable: treat as never written */
  }
  return null
}

/**
 * Record progress AFTER the bytes are on disk.
 *
 * The order matters and is not interchangeable: writing the state first means a
 * crash between the two leaves a state claiming turns the transcript does not
 * contain - so the next run would skip exactly the turns that were lost.
 */
function writeArchiveState(config, session, state) {
  const file = archiveStatePath(config, session)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state), 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * How many turns an archive file holds, for when no state file exists.
 *
 * Counts `type: "turn"` lines without parsing them: a 5 MB transcript is 4000
 * lines of tool output, and this only needs the count.
 */
function countArchivedTurns(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  let count = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('{"type":"turn"')) count += 1
  }
  return count
}

/**
 * Write a session's transcript and its attachments to the archive.
 *
 * Every string passes through `redactDeep` before it reaches the disk, so "the
 * archive never contains a credential" is a property of this function rather
 * than a property of the input. Attachment payloads are redacted too: a
 * screenshot of a terminal can contain a key just as easily as prose can.
 *
 * **Appends when it can, rewrites when it must.** Re-archiving a 4000-turn
 * session used to rewrite all five megabytes; now only the new turns are written.
 * That is what makes a continuously updated archive possible at all - a rewrite
 * interrupted halfway leaves a truncated file, and a truncated archive reads as a
 * session that lost half its conversation.
 *
 * @returns {{file: string, turns: number, appended: number, rewritten: boolean,
 *   truncated: boolean, blobs: string[], redactions: number, bytes: number}}
 */
export function writeArchive({ session, turns, config, blobStore = null, env = process.env }) {
  const file = transcriptPath(config, session)
  fs.mkdirSync(path.dirname(file), { recursive: true })

  const hits = []
  const blobs = []
  const lines = []

  // How much of this session is already archived, and whether that record is
  // still a prefix of what the source now reports.
  //
  // Three cases, and only the middle one may append:
  //   1. nothing archived          -> write the whole thing
  //   2. source has >= what we have -> write only turns[written..]
  //   3. source has FEWER turns     -> the session was compacted or replaced;
  //      appending here would splice the new content onto the tail of the old and
  //      produce a conversation that never existed anywhere. Rewrite instead.
  const state = readArchiveState(config, session)
  // Without a state file, count what is actually on disk. An archive written
  // before this file existed would otherwise be treated as empty, and every
  // re-archive would rewrite it - which is the behaviour we are removing. Counting
  // costs one read of the file, and only on the first run after this change.
  const have = fs.existsSync(file) ? (state?.turns ?? countArchivedTurns(file)) : 0
  const compacted = have > 0 && turns.length < have
  const canAppend = have > 0 && !compacted && turns.length >= have
  const startAt = canAppend ? have : 0

  // A header line carrying session metadata. Without it a search cannot filter
  // by project, because cwd is a property of the session and not of any turn -
  // and a `project` filter that silently matched turn text instead would return
  // wrong results rather than an error.
  //
  // Appending skips the header: the file already has one, and a second would make
  // every reader that counts lines wrong.
  if (!canAppend) {
    lines.push(
      JSON.stringify({
        type: 'header',
        harness: session.harness,
        id: session.id,
        title: session.title ? redactDeep(session.title, hits) : null,
        cwd: session.cwd ? redactDeep(session.cwd, hits) : null,
        model: session.model ?? null,
        engine: session.engine ?? null,
        archivedAt: new Date().toISOString(),
        turns: turns.length,
        // Only present when it is true. A `truncated: false` on every archive
        // would be noise, and the absence of the field then means "not truncated"
        // rather than "unknown".
        ...(compacted ? { truncated: true, replacedTurns: have } : {}),
      }),
    )
  }

  for (const [index, turn] of turns.entries()) {
    if (index < startAt) continue
    const parts = []
    for (const part of turn.parts) {
      if (part.kind === 'attachment') {
        parts.push(archiveAttachment(part.attachment, config, blobs, hits, blobStore, env))
        continue
      }
      const safe = { kind: part.kind }
      if (part.text) safe.text = redactDeep(part.text, hits)
      if (part.tool) safe.tool = part.tool
      if (part.input !== undefined) safe.input = redactDeep(part.input, hits)
      if (part.error) safe.error = true
      parts.push(safe)
    }

    lines.push(
      JSON.stringify({
        type: 'turn',
        index,
        role: turn.role,
        at: turn.at ?? null,
        error: turn.error ? redactDeep(turn.error, hits) : null,
        parts,
      }),
    )
  }

  const body = lines.length ? `${lines.join('\n')}\n` : ''
  if (canAppend) {
    // Append, not write: the bytes already on disk stay exactly as they were. A
    // crash here loses the tail of one append, never any earlier turn.
    if (body) fs.appendFileSync(file, body, 'utf8')
  } else {
    fs.writeFileSync(file, body, 'utf8')
  }

  // State last. If the process dies between the write and this, the next run sees
  // fewer turns recorded than are on disk and simply writes them again - a
  // duplicate is recoverable, a skipped turn is not.
  writeArchiveState(config, session, {
    turns: turns.length,
    lastAt: turns[turns.length - 1]?.at ?? null,
    truncated: compacted ? true : Boolean(state?.truncated && !compacted),
    updatedAt: new Date().toISOString(),
  })

  return {
    file,
    turns: turns.length,
    appended: turns.length - startAt,
    rewritten: !canAppend,
    truncated: compacted,
    blobs,
    redactions: hitCount(hits),
    // `bytes` is what this call wrote; `fileBytes` is the whole archive now. They
    // differ once appending: a call that added 5 turns writes a few KB but the
    // archive is still megabytes, and reporting the former as "the archive size"
    // made an unchanged archive read as 0.0 KB.
    bytes: Buffer.byteLength(body, 'utf8'),
    fileBytes: statSize(file),
  }
}

function statSize(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/**
 * Archive one attachment, returning its metadata record.
 *
 * Three cases, and the difference matters:
 *
 * - `inline`       base64 lives in the transcript. This is the only copy that
 *                  exists anywhere, so it is always written to a blob.
 * - `path+content` the transcript holds a full text snapshot. That snapshot is
 *                  what gets archived, because the file at `path` may have
 *                  changed or been deleted since.
 * - `blobUrl`      the harness keeps the payload in its own content-addressed
 *                  store and names it by URL. This is copied, because the store
 *                  belongs to the harness and may be pruned on its own schedule
 *                  - deleting the session is not the only way to lose the image.
 * - `path`         only a reference to the user's own project file. Not copied:
 *                  sessionbus never writes into a user project, and these can be
 *                  arbitrarily large. The path and hash are recorded so a later
 *                  agent can tell whether the file it finds is the one that was
 *                  read.
 */
function archiveAttachment(attachment, config, blobs, hits, blobStore, env) {
  if (!attachment) return { kind: 'attachment', missing: true }

  const record = {
    kind: 'attachment',
    name: attachment.name ?? null,
    mime: attachment.mime ?? null,
    source: attachment.source ?? 'unknown',
    size: attachment.size ?? null,
    sha256: attachment.sha256 ?? null,
  }
  if (attachment.path) record.path = attachment.path
  if (attachment.url) record.url = attachment.url

  if (attachment.source === 'inline' && attachment.data) {
    const buf = Buffer.from(attachment.data, 'base64')
    const written = writeBlob(config, buf, attachment)
    record.blob = written.relPath
    record.size = buf.length
    record.sha256 = written.sha256
    blobs.push(written.relPath)
  } else if (attachment.source === 'path+content' && typeof attachment.text === 'string') {
    // Redact the snapshot: it is file content the user happened to upload, and
    // it can hold a key exactly like any other text.
    const safeText = redactDeep(attachment.text, hits)
    const buf = Buffer.from(safeText, 'utf8')
    const written = writeBlob(config, buf, attachment)
    record.blob = written.relPath
    record.size = buf.length
    record.sha256 = written.sha256
    blobs.push(written.relPath)
  } else if (attachment.source === 'blobUrl' && attachment.url) {
    const resolved = resolveBlobUrl(attachment.url, blobStore, env)
    if (!resolved) {
      // The store no longer has it, or the manifest does not describe it. Keep
      // the URL so the reference is visible; an attachment that cannot be read
      // must never look like one that was simply absent.
      record.unresolved = true
    } else {
      const buf = fs.readFileSync(resolved)
      const written = writeBlob(config, buf, attachment)
      record.blob = written.relPath
      record.size = buf.length
      // writeBlob hashes the bytes it writes, so this is the hash of what the
      // archive actually holds - not the digest the harness put in the URL.
      record.sha256 = written.sha256
      blobs.push(written.relPath)
      if (written.sha256 !== digestFromUrl(attachment.url)) {
        record.urlDigestMismatch = true
      }
    }
  }
  // `path` and `unknown` deliberately produce no blob. See the note above.

  return record
}

/** The hex digest a `blobUrl` claims, or null when the URL carries none. */
function digestFromUrl(url) {
  const tail = String(url).slice(String(url).lastIndexOf('/') + 1)
  const dot = tail.lastIndexOf('.')
  return dot > 0 ? tail.slice(0, dot) : tail
}

/**
 * Write bytes to the blob store, content-addressed by sha256.
 *
 * Deduplication is not an optimisation here. Two sessions on this machine were
 * found to carry the same JPEG with an identical hash, so without it every
 * re-handoff of a session would store the same image again.
 */
function writeBlob(config, buf, attachment) {
  // Always hash the bytes we are about to write. Trusting a sha256 supplied by
  // the harness would let a wrong or stale hash become the blob's address, so
  // two different payloads could collide on one file.
  const sha256 = sha256Hex(buf)
  const ext = blobExtension(attachment)
  const dir = blobDir(config)
  fs.mkdirSync(dir, { recursive: true })
  const relPath = `${sha256}${ext}`
  const full = path.join(dir, relPath)
  // Same content, same name: skip the write. Also makes concurrent writers safe.
  if (!fs.existsSync(full)) fs.writeFileSync(full, buf)
  return { relPath, sha256, bytes: buf.length }
}

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'text/plain': 'txt',
  'text/markdown': 'md',
}

function blobExtension(attachment) {
  if (attachment.mime) {
    const mime = String(attachment.mime).split(';')[0].trim().toLowerCase()
    if (MIME_EXT[mime]) return `.${MIME_EXT[mime]}`
    const sub = mime.split('/')[1]
    if (sub) return `.${sub.replace(/[^a-z0-9]/g, '').slice(0, 12) || 'bin'}`
  }
  const fromName = path.extname(String(attachment.name || ''))
  if (fromName) return fromName.toLowerCase()
  return '.bin'
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/* ------------------------------------------------------------ size checks */

/**
 * Report archive size against the soft limits.
 *
 * A soft limit warns and stops. Deleting archives automatically would defeat
 * the point of having one: the user may not know which sessions matter, and
 * "we removed your data to save space" is not a recoverable mistake.
 */
export function archiveSize(config) {
  const root = archiveRoot(config)
  const result = { root, exists: false, transcriptBytes: 0, blobBytes: 0, totalBytes: 0, warnings: [] }
  if (!fs.existsSync(root)) return result
  result.exists = true

  for (const entry of walk(root)) {
    if (entry.isBlob) result.blobBytes += entry.size
    else result.transcriptBytes += entry.size
  }
  result.totalBytes = result.transcriptBytes + result.blobBytes

  const transcriptLimit = toBytes(config.archive?.softLimitMb ?? 200)
  const blobLimit = toBytes(config.archive?.blobLimitMb ?? 2048)
  // Transcripts and blobs are reported separately. A 2 GB pile of screenshots
  // must not make the transcript warning meaningless, and vice versa.
  if (result.transcriptBytes > transcriptLimit) {
    result.warnings.push(
      `转录归档 ${formatMb(result.transcriptBytes)} 超过软上限 ${config.archive?.softLimitMb ?? 200} MB（未自动清理）`,
    )
  }
  if (result.blobBytes > blobLimit) {
    result.warnings.push(
      `附件归档 ${formatMb(result.blobBytes)} 超过软上限 ${config.archive?.blobLimitMb ?? 2048} MB（未自动清理）`,
    )
  }
  return result
}

function* walk(root) {
  const blobRoot = path.join(root, 'blobs')
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      let size = 0
      try {
        size = fs.statSync(full).size
      } catch {
        continue
      }
      yield { path: full, size, isBlob: full.startsWith(blobRoot + path.sep) }
    }
  }
}

function toBytes(mb) {
  const n = Number(mb)
  return Number.isFinite(n) && n > 0 ? n * 1024 * 1024 : Infinity
}

function formatMb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** Filesystem-safe path segment. Session ids can contain anything. */
function safeSegment(value) {
  return String(value ?? 'unknown').replace(/[^\w.-]/g, '_').slice(0, 120) || 'unknown'
}

/* -------------------------------------------------------------- reading */

/**
 * Read an archived transcript back.
 *
 * Blob payloads are not inlined: the caller gets the metadata and can fetch
 * bytes on demand. That keeps a query cheap even when a session holds a
 * multi-megabyte screenshot.
 */
export function readArchive(config, { harness, id, offset = 0, limit = Infinity } = {}) {
  const file = transcriptPath(config, { harness, id })
  if (!fs.existsSync(file)) return null
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())

  // The first line is a session header, not a turn. Counting it as one would
  // shift every turn index by one and break the positions relay_search reports.
  let header = null
  const turnLines = []
  for (const line of lines) {
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      turnLines.push(line)
      continue
    }
    if (parsed?.type === 'header') header = parsed
    else turnLines.push(line)
  }

  const slice = turnLines.slice(offset, limit === Infinity ? undefined : offset + limit)
  return {
    file,
    header,
    total: turnLines.length,
    offset,
    turns: slice.map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { unparsable: line.slice(0, 200) }
      }
    }),
  }
}

/** Absolute path of an archived blob, or null when it was never written. */
export function blobPath(config, relPath) {
  if (!relPath) return null
  // Reject traversal: relPath comes from an archive file, which is user data.
  const clean = String(relPath).replace(/[\\/]+/g, path.sep)
  if (clean.includes('..') || path.isAbsolute(clean)) return null
  const full = path.join(blobDir(config), clean)
  return fs.existsSync(full) ? full : null
}
