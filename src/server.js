// Read-only HTTP API + dashboard. No writes to any harness database.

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

const HERE = path.dirname(fileURLToPath(import.meta.url))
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

  const packet = await buildPacket({
    session,
    turns,
    config: store.config,
    summarizer: summarizer.available ? summarizer : null,
    target,
    sessions: store.sessions,
    turnCounts: store.turnCounts(),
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

function publicSession(session) {
  const { raw, ...rest } = session
  return rest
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
