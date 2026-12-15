// Read-only HTTP API + dashboard. No writes to any harness database.

import { envValue, dataDir } from './paths.js'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderTurn } from './schema.js'
import { buildPacket, packetOutline } from './packet.js'
import { Summarizer } from './summarizer.js'
import { inject, targetCapabilities } from './inject.js'
import { summarizerReady } from './config.js'
import { projectKey } from './project.js'
import { transferIndex, recordTransfer } from './transfers.js'
import { buildMindmap } from './mindmap.js'
import { treeFor, sessionBlock } from './tree.js'
import { compressSession, readCompressed, writeCompressed } from './compress.js'
import { buildProjectBrief, overviewSource } from './aggregate.js'
import { createWarmer, warmAfterTransfer, makeIsWarm } from './warm.js'
import { projectFacts, writeWiki, writeSelection } from './wiki.js'
import { readProjectPage, listProjectPages } from './project-page.js'
import { readSessionPage } from './session-page.js'
import { transcriptPath, readArchive, writeArchive } from './archive.js'
import { sessionView, sessionViews, summariseViews, archivedOnly } from './session-view.js'
import { archiveReport } from './archive-stats.js'
import { groupByProject } from './projects.js'
import { buildSelection } from './selection.js'
import { publish, unpublish, publishedSessions, publishRoot } from './publish.js'
import { livePages } from './live.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const UI_DIR = path.join(HERE, '..', 'ui')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

