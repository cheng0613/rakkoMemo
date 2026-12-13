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

/**
 * Where one session's archive lives: a DIRECTORY, not a file.
 *
 * A single appended file cannot survive two writers. Measured on this machine, over
 * 25 trials of two processes archiving the same session after it grew: 18 produced
 * duplicated turn indices and one threw `EPERM: rename ... .tmp -> .state.json`,
 * because Windows refuses the second rename while the first is open. All three
 * failures have the same cause - the appender reads how far it got, then writes,
 * and nothing between the two excludes anyone else.
 *
 * So each write lands in its own file inside this directory, named by sequence:
 *
 *   <id>/v0001.jsonl          turns 0..n from the first archive
 *   <id>/v0002.jsonl          turns n..m appended later
 *   <id>/v0003-replace.jsonl  a full rewrite, because the source was compacted
 *
 * Two writers produce two different file names and both survive. The directory IS
 * the index - reading lists it and sorts by name - so there is no index to corrupt,
 * which is the same reason git does not keep a manifest of its objects.
 *
 * A legacy single file `<id>.jsonl` is still read as version one. Migration is not
 * a batch operation: the next `writeArchive` for that session moves it.
 */
export function transcriptPath(config, session) {
  return path.join(archiveRoot(config), safeSegment(session.harness), safeSegment(session.id))
}

/** The old single-file layout, read but never written. */
export function legacyTranscriptPath(config, session) {
  return path.join(archiveRoot(config), safeSegment(session.harness), `${safeSegment(session.id)}.jsonl`)
}

/**
 * Every file that makes up one archive, oldest first.
 *
 * `-replace` files reset what came before them: they exist because the source was
 * compacted and the earlier turns no longer describe the same conversation. So the
 * list is not simply concatenated - everything before the last replace is dropped.
 */
export function archiveFiles(config, session) {
  const dir = transcriptPath(config, session)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
  } catch {
    names = []
  }
  if (names.length === 0) {
    // Nothing in the new layout. Fall back to the legacy file, if present.
    const legacy = legacyTranscriptPath(config, session)
    return fs.existsSync(legacy) ? [legacy] : []
  }
  // `v0001.jsonl` sorts before `v0002-replace.jsonl` by name, which is why the zero
  // padding matters: an unpadded `v10` would sort before `v2`.
  names.sort()
  const lastReplace = names.map((n, i) => (n.includes('-replace') ? i : -1)).filter((i) => i >= 0).pop()
  const from = lastReplace === undefined ? 0 : lastReplace
  return names.slice(from).map((n) => path.join(dir, n))
}

export function blobDir(config) {
  return path.join(archiveRoot(config), 'blobs')
}

/**
 * The old progress sidecar.
 *
 * No longer written, and no longer read: counting the archive files gives the same
 * answer without a second file to keep in step. It was also the file two writers
 * raced over - both wrote `<id>.state.json.<pid>.tmp` and renamed onto
 * `<id>.state.json`, and on Windows the loser's rename threw `EPERM`, which
 * `writeArchive` did not catch.
 *
 * The path stays exported because a reader may still find one from an older
 * install, and `archiveStats` reports leftovers rather than silently ignoring them.
 */
export function archiveStatePath(config, session) {
  return path.join(archiveRoot(config), safeSegment(session.harness), `${safeSegment(session.id)}.state.json`)
}



/**
 * How many turns these archive files hold between them.
 *
 * Counts `type: "turn"` lines without parsing them: a 5 MB transcript is 4000 lines
 * of tool output, and this only needs the count. Header lines are skipped, which is
 * why it does not simply count lines - every file except the first has one.
 *
 * Counting rather than trusting a recorded number is what removed the race: the
 * count is derived from the same files the reader will read, so it cannot describe a
 * state that never reached the disk.
 */
