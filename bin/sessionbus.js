#!/usr/bin/env node
// sessionbus CLI: doctor / scan / serve.

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadManifests, probeManifest, readSessions, readTurns } from '../src/manifest.js'
import { Store } from '../src/store.js'
import { createServer } from '../src/server.js'
import { loadConfig, summarizerReady } from '../src/config.js'
import { buildPacket } from '../src/packet.js'
import { Summarizer } from '../src/summarizer.js'
import { inject } from '../src/inject.js'
import { writeWiki, readWiki } from '../src/wiki.js'
import { writeArchive, archiveSize } from '../src/archive.js'
import { discoverClients, correlate } from '../src/clients.js'
import { contextRatio } from '../src/schema.js'
import { STATE_LABELS } from '../src/status.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST_DIR = path.join(ROOT, 'manifests')
const { config, file: configFile, loaded: configLoaded } = loadConfig(ROOT)

const [command = 'serve', ...rest] = process.argv.slice(2)

const options = parseArgs(rest)
const port = Number(options.port ?? process.env.SESSIONBUS_PORT ?? 4317)
const host = options.host ?? '127.0.0.1'
const interval = Number(options.interval ?? 5000)

if (command === 'doctor') {
  doctor()
} else if (command === 'scan') {
  await scan({ json: Boolean(options.json), limit: Number(options.limit ?? 20) })
} else if (command === 'handoff') {
  await handoff(options)
} else if (command === 'wiki') {
  await wiki(options)
} else if (command === 'clients') {
  await clients(options)
} else if (command === 'serve') {
  serve()
} else {
  console.error(`unknown command: ${command}`)
  usage()
  process.exit(1)
}

function doctor() {
  const manifests = loadManifests(MANIFEST_DIR)
  console.log(`manifests: ${manifests.length}\n`)
  for (const manifest of manifests) {
    const probe = probeManifest(manifest)
    const mark = probe.ok ? 'OK  ' : 'MISS'
    console.log(`${mark} ${manifest.id.padEnd(10)} ${probe.ok ? `${probe.sessions} sessions` : probe.error}`)
    for (const file of probe.files) console.log(`       ${file}`)
    if (probe.ok && probe.files.length === 0) console.log('       (no files)')
  }
  const missing = manifests.filter((m) => !probeManifest(m).ok)
  console.log(`\n${manifests.length - missing.length}/${manifests.length} harnesses readable`)
}

async function scan({ json, limit }) {
  const manifests = loadManifests(MANIFEST_DIR)
  const all = []
  for (const manifest of manifests) {
    let sessions
    try {
      sessions = readSessions(manifest, { limit })
    } catch (err) {
      console.error(`[${manifest.id}] ${err.message}`)
      continue
    }
    for (const session of sessions) {
      const turns = safeTurns(manifest, session)
      all.push({ manifest, session, turns })
    }
  }
  all.sort((a, b) => (b.session.updatedAt || 0) - (a.session.updatedAt || 0))

  if (json) {
    console.log(
      JSON.stringify(
        all.map(({ session, turns }) => ({ ...session, turnCount: turns.length })),
        null,
        2,
      ),
    )
    return
  }
  if (all.length === 0) {
    console.log('no sessions found')
    return
  }
  for (const { manifest, session, turns } of all.slice(0, limit)) {
    const ratio = contextRatio(session)
    const ratioText = ratio === null ? '' : ` ${Math.round(ratio * 100)}%ctx`
    console.log(
      [
        manifest.id.padEnd(9),
        String(session.id).slice(0, 12).padEnd(13),
        `${turns.length}turns`.padEnd(8),
        (session.model || '-').slice(0, 26).padEnd(27),
        ratioText.padEnd(7),
        (session.title || '').replace(/\s+/g, ' ').slice(0, 48),
      ].join(' '),
    )
  }
  console.log(`\n${all.length} sessions across ${manifests.length} manifests`)

  // Client discovery is part of discovery, not a separate feature: a client can
  // be running and listening while having produced no session we can read.
  // Without this, such a client is invisible to `scan` entirely.
  const store = new Store({ manifestDir: MANIFEST_DIR, config }).init()
  const found = await store.clientsFresh()
  if (store.clientError) {
    console.log(`\nclient discovery unavailable: ${store.clientError}`)
    return
  }
  if (found.length === 0) return

  console.log(`\nagent clients listening: ${found.length}`)
  for (const c of found) {
    const ports = c.ports.join(',')
    const readable = c.readable ? `可读 ${c.sessions} 个会话` : '不可读（无 manifest）'
    console.log(`  ${c.label.padEnd(12)} ${readable.padEnd(18)} :${ports}`)
  }
}

