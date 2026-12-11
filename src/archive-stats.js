// What is actually in the archive: which sessions, how much, and which blobs
// nothing points at any more.
//
// Why this exists. The archive has soft limits that warn and never delete - that
// is deliberate, because "we removed your data to save space" is not recoverable.
// But until now nothing reported what was in it, so "how full is it" had no
// answer beyond the single total from `archiveSize`. Two real sessions came to
// 10 MB with 103 blobs; at that rate the 200 MB warning arrives without the user
// having any picture of where it went.
//
// Two questions this answers that a total cannot:
//
//   - per session: which conversations are actually costing the space
//   - orphan blobs: attachments nothing references any more
//
// The orphan figure matters because blobs are content-addressed and shared. A
// session deleted by hand leaves its blobs behind, and because they are shared,
// the set that is unreferenced can only be found by scanning every archive. That
// scan is the whole reason this is a separate module rather than a tweak to
// `archiveSize`.
//
// Like `sessionView`, everything here is read-only. It stats and reads; it never
// deletes. Reporting an orphan is not permission to remove it.

import fs from 'node:fs'
import path from 'node:path'
import { archiveRoot, blobDir } from './archive.js'

/** Filesystem-safe segment, matching how the archive names things. */
function safeSegment(value) {
  return String(value ?? 'unknown').replace(/[^\w.-]/g, '_').slice(0, 120) || 'unknown'
}

function statOrNull(file) {
  try {
    return fs.statSync(file)
  } catch {
    return null
  }
}

/**
 * One archived session's size and counts.
 *
 * Turn count and title come from the header line, read without parsing the rest:
 * a 4000-turn archive is several megabytes, and listing a few hundred of them
 * must not read all of it to report a number the header already knows.
 */
function sessionStats(config, harness, id) {
  const file = path.join(archiveRoot(config), safeSegment(harness), `${safeSegment(id)}.jsonl`)
  const stat = statOrNull(file)
  if (!stat) return null
  const header = readHeader(file)
  return {
    key: `${harness}:${id}`,
    harness,
    id,
    file,
    bytes: stat.size,
    archivedAt: stat.mtime.toISOString(),
    turns: header?.turns ?? null,
    title: header?.title ?? null,
    cwd: header?.cwd ?? null,
    blobs: header?.blobs ?? null,
  }
}

/** The first line only: it is the session header, and the rest can be huge. */
function readHeader(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(8192)
      const read = fs.readSync(fd, buf, 0, buf.length, 0)
      const first = buf.subarray(0, read).toString('utf8').split('\n')[0]
      const parsed = JSON.parse(first)
      return parsed?.type === 'header' ? parsed : null
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * Every blob an archive references.
 *
 * Read by scanning the JSONL for `"blob":"..."` rather than by loading each line
 * into JSON. A 5 MB transcript is 4000 turns of tool output, and parsing all of
 * them to collect a handful of file names costs seconds per session - which is
 * the difference between a stats command someone runs and one they avoid.
 */
function referencedBlobs(file) {
  const out = new Set()
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return out
  }
  for (const match of text.matchAll(/"blob"\s*:\s*"([^"]+)"/g)) {
    out.add(match[1])
  }
  return out
}

/**
 * A full report over the whole archive.
 *
 * @returns {{
 *   root: string, exists: boolean,
 *   sessions: Array<object>,
 *   totals: {sessions: number, turns: number, transcriptBytes: number,
 *            blobBytes: number, blobCount: number, orphanBytes: number,
 *            orphanCount: number},
 *   orphans: Array<{name: string, bytes: number}>,
 *   warnings: string[],
 * }}
 */
