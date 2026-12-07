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
        case '/api/handoff':
          return handoff(store, url.searchParams.get('key'), url.searchParams.get('target') || 'opencode')
            .then((result) => send(res, result.ok ? 200 : 500, result))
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
  return req.method === 'POST' && req.url.split('?')[0] === '/api/handoff'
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

  return {
    ok: delivery.ok,
    manual: Boolean(delivery.manual),
    packet: { file: packet.file, summarized: !packet.fallback, errors: packet.errors },
    delivery,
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

function send(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}