export function createServer(store, { live = true } = {}) {
  // The panels reads, the store rescans, and the memory catches up - all on the server
  // that is already running. Without this the wiki only advances when someone runs a
  // command, which on this machine meant it did not advance at all.
  //
  // Opt-out is here for tests that drive the store directly and would see page writes
  // they did not ask for.
  let stopLive = null
  if (live && store?.config && typeof store.on === 'function') {
    stopLive = livePages(store, store.config)
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')

    if (req.method !== 'GET' && !isWriteRoute(req)) {
      return send(res, 405, { error: 'read-only endpoint' })
    }

    try {
      switch (url.pathname) {
        case '/api/health':
          return send(res, 200, {
            ok: true,
            lastScanAt: store.lastScanAt,
            harnesses: store.harnessStatus(),
            summarizer: summarizerReady(store.config),
            targets: targetCapabilities(store.config),
          })
        case '/api/sessions':
          // `cwd` narrows the list to one project's sessions, and adds a preview.
          //
          // Previews are the only thing here that opens a transcript, and opening 580
          // of them takes 2.4s. Scoping to one project makes it 151ms for a screenful
          // and 63ms for the next page - see the notes in `src/preview.js` and
          // `src/projects.js`.
          const cwd = url.searchParams.get('cwd')
          const limit = Number(url.searchParams.get('limit')) || null
          const offset = Number(url.searchParams.get('offset')) || 0
          const all = store.listForList({ cwd })
          // Paged here rather than in SQL: the list is already in memory, and a page
          // is a slice. `total` is reported so the client can say "50 of 84" instead
          // of implying the project ends where the page does.
          const page = limit ? all.slice(offset, offset + limit) : all.slice(offset)
          return send(res, 200, {
            lastScanAt: store.lastScanAt,
            total: all.length,
            offset,
            sessions: page,
          })
        case '/api/session-status': {
          // Status for a set of sessions, computed after the list is already on
          // screen.
          //
          // Split out because it is the one part of a list that reads transcripts:
          // 1840ms for one project of 84 sessions. Sending the list first and this
          // second lets rows appear immediately and gain their badge a moment later,
          // which is a visible delay rather than a frozen window.
          //
          // Accepts `keys` (comma separated) so the client asks for what it drew,
          // not for what exists. An unknown key is skipped rather than failing the
          // batch - one stale row must not cost the reader every other badge.
          const keys = String(url.searchParams.get('keys') || '')
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean)
          if (keys.length === 0) return send(res, 400, { error: 'missing keys' })
          // A cap, because this reads a transcript per key and an unbounded list
          // would let one request block the event loop for seconds.
          const MAX = 60
          const asked = keys.slice(0, MAX)
          const statuses = {}
          for (const key of asked) {
            const entry = store.byKey.get(key)
            if (!entry) continue
            statuses[key] = store.statusFor(entry.session)
          }
          return send(res, 200, { statuses, truncated: keys.length > MAX, asked: asked.length })
        }
        case '/api/projects':
          // Grouping, which costs nothing: one pass over objects already in memory.
          //
          // `pages` is the wiki's own count per project - open items, decisions, the
          // first open item. It reads the page files, so it is only fetched when the
          // project list is asked for, and a project with no page is reported as
          // having none rather than as having zero of everything.
          return send(res, 200, {
            lastScanAt: store.lastScanAt,
            projects: groupByProject(store.list()),
            pages: listProjectPages(store.config),
          })
        case '/api/project': {
          // One project page, parsed for the panel. Read-only: it reads the file the
          // wiki wrote and never calls a model or writes anything.
          const cwd = url.searchParams.get('cwd')
          if (!cwd) return send(res, 400, { error: 'missing cwd' })
          const page = readProjectPage(cwd, store.config)
          // 404 rather than an empty page: "no page has been written for this project"
          // and "the page says nothing" are different answers, and the screen says
          // which one it is.
          if (!page) return send(res, 404, { error: 'no page for this project' })
          return send(res, 200, { page })
        }
        case '/api/session': {
          const key = url.searchParams.get('key')
          if (!key) return send(res, 400, { error: 'missing key' })
          const detail = store.detail(key)
          if (!detail) return send(res, 404, { error: 'unknown session' })
          // The archive is our own copy; the harness database is a read-only
          // mirror of somebody else's. Once a session has been archived, the
          // archived transcript is the one to show: it is complete, redacted,
          // and it is what survives the harness cleaning up or compacting the
          // session. Reading the live database first would mean the panel shows
          // a different (shorter, changing) conversation than the one B reads.
          // Falling back to the live read is still correct for sessions that
          // were never handed off - there is no archive to prefer.
          const archived = readArchiveTurns(store.config, detail)
          const turns = archived ? archived.turns : detail.turns
          return send(res, 200, {
            ...detail,
            // Which copy this is. Not cosmetic: a reader deciding whether to
            // trust the transcript needs to know whether it is the durable one.
            transcriptSource: archived ? 'archive' : 'live',
            archivedTurns: archived ? archived.total : null,
            archivedAt: archived ? archived.archivedAt : null,
            turns,
            transcript: turns.map((turn) => ({
              role: turn.role,
              at: turn.at,
              text: renderTurn(turn),
              parts: turn.parts,
            })),
          })
        }
        case '/api/settings': {
          // Everything the settings screen shows, from what already exists.
          //
          // No new state: the harness probes, target capabilities and summariser
          // check are the same answers `/api/health` gives, and the storage figures
          // come from `archiveReport`, which the CLI has used all along. A settings
          // page that computed its own numbers would be a second opinion about the
          // same facts.
          //
          // Read-only. Changing any of this means editing relay.config.json, which
          // is deliberate: it holds an API key, and a web form writing to it would
          // put a credential behind a click.
          const archive = archiveReport(store.config)
          // Clients live here now rather than behind their own button. A client that
          // is listening but has no manifest is an agent whose sessions are
          // invisible, which is a source problem - the same question the rest of
          // this screen answers.
          if (!store.clientScanAt || Date.now() - store.clientScanAt > 30000) {
            await store.refreshClients()
          }
          return send(res, 200, {
            clients: store.clients || [],
            clientError: store.clientError,
            harnesses: store.harnessStatus(),
            targets: targetCapabilities(store.config),
            summarizer: summarizerReady(store.config),
            // Where the data is, so the reader can find it. `dataDir` resolves the
            // same way the rest of the app does.
            dataDir: dataDir(store.config),
            archive: {
              root: archive.root,
              exists: archive.exists,
              totals: archive.totals,
              warnings: archive.warnings,
            },
          })
        }
        case '/api/clients': {
          // Client discovery shells out to the OS and makes HTTP probes, so it
          // is served on demand rather than on the session poll.
          const clients = await store.clientsFresh()
          return send(res, 200, { clients, error: store.clientError, scannedAt: store.clientScanAt })
        }
        case '/api/refresh':
          // Read-only in the sense that matters: it re-reads, it never writes.
          store.refresh()
          return send(res, 200, { ok: true, lastScanAt: store.lastScanAt })
        case '/api/transfer-candidates':
          return send(res, 200, transferCandidates(store))
        case '/api/session-view': {
          // Where each session stands across archive / compression / wiki / transfer.
          // Read-only by construction: it composes files that already exist and
          // never compresses or writes, so opening the panel cannot change state.
          const key = url.searchParams.get('key')
          if (key) {
            const entry = store.byKey.get(key)
            if (!entry) return send(res, 404, { error: 'unknown session' })
            return send(res, 200, { view: sessionView(publicSession(entry.session), store.config) })
          }
          // `sessionViews` reads the transfer ledger once for the whole list;
          // calling `sessionView` per session would re-read it hundreds of times.
          const views = sessionViews(store.list(), store.config)
          return send(res, 200, { totals: summariseViews(views), views })
        }
        case '/api/library': {
          // Every session this install knows about, live and archived.
          //
          // `/api/session-view` lists only what the harness still reports. That is
          // the wrong list for "show me my sessions": a session the harness has
          // deleted or compacted is exactly the one the archive exists to keep,
          // and it would be invisible here while still being readable.
          const live = store.list()
          const liveKeys = new Set(live.map((s) => `${s.harness}:${s.id}`))
          const orphans = archivedOnly(store.config, liveKeys)
          const views = sessionViews([...live, ...orphans], store.config)

          // Publication state, read once for the whole list.
          //
          // Asking `readMeta` per session would open a file per row - a few hundred
          // stat/open calls to answer a question one directory listing answers.
          const published = new Map(publishedSessions(store.config).map((p) => [`${p.harness}:${p.id}`, p.meta]))

          // An archived session that the harness no longer reports is marked, not
          // silently merged: whether the source is gone changes whether this copy
          // is the only copy.
          for (const view of views) {
            view.live = liveKeys.has(view.key)
            const meta = published.get(view.key) ?? null
            view.published = meta
              ? {
                  turns: meta.turns ?? null,
                  publishedAt: meta.publishedAt ?? null,
                  syncedAt: meta.syncedAt ?? null,
                  sourceGone: Boolean(meta.sourceGone),
                  truncated: Boolean(meta.truncated),
                  note: meta.note ?? null,
                }
              : null
          }

          views.sort((a, b) => {
            const byLive = Number(b.live) - Number(a.live)
            if (byLive !== 0) return byLive
            return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
          })
          return send(res, 200, { totals: summariseViews(views), views })
        }
        case '/api/mindmap': {
          // A map is a second view of the same session the packet describes, so
          // it is built from the packet's own structured data rather than by
          // reading the transcript again. Two readers would drift.
          const key = url.searchParams.get('key')
          const entry = store.byKey.get(key)
          if (!entry) return send(res, 404, { error: 'unknown session' })
          const session = publicSession(entry.session)
          // The packet is built without a model, but compression needs one. They
          // are different jobs: the packet's structural branches are pure data,
          // while the narrative is a model summary. Sharing one instance made the
          // map wait for a summary it never used.
          const summarizer = new Summarizer(store.config)
          // No summariser here on purpose.
          //
          // The map's narrative comes from the compression cache, not from the
          // packet's summary. Passing a summariser made every map request run a
          // fresh LLM summarisation first - 18 seconds on a 400-turn session,
          // every time the view was opened - for a summary the map does not use.
          // The structural branches (plans, attachments, related, code state) do
          // not need a model at all.
          const packet = await buildPacket({
            session,
            turns: store.turnsFor(key) || [],
            config: store.config,
            summarizer: null,
            sessions: store.sessions,
            turnCounts: store.turnCounts(),
          })

          // Compression takes minutes on a long session, so it is served from
          // cache keyed on the archive file. `rebuild=1` recompresses - without
          // an escape hatch a bad result could never be replaced.
          const compression = await servedCompression(store, entry, summarizer, {
            rebuild: url.searchParams.get('rebuild') === '1',
          })
          return send(
            res,
            200,
            buildMindmap({
              session,
              data: { ...packet.data, compression },
              // Project-level knowledge, when this project has a page. Absent
              // page means no branch, not an empty one: the map must not imply
              // a project with no accumulated history when there simply is no
              // page yet.
              wiki: projectFacts(session.cwd, store.config),
            }),
          )
        }
        case '/api/tree/projects':
          // The first screen. `sessions: false` because the full tree is 228.7KB on this
          // machine against 10.5KB for the project layer alone - measured - and a panel
          // drawing 58 project rows has no use for 747 session rows to do it.
          return send(res, 200, treeFor(store, { sessions: false }))
        case '/api/tree/sessions': {
          // The second level, for one project. Unknown project is an empty list rather
          // than a 404: the project list is the caller's own input, and a key that
          // matches nothing is a stale client, not a broken server.
          const project = url.searchParams.get('project')
          if (!project) return send(res, 400, { error: 'missing project' })
          const tree = treeFor(store, { project })
          if (tree.projects.length === 0) return send(res, 200, { project, sessions: [], total: 0 })
          const only = tree.projects[0]
          return send(res, 200, {
            project: only.key,
            name: only.name,
            turns: only.turns,
            sessions: only.children ?? [],
            total: (only.children ?? []).length,
          })
        }
        case '/api/tree/session': {
          // One block of turns, with its messages. `block` defaults to 0 so opening a
          // session does not require knowing the block size.
          const key = url.searchParams.get('key')
          if (!key) return send(res, 400, { error: 'missing key' })
          const block = Number(url.searchParams.get('block') ?? 0)
          const of = url.searchParams.get('blockTurns')
          const out = sessionBlock(store, key, block, {
            // `tools=0` drops tool parts. They are most of a transcript's bulk, and a
            // caller that wants prose should not have to filter it out itself.
            includeTools: url.searchParams.get('tools') !== '0',
            ...(of ? { blockTurns: Number(of) } : {}),
          })
          if (out.error === 'unknown session') return send(res, 404, out)
          // An out-of-range block is a 400 with the valid range, not a 404: the session
          // exists and the caller can fix the request.
          if (out.error) return send(res, 400, out)
          return send(res, 200, out)
        }
        case '/api/session-page': {
          // The page rakko-memo wrote about this session - what a handoff left
          // behind, and what a later reader is meant to start from.
          //
          // It was being generated and never shown: six pages existed on disk and
          // the panel had no way to reach any of them, so the only way to read the
          // thing this tool produces was to open the folder. Read-only, and a
          // missing page is a 404 rather than an empty document - "not written yet"
          // and "written, empty" are different answers.
          const key = url.searchParams.get('key')
          if (!key) return send(res, 400, { error: 'missing key' })
          const entry = store.byKey.get(key)
          if (!entry) return send(res, 404, { error: 'unknown session' })
          const page = readSessionPage(store.config, entry.session)
          if (!page) return send(res, 404, { error: 'no page for this session' })
          return send(res, 200, { file: page.file, text: page.text })
        }
        case '/api/packet-outline': {
          // What a handoff would include, before it is built.
          //
          // Read-only and model-free by construction: it reads the transcript and
          // the project, reports shapes and sizes, and never calls a summarizer or
          // writes a packet. A preview that could spend tokens or leave a file
          // behind would not be safe to open on a click.
          const key = url.searchParams.get('key')
          if (!key) return send(res, 400, { error: 'missing key' })
          const entry = store.byKey.get(key)
          if (!entry) return send(res, 404, { error: 'unknown session' })
          const outline = await packetOutline({
            session: entry.session,
            turns: store.turnsFor(key) || [],
            config: store.config,
            summarizer: summarizerReady(store.config) ? new Summarizer(store.config) : null,
            sessions: store.sessions,
            turnCounts: store.turnCounts(),
            // The read that feeds a packet is bounded; the session may be far
            // longer. Without this the preview understates what it leaves out.
            totalTurns: entry.session.turnCount,
          })
          return send(res, 200, { outline })
        }
        case '/api/handoff':
          // Synchronous, for the CLI-style callers and anything that wants the
          // answer in one request. The panel uses the job endpoints below instead.
          return handoff(store, url.searchParams.get('key'), url.searchParams.get('target') || 'opencode')
            .then((result) => send(res, result.ok ? 200 : 500, result))
            .catch((err) => send(res, 500, { ok: false, error: err.message }))
        case '/api/handoff-job': {
          // Start a handoff and return its id at once.
          //
          // A handoff spends most of its time in a model call. Holding the request
          // open for that gave the panel one long silence, so the work is started
          // here and reported through `/api/job` while it runs.
          // POST, not GET: this starts work. A GET that begins a handoff could be
          // triggered by a prefetch or a browser retry, and starting a model call
          // for free is not something a link should be able to do.
          return readJsonBody(req).then((body) => {
            const key = String(body?.key ?? '')
            const target = String(body?.target ?? 'opencode')
            const fast = Boolean(body?.fast) // Fast mode: skip compression, use recent turns only
            if (!key) return send(res, 400, { error: 'missing key' })
            if (!store.byKey.has(key)) return send(res, 404, { error: 'unknown session' })
            const id = store.jobs.start({ key, target, fast }, (progress) => handoff(store, key, target, progress, fast))
            return send(res, 200, { id })
          })
        }
        case '/api/job': {
          const id = url.searchParams.get('id')
          if (!id) return send(res, 400, { error: 'missing id' })
          const job = store.jobs.get(id)
          // 404 rather than an empty body: a vanished job means the id is wrong or
          // five minutes have passed, and either way the caller should stop waiting.
          if (!job) return send(res, 404, { error: 'unknown job' })
          return send(res, 200, { job })
        }
        case '/api/handoff-batch':
          return readJsonBody(req)
            .then((body) => handoffBatch(store, body))
            .then((result) => send(res, 200, result))
            .catch((err) => send(res, 500, { ok: false, error: err.message }))
        case '/api/publish':
          return readJsonBody(req)
            .then((body) => togglePublished(store, body))
            .then((result) => send(res, result.ok ? 200 : 400, result))
            .catch((err) => send(res, 500, { ok: false, error: err.message }))
        case '/api/send-selection':
          return readJsonBody(req)
            .then((body) => sendSelection(store, body))
            .then((result) => send(res, result.ok ? 200 : 500, result))
            .catch((err) => send(res, 500, { ok: false, error: err.message }))
        default:
          // Vendor modules first: they are ESM files a browser imports by name,
          // not part of the UI bundle.
          if (url.pathname.startsWith('/vendor/')) {
            return serveVendor(url.pathname.slice('/vendor/'.length), res, req)
          }
          return serveStatic(url.pathname, res)
      }
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  })
  // Stop the live listener with the server, so a test that creates one does not leave a
  // timer writing pages into the real wiki after it finishes.
  if (stopLive) server.on('close', stopLive)
  return server
}

