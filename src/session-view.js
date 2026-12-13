// One place to answer "where is this session now?".
//
// A session passes through several layers that were built at different times for
// different purposes: the archive holds the verbatim transcript, `compressed/`
// holds the summarised layers, the wiki holds a page distilled from a handoff,
// and `transfers.json` records that it was sent somewhere. Each was written by
// the code that produced it, and none of them knows about the others.
//
// That was fine while the only question was "can I hand this off". It stops
// being fine once the app is a control surface for sessions rather than a
// one-shot relay: "what state is this session in, and what can B read from it"
// is asked about the session, not about any single layer, and answering it by
// reading four files by hand is how the layers silently drift apart.
//
// This module is deliberately READ-ONLY. It composes facts that already exist on
// disk and never writes, compresses, or regenerates anything. A view that could
// mutate the thing it describes would be the fifth source of truth, which is
// exactly what this is trying to avoid.

import fs from 'node:fs'
import path from 'node:path'
import { dataDir } from './paths.js'
import { archiveRoot, transcriptPath, archiveFiles } from './archive.js'
import { compressCacheDir } from './compress.js'
import { wikiRoot, projectSlug } from './wiki.js'
import { transferIndex, listTransfers } from './transfers.js'
import { displayTitle } from './title.js'

/** Filesystem-safe path segment, matching the archive's own scheme. */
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

/* -------------------------------------------------------------- layers */

/**
 * The archive layer: is the verbatim transcript on disk, and how big is it.
 *
 * `turns` comes from the header line rather than a full read. Counting turns by
 * parsing every line would make listing a few hundred sessions read megabytes to
 * answer a question the header already answers.
 */
function archiveLayer(config, session) {
  // A directory of version files, or a single legacy file. `archiveFiles` returns
  // whichever applies, and an empty list means nothing has been archived - which is
  // why this cannot simply stat one path any more: the path is now usually a
  // directory, and `stat` on it succeeds even when it holds no turns.
  const files = archiveFiles(config, session)
  if (files.length === 0) return { present: false, file: transcriptPath(config, session) }
  let bytes = 0
  let newest = null
  for (const file of files) {
    const stat = statOrNull(file)
    if (!stat) continue
    bytes += stat.size
    if (!newest || stat.mtime > newest) newest = stat.mtime
  }
  // The header from whichever file has one - the first, unless a replace file
  // carries a newer description of the same session.
  let header = null
  for (const file of files) {
    const found = readHeader(file)
    if (found) header = found
  }
  return {
    present: true,
    file: files[0],
    files,
    bytes,
    archivedAt: newest ? newest.toISOString() : null,
    turns: header?.turns ?? null,
    title: header?.title ?? null,
    cwd: header?.cwd ?? null,
  }
}

/** First line is the session header; reading it does not require the whole file. */
function readHeader(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      // 8 KB comfortably covers the header; if it does not, the header is
      // malformed and reporting nothing is better than reporting a partial one.
      const buf = Buffer.alloc(8192)
      const read = fs.readSync(fd, buf, 0, buf.length, 0)
      const firstLine = buf.subarray(0, read).toString('utf8').split('\n')[0]
      const parsed = JSON.parse(firstLine)
      return parsed?.type === 'header' ? parsed : null
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * The compression layer: how many summarised layers exist for this session.
 *
 * Only the shape of the cache is reported, not its content. The cache is keyed
 * to the archive it was built from, so a cache that no longer matches is
 * reported as stale rather than as usable - otherwise the view would say
 * "compressed" about a transcript that has since changed.
 */
function compressionLayer(config, session, archive) {
  const file = path.join(compressCacheDir(config), safeSegment(session.harness), `${safeSegment(session.id)}.json`)
  const stat = statOrNull(file)
  if (!stat) return { present: false, stale: false, file }
  let cached
  try {
    cached = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { present: false, stale: false, file, unreadable: true }
  }
  // `compressSession` writes `parts`, one per contiguous turn range, plus an
  // optional `overview`. Reading `chunks` here counted every compression as a
  // single layer, because that key never exists in the cache.
  const parts = Array.isArray(cached.parts) ? cached.parts : []
  const layers = (cached.overview ? 1 : 0) + parts.length
  const boundToArchive = cached.archiveSize !== null && cached.archiveSize !== undefined
  let stale = false
  if (archive.present && boundToArchive) {
    stale = cached.archiveSize !== archive.bytes
  } else if (!archive.present && cached.sourceUpdatedAt && session.updatedAt) {
    stale = cached.sourceUpdatedAt !== session.updatedAt
  }
  return {
    present: true,
    stale,
    file,
    layers,
    compressedAt: cached.compressedAt ?? null,
    compressedBytes: stat.size,
  }
}

/**
 * The wiki layer: does a project page exist, and does it mention this session.
 *
 * The page is searched for the session id rather than a side index, following the
 * rule the wiki itself follows - the rendered page is the record. A side index
 * would let the two disagree, and the page is the one a human edits.
 */
function wikiLayer(config, session) {
  const file = projectPageFile(config, session)
  if (!file) return { present: false, mentionsSession: false, file: null }
  const stat = statOrNull(file)
  if (!stat) return { present: false, mentionsSession: false, file }
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { present: false, mentionsSession: false, file, unreadable: true }
  }
  const id = String(session.id ?? '')
  const mentions = id ? text.includes(id) : false
  return {
    present: true,
    mentionsSession: mentions,
    file,
    bytes: stat.size,
    updatedAt: stat.mtime.toISOString(),
  }
}

/**
 * The project page a session belongs to, resolved by the same slug function the
 * wiki writes with - a view that resolved it differently would report the wrong
 * page, which is the one thing it must not do.
 *
 * `projectSlug` may shell out to git the first time a directory is seen, but it
 * caches per directory, so listing many sessions on one project pays once.
 */