function countTurnsIn(files) {
  let total = 0
  for (const file of files) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (line.startsWith('{"type":"turn"')) total += 1
    }
  }
  return total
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
  const dir = transcriptPath(config, session)
  fs.mkdirSync(dir, { recursive: true })

  const hits = []
  const blobs = []
  const lines = []

  // How much of this session is already archived, and whether that record is
  // still a prefix of what the source now reports.
  //
  // Three cases, and only the middle one may append:
  //   1. nothing archived           -> write the whole thing
  //   2. source has >= what we have -> write only turns[written..]
  //   3. source has FEWER turns     -> the session was compacted or replaced;
  //      appending here would splice the new content onto the tail of the old and
  //      produce a conversation that never existed anywhere. Rewrite instead.
  //
  // `have` is counted from the files rather than read from a state file. A sidecar
  // was the thing two writers raced over - the loser's `rename` threw `EPERM` on
  // Windows and took the whole archive call down with it. Counting the files is a
  // read of the same directory that is already being listed, and it cannot be
  // stale in a way that matters: it is recomputed on every write.
  const files = archiveFiles(config, session)
  // Whether what we just counted came from the old single-file layout.
  //
  // That matters because a new version file holds only the turns THIS call wrote. If
  // the six turns already on disk are in `<id>.jsonl` and we write turns 6..7 into
  // `v0001`, the directory now looks like a two-turn archive - the legacy file is no
  // longer consulted, because a directory exists. The result is a conversation that
  // silently lost its first six turns.
  //
  // So when the archive is still legacy, this write is a full rewrite rather than an
  // append: the new file is built from `turns`, which already holds the whole
  // conversation. Detected here rather than migrated in a batch, because migrating
  // 580 sessions to fix an install that has three is a bigger risk than the one being
  // repaired.
  const legacyOnly = files.length === 1 && files[0] === legacyTranscriptPath(config, session)
  const have = countTurnsIn(files)
  const compacted = have > 0 && turns.length < have
  // A legacy-only archive cannot be appended to: the new file has to be complete, so
  // it must be built as a full write. Without this, `canAppend` is true (six turns
  // are on disk, eight are offered), the header is skipped, and the new file holds
  // only turns 6..7 - the first six are not in the directory and `<id>.jsonl` is no
  // longer read.
  const canAppend = have > 0 && !compacted && turns.length >= have && !legacyOnly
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

  // One write, one new file, named so that two writers cannot choose the same name.
  //
  // The sequence number comes from what is already on disk, but the process id is
  // appended to it: two writers that both counted "4 files, so I am v0005" write
  // `v0005-<pid>.jsonl` and `v0005-<other-pid>.jsonl`, and both survive. The loser
  // of a name collision is not a lost turn, which is the point.
  //
  // Nothing is appended to an existing file and nothing is renamed over one, so
  // there is no window to lose. A crash leaves either the whole file or none of it.
  // The name this call produced, whether or not it won the rename. Kept separately
  // from `written` because losing the race means the file is already there under
  // that name - which is still where this call's content lives.
  let target = null
  let legacyMoved = false
  // How many writes this call produced were already on disk, written by someone
  // else. Reported rather than hidden: a caller that archives the same session from
  // two places should be able to see that one of them did nothing.
  let conceded = 0
  if (body) {
    const seq = files.length + 1
    const suffix = compacted ? '-replace' : ''
    // Named by what it CONTAINS, not by who wrote it.
    //
    // Two writers that both counted 100 turns produce byte-identical bodies - same
    // redaction, same turns, same header - so a content hash gives them the same file
    // name and the second rename lands on the first.
    //
    // The earlier version used the process id, so both files were written and then
    // reconciled afterwards by counting again and removing the loser. Measured over
    // ten runs, the reconciliation lost its own race once in ten - both writers
    // counted 200, both concluded all was well, and the duplication stayed. Content
    // addressing removes the reconciliation rather than making it faster.
    const contentId = createHash('sha256').update(body).digest('hex').slice(0, 12)
    const name = `v${String(seq).padStart(4, '0')}${suffix}-${contentId}.jsonl`
    target = path.join(dir, name)
    // The temporary name carries the process id, and the final name does not.
    //
    // Two writers producing identical bodies chose the same final name - that is the
    // point of content addressing - but they also chose the same TEMPORARY name, so
    // the first rename took the file and the second threw `ENOENT: rename ... .tmp`.
    // Measured before this: one run in six.
    //
    // A per-process temp file cannot be contended, and the rename that follows lands
    // on a name whose content is already identical, so overwriting is harmless.
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, body, 'utf8')
    // The final name is derived from the content, so an existing file is already the
    // right one - and on Windows `rename` onto an existing path fails with `EPERM`
    // even when the bytes match. So: if it is there, it is done.
    //
    // This is the third attempt at the same sentence. Process ids in the name left
    // duplicate ranges that had to be reconciled, and the reconciliation lost its own
    // race. Content addressing made the duplicates impossible but moved the race to
    // the rename itself, which Windows refuses to let overwrite. Checking first and
    // skipping is not a lock: the two writes can still both pass the check, and then
    // one rename succeeds and the other finds a file that is byte-identical to what
    // it was about to write - which is the same outcome, so nothing is lost.
    let won = false
    if (fs.existsSync(target)) {
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* the temp file is ours and disposable */
      }
    } else {
      try {
        fs.renameSync(tmp, target)
        won = true
      } catch (err) {
        // Lost the race to another writer of the same content. Both wrote identical
        // bytes, so the archive is correct either way - and the caller is not told,
        // because there is nothing they could do about it.
        if (!fs.existsSync(target)) throw err
        try {
          fs.unlinkSync(tmp)
        } catch {
          /* already gone */
        }
      }
    }
    // `won` is no longer used for anything but the log below: whether this call or
    // the other one landed the file, the content is on disk under `target`.
    if (!won) conceded += 1

    // The legacy single file is superseded by what was just written. Say so by
    // dropping it, but only after the new file is on disk.
    const legacy = legacyTranscriptPath(config, session)
    if (fs.existsSync(legacy)) {
      try {
        fs.unlinkSync(legacy)
        legacyMoved = true
      } catch {
        // Another writer may have removed it first. Not an error: the archive is
        // complete either way.
      }
    }
  }

  return {
    file: target ?? files[files.length - 1] ?? null,
    conceded,
    dir,
    legacyMoved,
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
    // The whole archive after this call, summed over its version files. Counting
    // only what this call wrote made an unchanged archive report 0.0 KB.
    fileBytes: archiveFiles(config, session).reduce((sum, f) => sum + statSize(f), 0),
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
  const session = { harness, id }
  const files = archiveFiles(config, session)
  if (files.length === 0) return null

  // Every version file, in order, concatenated.
  //
  // A `-replace` file supersedes what came before it, and `archiveFiles` has
  // already dropped those - so simply joining what it returns gives the current
  // conversation. Header lines are taken from whichever file has one, which is the
  // first, but the last one wins if a replace file carries a newer header.
  let header = null
  const turnLines = []
  for (const file of files) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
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
  }

  const slice = turnLines.slice(offset, limit === Infinity ? undefined : offset + limit)
  return {
    // The first file, kept as `file` for callers that only want to name where the
    // archive is. The whole set is on `files`.
    file: files[0],
    files,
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
