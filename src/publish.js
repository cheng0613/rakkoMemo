// Publishing a session, so another agent can subscribe to it.
//
// The model this replaces: B picks a session and we push a packet at it. That
// inverts control - B could reach any session - and it is one-shot, so when A
// keeps working, B has no way to see it.
//
// The model here: **A publishes, B subscribes.**
//
//   A publishes one session  ->  ~/.rakko-memo/published/
//                                  index.json           the subscription feed
//                                  <key>/meta.json      what was published, by whom
//                                  <key>/transcript.jsonl  appended as the session grows
//                                  <key>/cursor.json    how far each reader has got
//
// Three decisions worth stating, because they are not the obvious ones:
//
// 1. **Broadcast, not per-reader grants.** Publishing means any agent on this
//    machine may read it, and the UI says so in those words. Per-reader grants
//    would add a "who may read what" state that nothing else in this tool has,
//    and a second place for the truth about a session to be wrong.
//
// 2. **Only published sessions are polled.** Reading every session's transcript
//    on a timer is what made the panel freeze before. A published session is a
//    deliberate, small set, and the mirror loop follows only those.
//
// 3. **Publishing is a copy, not a link.** The transcript is mirrored into the
//    published directory. If the harness later deletes or compacts the session,
//    the mirror still holds what was published - and `meta.json` records that the
//    source is gone rather than letting a reader believe it can go back.
//
// Redaction happens on the way out, as everywhere else: a published file is
// readable by every agent on the machine and outlives the session it came from.

import fs from 'node:fs'
import path from 'node:path'
import { dataDir } from './paths.js'
import { writeArchive, readArchive, transcriptPath } from './archive.js'
import { redact, redactDeep } from './redact.js'

/** Where published sessions live. User-level, beside the archive and wiki. */
export function publishRoot(config) {
  const dir = config.publish?.dir
  if (dir) return path.resolve(dir)
  return path.join(dataDir(config), 'published')
}

function safe(value) {
  return String(value ?? 'unknown').replace(/[^\w.-]/g, '_').slice(0, 96) || 'unknown'
}

/** `cindy:75ba7d5e` -> `cindy_75ba7d5e`, the directory name for one publication. */
export function publishKey(session) {
  return `${safe(session.harness)}_${safe(session.id)}`
}

export function publishDir(config, session) {
  return path.join(publishRoot(config), publishKey(session))
}

export function metaPath(config, session) {
  return path.join(publishDir(config, session), 'meta.json')
}

/**
 * The config that redirects `writeArchive` into a publication's own directory.
 *
 * One place, because the writer and the reader must agree on it exactly. They did
 * not at first: the writer put the mirror under `<dir>/archive/<harness>/<id>.jsonl`
 * while the path helper pointed at `<dir>/transcript.jsonl`, so every read failed
 * while every write reported success.
 */
export function mirrorConfig(config, session) {
  return {
    ...config,
    archive: { ...(config.archive ?? {}), dir: path.join(publishDir(config, session), 'archive') },
  }
}

/** Where a published session's mirrored transcript actually is. */
export function publishedTranscriptPath(config, session) {
  return transcriptPath(mirrorConfig(config, session), session)
}

export function cursorPath(config, session) {
  return path.join(publishDir(config, session), 'cursor.json')
}

export function feedPath(config) {
  return path.join(publishRoot(config), 'index.json')
}

/* ------------------------------------------------------------------ read */

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * Write JSON atomically.
 *
 * Temp file then rename. A crash mid-write would otherwise leave a truncated
 * `index.json`, which parses as nothing - and "nothing is published" is a very
 * different answer from "the feed is damaged".
 */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/** One session's publication record, or null when it is not published. */
export function readMeta(config, session) {
  return readJson(metaPath(config, session), null)
}

/** Is this session published right now? */
export function isPublished(config, session) {
  return readMeta(config, session) !== null
}

/**
 * The subscription feed: one entry per published session.
 *
 * Rebuilt from the per-session `meta.json` files on disk rather than stored
 * separately, for the same reason the wiki index is rebuilt: a deleted or renamed
 * directory must not leave a dangling entry behind. This is the one file a
 * subscribing agent needs to read to know what is available.
 */