function projectPageFile(config, session) {
  if (!session.cwd) return null
  try {
    return path.join(wikiRoot(config), 'projects', `${projectSlug(session.cwd)}.md`)
  } catch {
    return null
  }
}

/** The transfer layer: has this session been sent, by which tier, to whom. */
function transferLayer(config, session, index) {
  const key = `${session.harness}:${session.id}`
  const latest = index.get(key)
  if (!latest) return { sent: false, latest: null }
  return {
    sent: true,
    latest: {
      target: latest.target ?? null,
      tier: latest.tier ?? null,
      at: latest.at ?? null,
      packetFile: latest.packetFile ?? null,
    },
  }
}

/* ---------------------------------------------------------------- view */

/** Layer names, in the order a session moves through them. */
export const LAYERS = ['archive', 'compressed', 'wiki', 'transferred']

/**
 * Describe one session across every layer.
 *
 * `session` is the normalised record from the store; only `harness`, `id`, `cwd`
 * and `updatedAt` are read, so a partial record is enough.
 */
export function sessionView(session, config, { index = null } = {}) {
  const ledger = index ?? transferIndex(config)
  const archive = archiveLayer(config, session)
  const compressed = compressionLayer(config, session, archive)
  const wiki = wikiLayer(config, session)
  const transferred = transferLayer(config, session, ledger)

  // A stage is the furthest layer that is actually usable, not merely present.
  // A stale compression is not "compressed": the layers describe a transcript
  // that no longer exists.
  let stage = 'source'
  if (archive.present) stage = 'archived'
  if (compressed.present && !compressed.stale) stage = 'compressed'
  if (wiki.present) stage = 'wiki'
  if (transferred.sent) stage = 'transferred'

  // The title a list shows, and whether it is anything anyone wrote.
  //
  // The store has already cleaned it, but `archivedOnly` builds records straight
  // from an archive header and never passes through the store. Cleaning here as
  // well is not redundant: it is what makes the fallback uniform, so a library
  // row and a live row for the same session read the same.
  const shown = displayTitle({
    title: session.title ?? archive.title ?? null,
    cwd: session.cwd ?? archive.cwd ?? null,
    harness: session.harness,
  })

  return {
    key: `${session.harness}:${session.id}`,
    harness: session.harness,
    id: session.id,
    title: shown.title,
    titleRaw: shown.raw,
    titleSource: shown.source,
    titleIsFallback: shown.isFallback,
    cwd: session.cwd ?? archive.cwd ?? null,
    updatedAt: session.updatedAt ?? null,
    stage,
    archive,
    compressed,
    wiki,
    transfer: transferred,
  }
}

/** Every session the caller supplies, described. Reads the ledger once. */
export function sessionViews(sessions, config) {
  const index = transferIndex(config)
  return sessions.map((session) => sessionView(session, config, { index }))
}

/** Totals for a set of views, for the panel header. */
export function summariseViews(views) {
  const count = (predicate) => views.filter(predicate).length
  return {
    total: views.length,
    archived: count((v) => v.archive.present),
    compressed: count((v) => v.compressed.present && !v.compressed.stale),
    wiki: count((v) => v.wiki.present),
    transferred: count((v) => v.transfer.sent),
    bytes: views.reduce((sum, v) => sum + (v.archive.bytes ?? 0) + (v.compressed.compressedBytes ?? 0), 0),
  }
}

/**
 * Sessions that exist in the archive but are not in the caller's list.
 *
 * The store sees sessions the harness still reports. The archive sees every
 * session that was ever handed off, including ones the harness has since deleted
 * or compacted - and those are exactly the ones this app exists to keep. Listing
 * only from the store would hide the most valuable records.
 */
export function archivedOnly(config, knownKeys) {
  const root = archiveRoot(config)
  const out = []
  let harnesses = []
  try {
    harnesses = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return out
  }
  for (const harness of harnesses) {
    if (harness === 'blobs') continue
    let entries = []
    try {
      entries = fs.readdirSync(path.join(root, harness), { withFileTypes: true })
    } catch {
      continue
    }
    // Two layouts, and both have to be listed: a session archived before the change
    // is `<id>.jsonl`, one archived after is `<id>/v0001-….jsonl`. Listing only the
    // files would hide every session archived since, which is the opposite of what
    // this function exists to do - it is the only place that knows about sessions the
    // harness has forgotten.
    for (const entry of entries) {
      const isDir = entry.isDirectory()
      if (!isDir && !entry.name.endsWith('.jsonl')) continue
      const id = isDir ? entry.name : entry.name.replace(/\.jsonl$/, '')
      const key = `${harness}:${id}`
      if (knownKeys.has(key)) continue
      const full = isDir ? path.join(root, harness, id) : path.join(root, harness, entry.name)
      const session = { harness, id }
      const files = isDir ? archiveFiles(config, session) : [full]
      if (files.length === 0) continue
      let header = null
      let newest = null
      for (const file of files) {
        const found = readHeader(file)
        if (found) header = found
        const stat = statOrNull(file)
        if (stat && (!newest || stat.mtime > newest)) newest = stat.mtime
      }
      out.push({
        harness,
        id,
        title: header?.title ?? null,
        cwd: header?.cwd ?? null,
        updatedAt: newest ? newest.toISOString() : null,
      })
    }
  }
  return out
}

/** The slice of `~/.rakko-memo` this view depends on, for the health check. */
export function viewRoots(config) {
  return {
    data: dataDir(config),
    archive: archiveRoot(config),
    compressed: compressCacheDir(config),
    wiki: wikiRoot(config),
  }
}
