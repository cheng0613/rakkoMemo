// Read-only HTTP API + dashboard. No writes to any harness database.

import { envValue } from './paths.js'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderTurn } from './schema.js'
import { buildPacket } from './packet.js'
import { Summarizer } from './summarizer.js'
import { inject, targetCapabilities } from './inject.js'
import { summarizerReady } from './config.js'
import { projectKey } from './project.js'
import { transferIndex, recordTransfer } from './transfers.js'
import { buildMindmap } from './mindmap.js'
import { compressSession, readCompressed, writeCompressed } from './compress.js'
import { buildProjectBrief, overviewSource } from './aggregate.js'
import { createWarmer, warmAfterTransfer, makeIsWarm } from './warm.js'
import { projectFacts } from './wiki.js'
import { transcriptPath } from './archive.js'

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

export function createServer(store) {
  return http.createServer(async (req, res) => {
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
          return send(res, 200, {
            lastScanAt: store.lastScanAt,
            sessions: store.listWithTail(),
          })
        case '/api/session': {
          const key = url.searchParams.get('key')
          if (!key) return send(res, 400, { error: 'missing key' })
          const detail = store.detail(key)
          if (!detail) return send(res, 404, { error: 'unknown session' })
          return send(res, 200, {
            ...detail,
            transcript: detail.turns.map((turn) => ({
              role: turn.role,
              at: turn.at,
              text: renderTurn(turn),
              parts: turn.parts,
            })),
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
        case '/api/handoff':
          return handoff(store, url.searchParams.get('key'), url.searchParams.get('target') || 'opencode')
            .then((result) => send(res, result.ok ? 200 : 500, result))
            .catch((err) => send(res, 500, { ok: false, error: err.message }))
        case '/api/handoff-batch':
          return readJsonBody(req)
            .then((body) => handoffBatch(store, body))
            .then((result) => send(res, 200, result))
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
}

/** The only endpoints allowed to change anything, and only outside harnesses. */
function isWriteRoute(req) {
  const route = req.url.split('?')[0]
  return req.method === 'POST' && (route === '/api/handoff' || route === '/api/handoff-batch')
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
async function servedCompression(store, entry, summarizer, { rebuild = false } = {}) {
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
    const cached = readCompressed(store.config, session, stat)
    if (cached) return cached
  }

  const turns = store.turnsFor(`${session.harness}:${session.id}`, { maxTurns: Infinity }) || []
  if (turns.length === 0) return null

  const result = await compressSession({ turns, summarizer, config: store.config })
  writeCompressed(store.config, session, result, stat)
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
async function handoff(store, key, target) {
  if (!key) return { ok: false, error: 'missing key' }
  const entry = store.byKey.get(key)
  if (!entry) return { ok: false, error: 'unknown session' }

  const session = publicSession(entry.session)
  const turns = store.turnsFor(key) || []
  const summarizer = new Summarizer(store.config)

  // Same order as the CLI: brief first, then the packet that carries it. The two
  // entry points must produce the same document, or a handoff from the panel
  // would be a different artefact from the same handoff on the command line.
  let projectBrief = null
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
  }

  const packet = await buildPacket({
    session,
    turns,
    config: store.config,
    summarizer: summarizer.available ? summarizer : null,
    target,
    sessions: store.sessions,
    turnCounts: store.turnCounts(),
    projectBrief,
  })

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
        packetFile: packet.file ?? null,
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
  if (delivery.ok) {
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

  return {
    ok: delivery.ok,
    manual: Boolean(delivery.manual),
    packet: { file: packet.file, summarized: !packet.fallback, errors: packet.errors },
    delivery,
    // Flattened for callers that only want the outcome; the nested objects are
    // kept because the dashboard reads them.
    tier: delivery.tier ?? null,
    packetFile: packet.file ?? null,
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