export function buildFeed(config) {
  const root = publishRoot(config)
  const entries = []
  let dirs = []
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return { generated: new Date().toISOString(), published: [] }
  }
  for (const dir of dirs) {
    const meta = readJson(path.join(root, dir, 'meta.json'), null)
    if (!meta) continue
    // A kept session is not in the feed. The feed is what other agents read, and
    // "I kept this" is not "you may read this".
    if (meta.visibility === 'keep') continue
    entries.push({
      key: `${meta.harness}:${meta.sessionId}`,
      dir,
      title: meta.title ?? null,
      cwd: meta.cwd ?? null,
      publishedAt: meta.publishedAt ?? null,
      turns: meta.turns ?? 0,
      syncedAt: meta.syncedAt ?? null,
      // `sourceGone` means the harness no longer reports this session, so the
      // mirror is the only copy. A reader has to know that before assuming it can
      // go and look at the original.
      sourceGone: Boolean(meta.sourceGone),
      truncated: Boolean(meta.truncated),
      note: meta.note ?? null,
    })
  }
  entries.sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')))
  return { generated: new Date().toISOString(), published: entries }
}

/** Rebuild and persist the feed. Returns what was written. */
export function writeFeed(config) {
  const feed = buildFeed(config)
  writeJson(feedPath(config), feed)
  return feed
}

/* ----------------------------------------------------------------- write */

/**
 * Publish a session.
 *
 * `turns` is the transcript to mirror. It is written through the archive path so
 * redaction and blob handling are the same code as a normal archive write - a
 * second implementation of "write a transcript safely" is a second place for a
 * credential to leak.
 *
 * Idempotent: publishing again refreshes the metadata and appends any new turns.
 */
export function publish({ session, turns, config, note = null, target = null, visibility: visibilityArg = null }) {
  const dir = publishDir(config, session)
  fs.mkdirSync(dir, { recursive: true })

  // Mirror the transcript into the published directory, using the same writer as
  // the archive so redaction is not reimplemented. The archive config is pointed
  // at the publish directory for this call.
  const mirrored = writeArchive({ session, turns, config: mirrorConfig(config, session) })

  const previous = readMeta(config, session)
  // `visibility` separates "keep this" from "let any agent read this".
  //
  // Both write the same archive and the same digest - the difference is only whether
  // the entry appears in the feed other agents read. Sharing the storage is what
  // makes keeping cheap: one path, one redaction pass, one blob store, and a kept
  // session can be published later without rewriting anything.
  //
  // A previous publication keeps its visibility unless one is passed: publishing a
  // session that was only kept should make it public, and re-publishing one that is
  // already public should not quietly take it away.
  const visibility = visibilityOf(visibilityArg, previous)
  const meta = {
    harness: session.harness,
    sessionId: session.id,
    visibility,
    title: session.title ? redact(session.title).text : null,
    cwd: session.cwd ? redact(session.cwd).text : null,
    model: session.model ?? null,
    // Publishing is broadcast. Recorded so the UI can say it in words rather than
    // implying a permission model that does not exist.
    audience: '任何本机 Agent',
    note: note ? redact(String(note)).text : previous?.note ?? null,
    target: target ?? previous?.target ?? null,
    publishedAt: previous?.publishedAt ?? new Date().toISOString(),
    // Publishing again keeps the original publishedAt: the session was published
    // then, and rewriting the date would make the feed order jump around.
    syncedAt: new Date().toISOString(),
    turns: mirrored.turns,
    bytes: mirrored.bytes,
    // Whether the harness still reports this session. Set by `syncPublished`,
    // which is the only code that can actually tell.
    sourceGone: previous?.sourceGone ?? false,
    truncated: mirrored.truncated,
  }
  writeJson(metaPath(config, session), meta)

  // A usable digest path for agents that can read files but cannot call MCP.
  // Written here so its existence never depends on the model being configured.
  writeDigest(config, session, mirrored, visibility)

  writeFeed(config)
  return { key: `${session.harness}:${session.id}`, dir, meta }
}

/**
 * Which visibility a write should result in.
 *
 * `keep` means the archive is ours; `publish` means any local agent may read it. The
 * default is `publish` because that is what every existing caller means, and changing
 * it would silently un-share sessions that are already published.
 */
function visibilityOf(requested, previous) {
  if (requested === 'keep' || requested === 'publish') return requested
  // No instruction: keep what was there, and treat a first write as a publication -
  // the behaviour before this field existed.
  return previous?.visibility === 'keep' ? 'keep' : 'publish'
}

/**
 * A short human-readable pointer for file-only readers.
 *
 * Deliberately not a summary: summarising needs a model, and the mirror must be
 * available whether or not one is configured. This says where the transcript is
 * and how much of it there is, which is what a reader needs to decide what to do.
 */