export function archiveReport(config) {
  const root = archiveRoot(config)
  const report = {
    root,
    exists: false,
    sessions: [],
    totals: {
      sessions: 0,
      turns: 0,
      transcriptBytes: 0,
      blobBytes: 0,
      blobCount: 0,
      orphanBytes: 0,
      orphanCount: 0,
    },
    orphans: [],
    warnings: [],
  }
  if (!fs.existsSync(root)) return report
  report.exists = true

  const referenced = new Set()
  let harnesses = []
  try {
    harnesses = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'blobs')
      .map((e) => e.name)
  } catch {
    return report
  }

  for (const harness of harnesses) {
    let files = []
    try {
      files = fs.readdirSync(path.join(root, harness)).filter((f) => f.endsWith('.jsonl'))
    } catch {
      continue
    }
    for (const file of files) {
      const id = file.replace(/\.jsonl$/, '')
      const stats = sessionStats(config, harness, id)
      if (!stats) continue
      for (const blob of referencedBlobs(stats.file)) referenced.add(blob)
      report.sessions.push(stats)
    }
  }

  report.sessions.sort((a, b) => b.bytes - a.bytes)
  report.totals.sessions = report.sessions.length
  report.totals.turns = report.sessions.reduce((n, s) => n + (s.turns ?? 0), 0)
  report.totals.transcriptBytes = report.sessions.reduce((n, s) => n + s.bytes, 0)

  // Blobs, and which of them nothing points at.
  const dir = blobDir(config)
  let blobs = []
  try {
    blobs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile())
  } catch {
    blobs = []
  }
  for (const entry of blobs) {
    const stat = statOrNull(path.join(dir, entry.name))
    if (!stat) continue
    report.totals.blobCount += 1
    report.totals.blobBytes += stat.size
    if (!referenced.has(entry.name)) {
      report.totals.orphanCount += 1
      report.totals.orphanBytes += stat.size
      report.orphans.push({ name: entry.name, bytes: stat.size })
    }
  }
  report.orphans.sort((a, b) => b.bytes - a.bytes)

  // Same soft limits as `archiveSize`, reported once here so a stats run and a
  // handoff do not disagree about whether the archive is over its limits.
  const transcriptLimit = toBytes(config.archive?.softLimitMb ?? 200)
  const blobLimit = toBytes(config.archive?.blobLimitMb ?? 2048)
  if (report.totals.transcriptBytes > transcriptLimit) {
    report.warnings.push(`转录 ${formatMb(report.totals.transcriptBytes)} 超过软上限 ${config.archive?.softLimitMb ?? 200} MB（未自动清理）`)
  }
  if (report.totals.blobBytes > blobLimit) {
    report.warnings.push(`附件 ${formatMb(report.totals.blobBytes)} 超过软上限 ${config.archive?.blobLimitMb ?? 2048} MB（未自动清理）`)
  }
  // Orphans are named but never removed. They are reported because they explain
  // where the blob total went, not as an invitation to delete: an orphan today is
  // a blob whose archive was edited by hand, and deleting it would destroy the
  // only copy of an attachment nobody can currently see is missing.
  if (report.totals.orphanCount > 0) {
    report.warnings.push(
      `${report.totals.orphanCount} 个附件没有任何归档引用（${formatMb(report.totals.orphanBytes)}）——仅报告，不删除`,
    )
  }
  return report
}

function toBytes(mb) {
  const n = Number(mb)
  return Number.isFinite(n) && n > 0 ? n * 1024 * 1024 : Infinity
}

function formatMb(bytes) {
  // Sub-megabyte figures rounded to "0.0 MB" read as nothing. A single small
  // attachment is exactly what a user is looking at when they ask about one.
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 10 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** Human-readable report, for the CLI. */
export function renderArchiveReport(report) {
  const lines = []
  if (!report.exists) {
    lines.push(`归档目录不存在：${report.root}`)
    lines.push('归档在 handoff 时写入，跑一次 handoff 就有了。')
    return lines.join('\n')
  }

  const t = report.totals
  lines.push(`归档 ${report.root}`)
  lines.push(
    `${t.sessions} 个会话 · ${t.turns} 轮 · 转录 ${formatMb(t.transcriptBytes)} · ` +
      `附件 ${t.blobCount} 个 ${formatMb(t.blobBytes)}`,
  )
  for (const warning of report.warnings) lines.push(`⚠ ${warning}`)

  if (report.sessions.length > 0) {
    lines.push('', '最大的会话：')
    for (const s of report.sessions.slice(0, 10)) {
      const title = s.title ? ` ${String(s.title).replace(/\s+/g, ' ').slice(0, 40)}` : ''
      // Not padded: the unit varies by size, so a fixed width would misalign as
      // soon as one session is in KB and another in MB.
      lines.push(`  ${formatMb(s.bytes)}  ${s.turns ?? '?'} 轮  ${s.key}${title}`)
    }
  }
  return lines.join('\n')
}