/** The only endpoints allowed to change anything, and only outside harnesses. */
function isWriteRoute(req) {
  const route = req.url.split('?')[0]
  return (
    req.method === 'POST' &&
    (route === '/api/handoff' ||
      route === '/api/handoff-job' ||
      route === '/api/handoff-batch' ||
      route === '/api/send-selection' ||
      route === '/api/publish')
  )
}

/**
 * Build one packet per session and deliver each.
 *
 * Deliberately sequential and per-session. Merging N sessions into one summary
 * would discard almost everything: the packet is already a compression, and
 * compressing the compression loses the detail that made each session worth
 * transferring. Cindy's import copies whole transcripts instead, which avoids
 * the problem but gives up on-demand query - so the two approaches are not
 * interchangeable, and the batch screen must not pretend otherwise.
 *
 * A failure in one session does not abort the rest: the user selected several
 * and should get the ones that worked. Each outcome is reported separately so a
 * partial success is visible as a partial success.
 */
/**
 * The archived transcript for a session, in the store's turn shape.
 *
 * The archive stores one JSON line per turn with `role`/`at`/`parts`, which is
 * the same shape the store produces, so archived turns can be handed to the
 * existing renderers without translation. Attachment parts keep their metadata
 * and never carry payload bytes.
 *
 * Returns null when the session was never archived - not an empty result, since
 * "no archive" and "archived but empty" are different facts.
 */