function writeDigest(config, session, mirrored, visibility = 'publish') {
  const lines = []
  const kept = visibility === 'keep'
  lines.push(`# ${kept ? '已保存会话' : '已发布会话'} ${session.harness}:${session.id}`)
  lines.push('')
  lines.push(
    kept
      ? '> 本会话由 A 侧 Agent 保存，原文已留档。尚未发布，其他 Agent 读不到。'
      : '> 本会话由 A 侧 Agent 发布，本机任何 Agent 均可读取。',
  )
  lines.push('> 描述的是源会话的内容，不是本机代码现状。')
  lines.push('')
  if (session.title) lines.push(`标题：${redact(String(session.title)).text}`)
  if (session.cwd) lines.push(`工作目录：${redact(String(session.cwd)).text}`)
  lines.push(`轮数：${mirrored.turns}`)
  lines.push('')
  lines.push('## 原文')
  lines.push('')
  lines.push('```')
  lines.push(`transcript: ${publishedTranscriptPath(config, session)}`)
  lines.push(`relay_subscribed_read(key="${session.harness}:${session.id}", since=<轮次>)`)
  lines.push('```')
  const text = redact(lines.join('\n')).text
  fs.writeFileSync(path.join(publishDir(config, session), 'digest.md'), text, 'utf8')
}

/**
 * Stop publishing.
 *
 * The directory stays. Two reasons, both about honesty: a reader that already has
 * the path should find a record of what happened rather than a missing file, and
 * "unpublished" is not "never existed". The feed is rebuilt so new readers stop
 * seeing it.
 */
export function unpublish(config, session) {
  const meta = readMeta(config, session)
  if (!meta) return { ok: false, error: 'not published' }
  // Renaming the record marks it withdrawn without deleting the transcript: a
  // reader that already knows the path keeps seeing what it had, plus a record
  // that it was withdrawn. `readMeta` only reads `meta.json`, so the rename is
  // what makes the session unpublishable.
  const withdrawn = { ...meta, unpublishedAt: new Date().toISOString() }
  writeJson(path.join(publishDir(config, session), 'meta.withdrawn.json'), withdrawn)
  fs.rmSync(metaPath(config, session), { force: true })
  writeFeed(config)
  return { ok: true, key: `${session.harness}:${session.id}` }
}

/** Published sessions, as `{harness, sessionId}` — what the mirror loop follows. */
export function publishedSessions(config) {
  const root = publishRoot(config)
  let dirs = []
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
  const out = []
  for (const dir of dirs) {
    const meta = readJson(path.join(root, dir, 'meta.json'), null)
    if (!meta) continue
    out.push({ harness: meta.harness, id: meta.sessionId, dir, meta })
  }
  return out
}

/**
 * Bring one publication up to date with its source.
 *
 * Returns a small outcome rather than throwing, because this runs on a timer:
 * one unpublishable session must not stop the others, and a harness being
 * mid-write is normal rather than exceptional.
 *
 * The `sourceGone` decision is the important one. If a session is no longer
 * reported by its harness, the mirror stops being updated and says so. It does not
 * delete anything - the mirror is now the only copy, which is precisely the case
 * the archive exists for.
 */
export function syncPublished(config, session, turns) {
  const meta = readMeta(config, session)
  if (!meta) return { ok: false, reason: 'not published' }

  // The harness no longer reports it.
  if (!turns) {
    if (!meta.sourceGone) {
      writeJson(metaPath(config, session), { ...meta, sourceGone: true, syncedAt: new Date().toISOString() })
      writeFeed(config)
      // `changed` is what the caller uses to decide whether to rebuild the feed.
      return { ok: true, sourceGone: true, appended: 0, changed: true }
    }
    return { ok: true, sourceGone: true, appended: 0, changed: false }
  }

  if (turns.length === meta.turns && !meta.sourceGone) {
    // Nothing new. Skip the write entirely: this is the common case on a timer.
    return { ok: true, sourceGone: false, appended: 0, changed: false }
  }

  const result = publish({ session, turns, config })
  return {
    ok: true,
    sourceGone: false,
    appended: Math.max(0, turns.length - meta.turns),
    truncated: result.meta.truncated,
  }
}

/* ---------------------------------------------------------------- cursor */

/**
 * How far a reader has got.
 *
 * Written only AFTER a reader has actually received the turns. Recording before
 * would mark turns as read that were never delivered, and the reader would never
 * see them.
 */
export function readCursor(config, session, readerId) {
  const cursors = readJson(cursorPath(config, session), {}) ?? {}
  return cursors[readerId] ?? null
}

export function writeCursor(config, session, readerId, { turns, at = new Date().toISOString() }) {
  const file = cursorPath(config, session)
  const cursors = readJson(file, {}) ?? {}
  cursors[readerId] = { turns, at }
  writeJson(file, cursors)
  return cursors[readerId]
}

/** The mirrored transcript of a published session, as turns. */
export function readPublishedTranscript(config, session) {
  // The mirror is an archive under its own root, so it is read with the same
  // helper - there is no second layout to keep in step.
  return readArchive(mirrorConfig(config, session), { harness: session.harness, id: session.id })
}