function safeTurns(manifest, session) {
  try {
    return readTurns(manifest, session, { maxTurns: 50 })
  } catch {
    return []
  }
}

function serve() {
  const store = new Store({ manifestDir: MANIFEST_DIR, intervalMs: interval, config }).init()
  const server = createServer(store)
  server.listen(port, host, () => {
    console.log(`sessionbus  http://${host}:${port}`)
    for (const harness of store.harnessStatus()) {
      const mark = harness.ok ? 'OK  ' : 'MISS'
      console.log(`  ${mark} ${harness.id.padEnd(10)} ${harness.ok ? `${harness.sessions} sessions` : harness.error}`)
    }
    if (!configLoaded) {
      console.log('\n  no relay.config.json: handoffs will use the deterministic fallback (no LLM summary)')
      console.log('  copy relay.config.example.json to relay.config.json and add a key to enable summaries')
    } else if (!summarizerReady(config)) {
      console.log('\n  relay.config.json found but no usable API key: handoffs will use the fallback')
    }
    console.log(`\nrefreshing every ${interval}ms. Ctrl+C to stop.`)
  })
  store.start()

  const shutdown = () => {
    store.stop()
    server.close(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

/**
 * Build a handoff packet and deliver it.
 *   sessionbus handoff --key cindy:4610fe50 --target opencode
 */
async function handoff(opts) {
  const key = opts.key
  const target = opts.target || 'opencode'
  if (!key) {
    console.error('handoff needs --key <harness>:<sessionId>. Run `scan` to find one.')
    process.exit(1)
  }

  const store = new Store({ manifestDir: MANIFEST_DIR, config }).init()
  const entry = store.byKey.get(key)
  if (!entry) {
    console.error(`unknown session: ${key}`)
    process.exit(1)
  }

  const { raw, ...session } = entry.session
  // The archive needs every turn, so it reads with no limit. The packet and the
  // summarizer keep the bounded read: they are meant to be small, and feeding a
  // 4000-turn transcript to a model would only waste tokens. Reading twice is
  // deliberate - one shape for fidelity, another for delivery.
  const turns = store.turnsFor(key) || []
  const fullTurns = store.turnsFor(key, { maxTurns: Infinity }) || turns
  const summarizer = new Summarizer(config)

  console.log(`source   ${session.harness} ${session.id}`)
  console.log(`target   ${target}`)
  console.log(`turns    ${turns.length}${fullTurns.length > turns.length ? ` (archiving all ${fullTurns.length})` : ''}`)
  console.log(`summary  ${summarizer.available ? 'LLM' : 'deterministic fallback (no provider configured)'}`)
  console.log('')

  const packet = await buildPacket({
    session,
    turns,
    config,
    summarizer: summarizer.available && !opts['no-summary'] ? summarizer : null,
    target,
    sessions: store.sessions,
    turnCounts: store.turnCounts(),
  })
  console.log(`packet   ${packet.file}`)
  if (packet.fallback && packet.errors.length > 0) {
    console.log(`         fallback reason: ${packet.errors.join('; ')}`)
  }

  if (opts['dry-run']) {
    console.log('\n--dry-run: not injecting. Packet contents:\n')
    console.log(packet.markdown)
    return
  }

  // The wiki is written before injection: it is the delivery channel that
  // works even when the target has no programmatic entry point, so it must not
  // depend on the injection succeeding.
  const wiki = writeWiki({ session, turns, summary: packet.summary, packet, config })
  console.log(`\nwiki     ${wiki.indexFile}`)
  console.log(`         project page ${wiki.projectFile}`)
  if (wiki.redactions > 0) {
    console.log(`         redacted ${wiki.redactions} credential(s): ${wiki.redactedKinds.join(', ')}`)
  }

  // The archive is also written before injection, for a stronger reason: the
  // source session may be compacted or deleted at any moment, and the transcript
  // exists nowhere else. Injection failing is recoverable; losing the transcript
  // is not.
  // The manifest is the only place that knows how this harness names and shards
  // its own blob store, so the archive is handed that declaration rather than
  // guessing a layout per harness.
  const archive = writeArchive({
    session,
    turns: fullTurns,
    config,
    blobStore: entry.manifest?.messages?.attachments?.blobStore ?? null,
  })
  console.log(`\narchive  ${archive.file}`)
  console.log(`         ${archive.turns} turns, ${(archive.bytes / 1024).toFixed(1)} KB`)
  if (archive.blobs.length > 0) {
    console.log(`         ${archive.blobs.length} attachment blob(s) saved`)
  }
  if (archive.redactions > 0) {
    console.log(`         redacted ${archive.redactions} credential(s)`)
  }
  const size = archiveSize(config)
  for (const warning of size.warnings) console.log(`         ⚠ ${warning}`)

  const result = await inject({ target, session, markdown: packet.markdown, config })
  console.log(`\ntier     ${result.tier ?? 'none'}`)
  if (result.ok) {
    console.log(`result   ${result.detail}`)
    if (result.sessionId) console.log(`session  ${result.sessionId}`)
    if (result.nextStep) console.log(`next     ${result.nextStep}`)
  } else {
    console.error(`failed   ${result.detail}`)
    for (const attempt of result.attempted || []) {
      console.error(`         ${attempt.tier}: ${attempt.error}`)
    }
    process.exit(1)
  }
}

/**
 * List running agent clients.
 *   sessionbus clients
 *
 * Complements `doctor`: doctor says which harnesses we can read, this says
 * which clients are running - including ones we cannot read at all.
 */
async function clients(opts) {
  const store = new Store({ manifestDir: MANIFEST_DIR, config }).init()
  const found = await store.clientsFresh()

  if (opts.json) {
    console.log(JSON.stringify({ clients: found, error: store.clientError }, null, 2))
    return
  }

  if (store.clientError) {
    console.error(`client discovery failed: ${store.clientError}`)
    process.exit(1)
  }
  if (found.length === 0) {
    console.log('no agent clients are listening')
    return
  }

  console.log(`agent clients listening: ${found.length}\n`)
  for (const c of found) {
    const readable = c.readable ? `可读 ${c.sessions} 个会话` : '不可读（无 manifest）'
    console.log(`  ${c.label}  v${c.version || '?'}  pid ${c.pid}`)
    console.log(`    ${readable}`)
    for (const p of c.probes || []) {
      const code = p.status === null ? '---' : String(p.status)
      console.log(`    :${String(p.port).padEnd(6)} ${code.padEnd(4)} ${p.note}`)
    }
    console.log('')
  }
}

/**
 * Show the wiki index, so the user can point an agent at it.
 *   sessionbus wiki
 */
async function wiki(opts) {
  const { root, indexFile, index, projects } = readWiki(config)
  if (opts.json) {
    console.log(JSON.stringify({ root, indexFile, projects }, null, 2))
    return
  }
  if (!index) {
    console.log(`no wiki yet at ${root}`)
    console.log('run `sessionbus handoff --key <harness>:<id>` to create one')
    return
  }
  console.log(`wiki     ${root}`)
  console.log(`projects ${projects.length}`)
  console.log(`\nTell the next agent to read ${indexFile} first.\n`)
  console.log(index)
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const [name, inline] = arg.slice(2).split('=')
    if (inline !== undefined) out[name] = inline
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[name] = argv[++i]
    else out[name] = true
  }
  return out
}

function usage() {
  console.log(`sessionbus - session relay across agent harnesses

  sessionbus doctor            which harnesses are readable
  sessionbus scan [--json]     list sessions found on this machine
  sessionbus serve [--port N]  dashboard + JSON API (default ${port})
  sessionbus handoff --key <harness>:<id> [--target opencode] [--dry-run]
  sessionbus wiki [--json]     show the cross-harness wiki index
  sessionbus clients [--json]  running agent clients: ports, versions, HTTP status

Options:
  --port <n>       HTTP port (default 4317)
  --host <addr>    bind address (default 127.0.0.1)
  --interval <ms>  rescan interval (default 5000)
  --limit <n>      max rows in scan output (default 20)
  --no-summary     build the packet without calling an LLM
  --dry-run        print the packet instead of injecting it
`)
}

export { STATE_LABELS }