function readArchiveTurns(config, session) {
  let result
  try {
    result = readArchive(config, { harness: session.harness, id: session.id })
  } catch {
    return null
  }
  if (!result) return null
  return {
    turns: result.turns,
    total: result.total,
    archivedAt: result.header?.archivedAt ?? null,
  }
}

/**
 * The compressed layers for a session, from cache when the archive is unchanged.
 *
 * Compressing a 400-turn session costs a couple of minutes of model time. Doing
 * that on every request to draw a map would make the map unusable, so the result
 * is cached against the archive's size and mtime. If the transcript changed, the
 * cache describes a conversation that no longer exists and is discarded.
 *
 * Returns null when there is no archive to compress or no model to compress with.
 * A map without this layer is still a map; a map that pretends to have a
 * narrative it never built is not.
 */
async function servedCompression(store, entry, summarizer, { rebuild = false, fullTurns = null } = {}) {
  if (!summarizer?.available) return null

  const session = publicSession(entry.session)
  let archiveFile = null
  try {
    archiveFile = transcriptPath(store.config, session)
  } catch {
    return null
  }
  let stat = null
  try {
    stat = fs.statSync(archiveFile)
  } catch {
    // No archive means no complete transcript, and compressing the bounded read
    // would produce a narrative over half a conversation.
    return null
  }

  if (!rebuild) {
    const cached = readCompressed(store.config, session, stat, session.updatedAt ?? null)
    if (cached) return cached
  }

  const turns = fullTurns ?? store.turnsFor(`${session.harness}:${session.id}`, { maxTurns: Infinity }) ?? []
  if (turns.length === 0) return null

  const result = await compressSession({ turns, summarizer, config: store.config })
  writeCompressed(store.config, session, result, stat, session.updatedAt ?? null)
  return result
}

export async function handoffBatch(store, body) {
  const keys = Array.isArray(body?.keys) ? body.keys.filter((k) => typeof k === 'string') : []
  const target = typeof body?.target === 'string' ? body.target : 'opencode'
  const skipSent = body?.skipSent !== false

  if (keys.length === 0) return { ok: false, error: 'no sessions selected' }

  const index = transferIndex(store.config)
  const results = []

  for (const key of keys) {
    const entry = store.byKey.get(key)
    if (!entry) {
      results.push({ key, ok: false, skipped: null, error: 'unknown session' })
      continue
    }
    if (skipSent && index.has(key)) {
      const prior = index.get(key)
      results.push({
        key,
        title: entry.session.title || null,
        ok: false,
        skipped: 'already transferred',
        prior,
      })
      continue
    }

    try {
      const result = await handoff(store, key, target)
      // handoff() already records its own transfer; this only collects the
      // outcome for the report.
      results.push({
        key,
        title: entry.session.title || null,
        ok: Boolean(result.ok),
        tier: result.tier ?? null,
        manual: Boolean(result.manual),
        packetFile: result.packetFile ?? null,
        error: result.ok ? null : result.error ?? 'failed',
      })
    } catch (err) {
      results.push({ key, title: entry.session.title || null, ok: false, error: err.message })
    }
  }

  const sent = results.filter((r) => r.ok).length
  const skipped = results.filter((r) => r.skipped).length
  const failed = results.filter((r) => !r.ok && !r.skipped).length
  return { ok: failed === 0, sent, skipped, failed, results }
}

/**
 * Deliver a hand-picked selection as context.
 *
 * Goes through the same `inject` path as a handoff, so "how does it reach the
 * target" has one answer rather than two. What differs is the payload and the
 * follow-up: a packet is a session's full story, while a selection is a few
 * excerpts, so the receiving agent is told explicitly that it is looking at a
 * fragment and where the rest is.
 */
/**
 * Publish or withdraw one session from the panel.
 *
 * Same two operations the CLI and MCP expose, so "publish" has one meaning rather
 * than three that drift. The panel is where a human decides, which is why it needs
 * the audience spelled out in the reply: publishing is broadcast to every agent on
 * this machine, and that is not obvious from a button.
 */
export async function togglePublished(store, body) {
  const key = typeof body?.key === 'string' ? body.key : ''
  // Three actions, and the default is unchanged from when there were two.
  //
  // `keep` stores the transcript without putting it in the feed other agents read.
  // The panel gained a Save button for it, because the MCP tool needs the agent to
  // decide - which means a session the user wants to keep is kept only if the agent
  // remembers to say so. A click here is the user saying it.
  const requested = body?.action
  const action = requested === 'unpublish' ? 'unpublish' : requested === 'keep' ? 'keep' : 'publish'
  const at = key.indexOf(':')
  if (at === -1) return { ok: false, error: 'key must be harness:id' }

  const harness = key.slice(0, at)
  const id = key.slice(at + 1)
  const session = { harness, id }
  const entry = store.byKey.get(key)

  if (action === 'unpublish') {
    const result = unpublish(store.config, session)
    return result.ok
      ? { ok: true, action, key, root: publishRoot(store.config) }
      : { ok: false, error: result.error }
  }

  // Publishing a session the store has forgotten is refused rather than done from
  // an archived stub: the mirror needs a real transcript, and a publication with no
  // turns is one that looks successful and says nothing.
  if (!entry) return { ok: false, error: 'unknown session - only a session this install can still read can be published' }

  const turns = store.turnsFor(key, { maxTurns: Infinity }) || []
  if (turns.length === 0) return { ok: false, error: 'this session has no readable turns' }

  const result = publish({
    session: entry.session,
    turns,
    config: store.config,
    note: typeof body?.note === 'string' && body.note.trim() ? body.note.trim() : null,
    visibility: action === 'keep' ? 'keep' : 'publish',
  })
  return {
    ok: true,
    action,
    key,
    turns: result.meta.turns,
    // `audience` is the sentence the panel shows after the click, so it has to be the
    // true one: keeping a session and telling the user every agent can now read it
    // would undo the point of the click.
    audience: action === 'keep' ? '仅本机存档，其他 Agent 读不到' : result.meta.audience,
    visibility: result.meta.visibility,
    root: publishRoot(store.config),
  }
}

export async function sendSelection(store, body) {
  const picks = Array.isArray(body?.picks) ? body.picks : []
  const note = typeof body?.note === 'string' ? body.note : ''
  const target = typeof body?.target === 'string' && body.target ? body.target : 'opencode'

  if (picks.length === 0) return { ok: false, error: 'nothing selected' }

  const { markdown, count, sources } = buildSelection({ picks, note })
  // Every pick has to name the session it came from, or the excerpt cannot be
  // checked. `buildSelection` drops the ones that do not; if all of them were
  // dropped, there is nothing to send and sending nothing is the honest outcome.
  if (count === 0) return { ok: false, error: 'no usable picks (each needs harness and session)' }

  // The anchor session is the first pick's. The injectors use it for the working
  // directory and the packet placement; a selection can span several sessions,
  // so the first is the one they are told about.
  const first = sources[0]
  const entry = store.byKey.get(`${first.harness}:${first.session}`)
  const session = entry ? publicSession(entry.session) : { harness: first.harness, id: first.session, title: first.title ?? null, cwd: null }

  const packetFile = writeSelection(store.config, markdown)
  const result = await inject({ target, session, markdown, config: store.config })
  return {
    ok: result.ok,
    tier: result.tier ?? null,
    manual: Boolean(result.manual),
    file: result.file ?? null,
    packetFile,
    copied: Boolean(result.copied),
    // What the target actually said back, when it said anything. The receipt shows
    // it because "已注入" and "对方已经接手并回了话" are different claims.
    sessionId: result.sessionId ?? null,
    replied: Boolean(result.replied),
    output: result.output ?? null,
    chars: markdown.length,
    picks: count,
    detail: result.detail ?? null,
    nextStep: result.nextStep ?? null,
    error: result.ok ? null : result.error ?? 'failed',
    // A selection is an event worth recording for the same reason a transfer is:
    // otherwise a later reader cannot tell whether these excerpts were ever sent.
    recorded: recordSelection(store.config, { picks: sources, target, result, packetFile }),
  }
}

/**
 * Append a receipt for a sent selection to the transfer ledger.
 *
 * Written into the same ledger as transfers, and marked `selection: true`, so one
 * question ("what has been sent to which target") keeps one answer. A separate
 * file would eventually disagree with this one about the same session.
 */
function recordSelection(config, { picks, target, result, packetFile }) {
  if (!result.ok) return false
  try {
    const sources = [...new Set(picks.map((p) => `${p.harness}:${p.session}`))]
    for (const sourceKey of sources) {
      const [harness, ...rest] = sourceKey.split(':')
      recordTransfer(
        {
          sourceKey,
          sessionId: rest.join(':'),
          harness,
          target,
          tier: `selection:${result.tier ?? 'unknown'}`,
          packetFile,
        },
        config,
      )
    }
    return true
  } catch {
    // Recording is a convenience; failing to record must not undo a delivery the
    // user asked for and that already happened.
    return false
  }
}

/**
 * Does this title mark a session that is itself the residue of a transfer?
 *
 * Two shapes are seen in real data:
 *
 *   "交接自 cindy: ..."   a session the target harness created to receive a
 *                          packet. One or two turns, nothing of its own.
 *   "---\nsource: ..."     a session that began by pasting a packet into an
 *                          agent that cannot be created programmatically. Its
 *                          first message is the packet's front matter, so the
 *                          auto-title is that front matter. These run to
 *                          12-18 turns, which is why a length rule alone lets
 *                          them through.
 *
 * Both are excluded from the transfer list: sending them again transfers a
 * transfer, and the original session is already in the list.
 */
function isTransferResidue(title) {
  if (!title) return false
  if (/^交接自\s/.test(title)) return true
  return /^-{3,}\s*source:/.test(title)
}

/**
 * Sessions offered for batch transfer, grouped by project.
 *
 * Grouping is by the resolved project key, so a worktree and its repository
 * appear together rather than as two entries of the same name.
 *
 * Two filters are applied, both learned from real data:
 *
 *   noise      sessions with under `minTurns` turns, and relay stubs whose title
 *              begins "交接自". A real project directory held 18 sessions of
 *              which 13 were two-turn probes and one-turn stubs; listing them
 *              buries the five that matter. Cindy's own import screen shows all
 *              of them, so this is where we can do better.
 *   sent       sessions already recorded in the transfer ledger. Skipping them
 *              by default is the point of the receipt, but they are still
 *              returned - flagged - so someone can deliberately re-send.
 *
 * Nothing here decides for the user: the client filters, and both counts are
 * reported so the interface can say why a session is hidden.
 */
export function transferCandidates(store, { minTurns = 8 } = {}) {
  const index = transferIndex(store.config)
  const counts = store.turnCounts()
  const groups = new Map()

  for (const [key, entry] of store.byKey) {
    const session = publicSession(entry.session)
    const turns = counts.get(key) ?? 0
    const cwd = session.cwd || null
    const projectKeyValue = cwd ? projectKey(cwd) : 'unknown'

    const sent = index.get(key) ?? null
    // Noise, learned from a real inventory: short probes, sessions that are
    // themselves a delivered packet, and sessions with no directory to continue
    // in. The last two matter because a relay stub carries the whole packet as
    // its first message, so it passes any simple length test while being pure
    // residue from an earlier transfer.
    const title = String(session.title || '').trim()
    const noise = turns < minTurns || isTransferResidue(title) || !cwd

    if (!groups.has(projectKeyValue)) {
      groups.set(projectKeyValue, {
        key: projectKeyValue,
        // The display path is the literal one; the key is only for grouping.
        label: cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) : '(无工作目录)',
        cwd,
        exists: cwd ? fs.existsSync(cwd) : false,
        harnesses: new Set(),
        items: [],
      })
    }
    const group = groups.get(projectKeyValue)
    group.harnesses.add(session.harness)
    group.items.push({
      key,
      harness: session.harness,
      engine: session.engine || null,
      id: session.id,
      title: session.title || null,
      updatedAt: session.updatedAt || null,
      turns,
      cost: session.cost || null,
      state: session.status?.state ?? null,
      noise,
      sent: sent
        ? { target: sent.target, tier: sent.tier, at: sent.at, packetFile: sent.packetFile }
        : null,
    })
  }

  const out = []
  for (const group of groups.values()) {
    group.items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    out.push({
      ...group,
      harnesses: [...group.harnesses].sort(),
      total: group.items.length,
      // Reported so the interface can explain "已隐藏 N 个" rather than
      // silently showing fewer rows than exist.
      hiddenNoise: group.items.filter((item) => item.noise).length,
      hiddenSent: group.items.filter((item) => item.sent).length,
    })
  }

  out.sort((a, b) => (b.items[0]?.updatedAt ?? 0) - (a.items[0]?.updatedAt ?? 0))
  return { groups: out, scannedAt: store.lastScanAt }
}

/**
 * Build a packet for one session and deliver it to the target harness.
 * Writes only to the project's .relay/ directory (tier C) or to the target
 * harness's own session store via its API (tier A).
 */
/**
 * Run a handoff, reporting each stage as it goes.
 *
 * `progress` is optional: the CLI and the existing callers pass nothing and get
 * the same behaviour as before. The panel passes one, because a minute of silence
 * is indistinguishable from a hung request.
 */
export async function handoff(store, key, target, progress = null, fast = false) {
  if (!key) return { ok: false, error: 'missing key' }
  const entry = store.byKey.get(key)
  if (!entry) return { ok: false, error: 'unknown session' }

  const session = publicSession(entry.session)
  const fullTurns = store.turnsFor(key, { maxTurns: Infinity })
  if (!fullTurns?.length) throw new Error('未读到会话原文，已停止交接')
  writeArchive({
    session, turns: fullTurns, config: store.config,
    blobStore: entry.manifest?.messages?.attachments?.blobStore ?? null,
  })
  const turns = store.turnsFor(key) || fullTurns
  const summarizer = new Summarizer(store.config)

  // Declared here rather than inside the slow branch: the final packet call reads
  // it, and a `let` scoped to the branch would make the non-fast path throw a
  // ReferenceError right after building the brief.
  let projectBrief = null

  // Name the work before it starts, so a slow first stage is not silent.
  if (fast) {
    progress?.stage('packet', '快速打包（原始轮次，无压缩）')
  } else {
    progress?.stage('brief', summarizer.available ? '读取项目其他会话' : '没有可用模型，跳过')

    // Same order as the CLI: brief first, then the packet that carries it. The two
    // entry points must produce the same document, or a handoff from the panel
    // would be a different artefact from the same handoff on the command line.
    if (summarizer.available) {
      const overviewFor = overviewSource({
        store,
        config: store.config,
        summarizer,
        transcriptPath,
        fs,
        compress: { readCompressed, writeCompressed, compressSession },
      })
      projectBrief = await buildProjectBrief({
        source: session,
        sessions: store.sessions,
        turnCounts: store.turnCounts(),
        overviewFor,
        summarizer,
        config: store.config,
        model: summarizer.providers?.[0]?.model ?? null,
        // Keyed on the session's own update time, not on the archive file.
        //
        // A handoff rewrites the archive, so an archive mtime changes on every run
        // even when the conversation has not - which made every fingerprint unique
        // and the cache never hit. updatedAt moves when the session does.
        stampFor: (s) => String(s.updatedAt ?? 0),
      })
      progress?.done('brief', projectBrief?.ok ? `${projectBrief.sessions?.length ?? 0} 个会话` : '没有可用的项目历史')
    } else {
      // Not a failure: without a model the packet is still built, just without a
      // narrative. Saying "skipped" keeps it from looking like something broke.
      progress?.done('brief', '没有可用模型')
    }

    progress?.stage('packet', summarizer.available ? '压缩并抽取上下文' : '按固定格式整理')
  }

  const packet = await buildPacket({
    session,
    turns,
    config: store.config,
    summarizer: !fast && summarizer.available ? summarizer : null,
    target,
    sessions: store.sessions,
    turnCounts: store.turnCounts(),
    projectBrief: fast ? null : projectBrief,
    fast,
  })

  progress?.note('保存交接包和 Wiki 页面')
  let compression = null
  if (!fast && summarizer.available) {
    try {
      compression = await servedCompression(store, entry, summarizer, { fullTurns })
    } catch (err) {
      packet.errors.push('会话页压缩失败: ' + err.message)
    }
  }
  const wiki = writeWiki({ session, turns, summary: packet.summary, packet, config: store.config, compression })
  progress?.done('packet', `${(packet.markdown?.length ?? 0).toLocaleString()} 字符`)
  progress?.stage('deliver', `目标是 ${target}`)

  const delivery = await inject({
    target,
    session,
    markdown: packet.markdown,
    config: store.config,
  })

  // Record a real transfer so the batch screen can skip it later. Only on
  // success: a failed delivery must not make the session look sent.
  if (delivery.ok) {
    recordTransfer(
      {
        sourceKey: key,
        sessionId: session.id,
        harness: session.harness,
        target,
        tier: delivery.tier ?? null,
        packetFile: wiki.sessionFile,
      },
      store.config,
    )
  }

  // Warm the project's other sessions in the background.
  //
  // Not awaited, and after the transfer has already succeeded: the handoff must
  // return at the same speed whether or not warming works, and a warm-up failure
  // must never be reported as a transfer failure. A successful transfer is the
  // only signal that spending model calls on this project is justified.
  if (delivery.ok && !fast) {
    warmAfterTransfer({
      warmer: getWarmer(store),
      store,
      session,
      turnCounts: store.turnCounts(),
      isWarm: makeIsWarm({ config: store.config, transcriptPath, fs, compress: { readCompressed, writeCompressed, compressSession } }),
      log: (event, detail) => {
        if (envValue('DEBUG')) console.error('[warm]', event, JSON.stringify(detail))
      },
    })
  }

  if (delivery.ok) {
    progress?.done('deliver', delivery.manual ? '已复制，需要粘贴一次' : `通过 ${delivery.tier ?? '未知方式'} 送达`)
  } else {
    progress?.fail('deliver', delivery.detail ?? '送达失败')
  }

  return {
    ok: delivery.ok,
    manual: Boolean(delivery.manual),
    packet: { file: wiki.sessionFile, summarized: !packet.fallback, errors: packet.errors },
    delivery,
    // Flattened for callers that only want the outcome; the nested objects are
    // kept because the dashboard reads them.
    tier: delivery.tier ?? null,
    packetFile: wiki.sessionFile,
    error: delivery.ok ? null : delivery.detail ?? 'delivery failed',
  }
}

/** One warming queue per process, created on first use. */
let warmerSingleton = null
function getWarmer(store) {
  if (warmerSingleton) return warmerSingleton
  const summarizer = new Summarizer(store.config)
  if (!summarizer.available) return null
  const overviewFor = overviewSource({
    store,
    config: store.config,
    summarizer,
    transcriptPath,
    fs,
    compress: { readCompressed, writeCompressed, compressSession },
  })
  warmerSingleton = createWarmer({ overviewFor })
  return warmerSingleton
}

function publicSession(session) {
  const { raw, ...rest } = session
  return rest
}

/**
 * Serve a vendor module from node_modules.
 *
 * markmap and d3 are ESM packages that import each other by bare specifier
 * (`from "d3"`), which a browser cannot resolve on its own. Rather than bundle
 * them - a build step this project does not have - the exact files are exposed
 * at /vendor/ and the page declares an import map pointing at them.
 *
 * The allow-list is explicit. Serving arbitrary paths under node_modules would
 * expose every installed package, including ones holding credentials in their
 * fixtures.
 */
const VENDOR_FILES = {
  'markmap-view.js': 'vendor/markmap-view.mjs',
  'markmap-common.js': 'vendor/markmap-common.mjs',
  'markmap-lib.js': 'vendor/markmap-lib.mjs',
  'd3.js': 'vendor/d3.mjs',
}

function serveVendor(name, res, requestUrl) {
  const rel = VENDOR_FILES[name]
  if (!rel) return send(res, 404, { error: 'unknown module' })
  const file = path.join(ROOT, rel)
  if (!fs.existsSync(file)) {
    // vendor/ is generated, not committed. Saying how to build it turns a
    // confusing "the map never appears" into a one-line fix.
    return send(res, 404, {
      error: 'vendor bundle missing; run: npm run bundle-vendor',
      file: rel,
    })
  }

  // Cache on content, not on the path.
  //
  // These files are rebuilt whenever a dependency is upgraded, at the same URL.
  // A plain max-age served a stale bundle after a rebuild, and the browser kept
  // reporting an error the file on disk no longer contained - which looks like
  // the fix not working. The ETag lets a conditional request get a 304 when
  // nothing changed, so caching is still cheap, and it cannot go stale when
  // something did.
  const etag = `"${fs.statSync(file).size.toString(16)}-${fs.statSync(file).mtimeMs.toString(16)}"`
  if (requestUrl && requestUrl.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag })
    return res.end()
  }

  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-cache',
    ETag: etag,
  })
  fs.createReadStream(file).pipe(res)
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const file = path.join(UI_DIR, rel)
  // Refuse to serve anything outside ui/.
  if (!file.startsWith(UI_DIR)) return send(res, 403, { error: 'forbidden' })
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: 'not found' })
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  })
  fs.createReadStream(file).pipe(res)
}

/**
 * Read a JSON request body, with a ceiling.
 *
 * The server binds to localhost, but an unbounded read is still a way to make it
 * allocate without limit. 1 MB is far more than a list of session keys needs.
 */
function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', reject)
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(new Error(`invalid JSON body: ${err.message}`))
      }
    })
  })
}

function send(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}
