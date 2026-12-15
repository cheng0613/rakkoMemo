#!/usr/bin/env node
// sessionbus CLI: doctor / scan / serve.

import { envValue } from '../src/paths.js'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadManifests, probeManifest, readSessions, readTurns } from '../src/manifest.js'
import { Store } from '../src/store.js'
import { createServer } from '../src/server.js'
import { loadConfig, summarizerReady } from '../src/config.js'
import { buildPacket } from '../src/packet.js'
import { Summarizer } from '../src/summarizer.js'
import { inject, resolveBin } from '../src/inject.js'
import { writeWiki, readWiki, projectFacts } from '../src/wiki.js'
import { writeArchive, readArchive, archiveSize, transcriptPath } from '../src/archive.js'
import { archiveReport, renderArchiveReport } from '../src/archive-stats.js'
import { publish, unpublish, buildFeed, publishRoot, feedPath, publishedTranscriptPath } from '../src/publish.js'
import { installMcp, renderInstall, serverEntry } from '../src/mcp-install.js'
import { recordTransfer } from '../src/transfers.js'
import { buildProjectBrief, overviewSource } from '../src/aggregate.js'
import { groupByProject, isAddressPath } from '../src/projects.js'
import { projectKey } from '../src/project.js'
import { archiveFiles } from '../src/archive.js'
import { planAutoDigest, runFreeTier } from '../src/auto-digest.js'
import { displayTitle } from '../src/title.js'
import { createWarmer, warmAfterTransfer, makeIsWarm } from '../src/warm.js'
import { readCompressed, writeCompressed, compressSession, buildOverview, compressCacheDir } from '../src/compress.js'
import { discoverClients, correlate } from '../src/clients.js'
import { contextRatio } from '../src/schema.js'
import { STATE_LABELS } from '../src/status.js'
import {
  chooseProbe,
  renderTable,
  runVerify,
} from '../src/verify.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST_DIR = path.join(ROOT, 'manifests')
const { config, file: configFile, loaded: configLoaded } = loadConfig(ROOT)

const [command = 'serve', ...rest] = process.argv.slice(2)

const options = parseArgs(rest)
const port = Number(options.port ?? envValue('PORT') ?? 4317)
const host = options.host ?? '127.0.0.1'
const interval = Number(options.interval ?? 5000)

if (command === 'doctor') {
  doctor()
} else if (command === 'scan') {
  await scan({ json: Boolean(options.json), limit: Number(options.limit ?? 20) })
} else if (command === 'handoff') {
  await handoff(options)
} else if (command === 'verify') {
  await verify(options)
} else if (command === 'wiki') {
  await wiki(options)
} else if (command === 'digest') {
  await digest(options)
} else if (command === 'overview') {
  await overviewCommand(options)
} else if (command === 'archive') {
  archive(options)
} else if (command === 'publish') {
  await publishCommand(options)
} else if (command === 'unpublish') {
  unpublishCommand(options)
} else if (command === 'published') {
  publishedCommand(options)
} else if (command === 'install-mcp') {
  installMcpCommand(options)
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
    // Same rules as the panel: this command is how a session is found before it
    // is handed off, so a machine preamble here sends the wrong key to the wrong
    // place just as readily as it does in the list.
    const shown = displayTitle(session)
    const title = shown.isFallback ? `${shown.title} (无标题)` : shown.title
    console.log(
      [
        manifest.id.padEnd(9),
        String(session.id).slice(0, 12).padEnd(13),
        `${turns.length}turns`.padEnd(8),
        (session.model || '-').slice(0, 26).padEnd(27),
        ratioText.padEnd(7),
        title.slice(0, 48),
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
  // `sessionLimit` is per manifest, and the default of 200 was silently dropping
  // sessions: measured on this machine, claude has 346 and only 200 were listed - 146
  // sessions, 42% of that harness, invisible to every view built on `store.list()`.
  //
  // A server is the one caller that must not truncate: its whole job is to show
  // everything that exists. The panel and the memory tree both read from here.
  const store = new Store({ manifestDir: MANIFEST_DIR, intervalMs: interval, config, sessionLimit: 5000 }).init()
  const server = createServer(store)
  server.listen(port, host, () => {
    console.log(`sessionbus  http://${host}:${port}`)
    for (const harness of store.harnessStatus()) {
      // A manifest with problems is its own mark. `MISS` means "not installed", which
      // is a fact about the machine; a broken manifest is a fact about this repository,
      // and telling them apart is the whole reason the check exists.
      const mark = harness.problems?.length ? 'BAD ' : harness.ok ? 'OK  ' : 'MISS'
      console.log(`  ${mark} ${harness.id.padEnd(10)} ${harness.ok ? `${harness.sessions} sessions` : harness.error}`)
      for (const problem of harness.problems ?? []) console.log(`           ${problem}`)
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

  // The memory grows without being asked.
  //
  // Free tier only: sessions that already have a compression get their pages written,
  // which costs nothing and takes milliseconds. A model run would spend the user's quota
  // on startup and gets disabled the first time someone notices - and then the memory
  // stops growing again, which is the state this is fixing.
  //
  // Deferred by a few seconds so the window can open first: a startup that waits on 239
  // file reads is a startup that feels broken.
  const autoAfter = Number(options['auto-digest-after'] ?? 5000)
  if (autoAfter >= 0) {
    const timer = setTimeout(() => {
      runFreeTier(planAutoDigest(store, config), {
        writePage: (session) => {
          const cached = readCompressed(config, session, archiveFingerprint(config, session), session.updatedAt ?? null)
          if (!cached) return Promise.resolve()
          return writeCachedPage(store, session, cached)
        },
        onProgress: (session, project) => {
          if (envValue('DEBUG')) console.error(`[auto] ${project.name} ${session.key}`)
        },
      })
        .then(({ done, failed }) => {
          if (done.length > 0 || failed.length > 0) {
            console.log(`\nauto-digest: ${done.length} pages written, ${failed.length} failed`)
            for (const f of failed.slice(0, 3)) console.log(`  ${f.key}: ${f.error}`)
          }
        })
        .catch((err) => console.error(`auto-digest failed: ${err.message}`))
    }, autoAfter)
    timer.unref?.()
  }

  const shutdown = () => {
    store.stop()
    server.close(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

/**
 * Measure whether a handoff preserves access to detail.
 *
 *   sessionbus verify --key cindy:4610fe50 --target claude
 *
 * Builds the packet, then runs three conditions against the same question:
 * a fresh session given the packet and relay tools (B), and a fresh session
 * given nothing (baseline). A is not run: it already holds the answer.
 *
 * The question is about a fact chosen from the archive that the summary does
 * not contain. If B can recover it and the baseline cannot, the packet plus
 * archive is doing its job. Any other outcome means the design is not working
 * or the probe was guessable - both worth knowing, neither worth hiding.
 */
async function verify(opts) {
  const key = opts.key
  if (!key) {
    console.error('usage: sessionbus verify --key <harness>:<id> [--target claude]')
    process.exit(1)
  }

  const store = new Store({ config, manifestDir: MANIFEST_DIR })
  store.init()
  const entry = store.byKey.get(key)
  if (!entry) {
    console.error(`unknown session: ${key}`)
    process.exit(1)
  }

  const { session } = entry
  const turns = store.turnsFor(key) || []
  const summarizer = new Summarizer(config)

  console.log(`source   ${session.harness} ${session.id}`)
  console.log(`turns    ${turns.length}`)
  console.log('')

  // Step 1: produce the packet exactly as a real handoff would.
  const packet = await buildPacket({
    session,
    turns,
    config,
    summarizer: summarizer.available ? summarizer : null,
    target: opts.target || 'claude',
    sessions: store.sessions,
    turnCounts: store.turnCounts(),
  })

  // Step 2: archive, so the relay tools have something to find. verify reads the
  // same archive a real handoff would have written.
  writeArchive({
    session,
    turns: store.turnsFor(key, { maxTurns: Infinity }) || turns,
    config,
    blobStore: entry.manifest?.messages?.attachments?.blobStore ?? null,
  })
  const archive = readArchive(config, { harness: session.harness, id: session.id })
  if (!archive) {
    console.error('archive could not be written; verify needs one')
    process.exit(1)
  }

  // Step 3: pick a fact the summary is unlikely to contain.
  const probe = chooseProbe({ archive, summary: packet.summary ?? packet.markdown })
  if (!probe) {
    console.error('no usable probe fact found in the archive')
    process.exit(1)
  }

  console.log(`probe    ${probe.kind} @ turn ${probe.turn} (${probe.why})`)
  console.log(`         ${String(probe.text).slice(0, 100)}`)
  console.log(`packet   ${Buffer.byteLength(packet.markdown)} chars`)
  console.log('')
  console.log('running B (packet + relay tools) and baseline (no handoff)...')
  console.log('')

  const bin = resolveBin(config.inject?.claude?.bin ?? 'claude')
  if (!bin) {
    console.error('claude binary not found; configure inject.claude.bin')
    process.exit(1)
  }

  const result = await runVerify({
    archive,
    packet: packet.markdown,
    probe,
    summarizePacket: packet.summary,
    config,
    bin,
    // Run in this install, not the source session's directory. A harness's own
    // dialogue folder is not a project, and the tool refuses to start outside a
    // repository - which would look like a transfer failure rather than a
    // working-directory problem.
    cwd: ROOT,
    // --timeout is in seconds, because that is what a person types.
    timeoutSeconds: Number(opts.timeout ?? 240),
  })

  if (!result.ok) {
    console.error(result.reason)
    process.exit(1)
  }

  console.log(result.question)
  console.log('')
  console.log(renderTable(result.summary))
  console.log('')
  console.log(`结论  ${result.summary.verdict.reason}`)

  if (opts.verbose) {
    for (const [name, run] of [
      ['B', result.b],
      ['基线', result.baseline],
    ]) {
      console.log('')
      console.log(`--- ${name} 回答 ---`)
      console.log(run.answer || '(空)')
      console.log(`relay 工具: ${run.relay.tools.join(', ') || '未调用'}`)
    }
  }

  process.exit(result.summary.verdict.ok ? 0 : 2)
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

  let archive
  if (!opts['dry-run']) {
    if (!fullTurns.length) throw new Error('未读到会话原文，已停止交接')
    // The archive goes first, and for a stronger reason than injection: the source
    // session may be compacted or deleted at any moment, and the transcript exists
    // nowhere else. Injection failing is recoverable; losing the transcript is not.
    //
    // Writing it before the wiki also lets the compression cache bind to the archive
    // it was built from - a cache with no anchor is one the reader cannot validate.
    // The manifest is the only place that knows how this harness names and shards
    // its own blob store, so the archive is handed that declaration rather than
    // guessing a layout per harness.
    archive = writeArchive({
      session,
      turns: fullTurns,
      config,
      blobStore: entry.manifest?.messages?.attachments?.blobStore ?? null,
    })
    console.log(`\narchive  ${archive.file}`)
    // Says how much was newly written, not the total. Reporting "4034 turns" on an
    // append that wrote 5 of them reads as if the whole session was transcribed
    // again, which is exactly what this stopped doing.
    const wrote = archive.rewritten
      ? `${archive.turns} turns rewritten`
      : archive.appended > 0
        ? `${archive.appended} new turn(s) appended, ${archive.turns} total`
        : `${archive.turns} turns already archived, nothing to write`
    console.log(`         ${wrote}, ${(archive.fileBytes / 1024).toFixed(1)} KB on disk`)
    if (archive.truncated) {
      console.log(`         ⚠ source is shorter than the archive - rewritten as a compacted session`)
    }
    if (archive.blobs.length > 0) {
      console.log(`         ${archive.blobs.length} attachment blob(s) saved`)
    }
    if (archive.redactions > 0) {
      console.log(`         redacted ${archive.redactions} credential(s)`)
    }
    const size = archiveSize(config)
    for (const warning of size.warnings) console.log(`         ⚠ ${warning}`)
  }

  // Build a project brief first: it is what makes this an external memory rather
  // than a summary of one conversation. Slow (it may compress several sessions),
  // and skipped entirely with --no-brief or when there is no model.
  let projectBrief = null
  const wantBrief = summarizer.available && !opts['no-summary'] && !opts['no-brief']
  if (wantBrief) {
    const overviewFor = overviewSource({
      store,
      config,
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
      config,
      model: summarizer.providers?.[0]?.model ?? null,
      // What the overview was made from, so the cache invalidates when it changes.
      // Keyed on the session's own update time, not on the archive file.
      //
      // A handoff rewrites the archive, so an archive mtime changes on every run
      // even when the conversation has not - which made every fingerprint unique
      // and the cache never hit. updatedAt moves when the session does.
      stampFor: (s) => String(s.updatedAt ?? 0),
    })
    if (projectBrief.ok) {
      console.log(`brief    ${projectBrief.sessions.length} 个会话 · ${projectBrief.chars} 字符`)
    } else {
      console.log(`brief    skipped: ${projectBrief.reason}`)
    }
  }

  const packet = await buildPacket({
    session,
    turns,
    config,
    summarizer: summarizer.available && !opts['no-summary'] ? summarizer : null,
    target,
    sessions: store.sessions,
    turnCounts: store.turnCounts(),
    projectBrief,
  })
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
  //
  // A session page is rendered from the compression layers, which are the same
  // layers the project brief was built from. Compressing again here would be a
  // second model run over the same transcript, so they are read from the cache
  // when present and computed once when not.
  let compression = null
  if (summarizer.available && !opts['no-summary']) {
    try {
      let archiveStat = null
      try {
        archiveStat = fs.statSync(archive.file)
      } catch {
        archiveStat = null
      }
      compression = readCompressed(config, session, archiveStat, session.updatedAt ?? null)
      if (!compression) {
        compression = await compressSession({ turns: fullTurns, summarizer, config })
        writeCompressed(config, session, compression, archiveStat, session.updatedAt ?? null)
      }
    } catch (err) {
      // A session page is an addition; failing to build it must not stop the
      // handoff, which is what the user asked for.
      console.log(`session page skipped: ${err.message}`)
      compression = null
    }
  }
  const wiki = writeWiki({ session, turns, summary: packet.summary, packet, config, compression })
  console.log(`\nwiki     ${wiki.indexFile}`)
  console.log(`         project page ${wiki.projectFile}`)
  console.log('packet   ' + wiki.sessionFile)
  if (wiki.sessionPage) console.log(`         session page ${wiki.sessionPage}`)
  if (wiki.redactions > 0) {
    console.log(`         redacted ${wiki.redactions} credential(s): ${wiki.redactedKinds.join(', ')}`)
  }

  const result = await inject({ target, session, markdown: packet.markdown, config })
  // Record the transfer so the batch screen knows this session has been sent,
  // whichever path performed it. A CLI transfer and a panel transfer are the
  // same fact.
  if (result.ok && !opts['dry-run']) {
    recordTransfer(
      {
        sourceKey: key,
        sessionId: session.id,
        harness: session.harness,
        target,
        tier: result.tier ?? null,
        packetFile: wiki.sessionFile,
      },
      config,
    )
  }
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

  // Warm the project's other sessions, after the transfer has been reported.
  //
  // The panel can leave this running in a live process; a CLI cannot - the
  // process exits and the queue would die with it, so the compression would be
  // paid for and thrown away. It is therefore awaited here, but only after the
  // result is printed, and a failure is reported as a note rather than a failure
  // of the transfer, which has already succeeded.
  if (result.ok && !opts['dry-run'] && !opts['no-warm'] && summarizer.available) {
    const overviewFor = overviewSource({
      store,
      config,
      summarizer,
      transcriptPath,
      fs,
      compress: { readCompressed, writeCompressed, compressSession },
    })
    const warmer = createWarmer({ overviewFor })
    const isWarm = makeIsWarm({ config, transcriptPath, fs, compress: { readCompressed, writeCompressed, compressSession } })
    const queued = warmAfterTransfer({
      warmer,
      store,
      session,
      turnCounts: store.turnCounts(),
      isWarm,
    })
    if (queued > 0) {
      console.log(`\nwarm     ${queued} 个会话后台预压缩中（--no-warm 可关闭）…`)
      await warmer.idle()
      const s = warmer.stats()
      console.log(`         done ${s.done} · failed ${s.failed} · skipped ${s.skipped}`)
    }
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

/**
 * Build the project pages nobody ever made, for projects nobody handed off.
 *
 *   sessionbus digest [--project <slug>] [--limit <n>] [--max-turns <n>] [--dry-run]
 *
 * Every page on this machine was written by a handoff, and there have been almost no
 * handoffs - so six pages exist for 47 projects, and the memory is empty while 70M
 * characters of conversation sit on disk. This is the command that closes that gap
 * without waiting for anyone to change a habit.
 *
 * Deliberately bounded, because it spends model calls:
 *
 *   --limit          how many sessions to process (default 40)
 *   --max-turns      cap the transcript read per session (default 400)
 *
 * Measured before writing this: 70.1M characters across 580 sessions is about 1,163
 * model calls, roughly 1.6 hours. The largest 10 projects hold 97% of the characters,
 * so working outward from the biggest is the cheapest way to find out whether the
 * result is worth the rest.
 *
 * Resumable by construction: a session whose compression cache is still valid is
 * skipped, so re-running continues rather than repeating.
 */
/**
 * Write one session's page from a compression that already exists.
 *
 * Shared by `digest` and the automatic free tier, because they must produce the same
 * page: a project written by one and then the other would otherwise differ in ways
 * nobody could explain.
 *
 * No model call. The compression is the input.
 */
async function writeCachedPage(store, session, cached, { maxTurns = 400 } = {}) {
  const turns = store.turnsFor(session.key, { maxTurns }) || []
  const packet = await buildPacket({
    session,
    turns,
    config,
    summarizer: null,
    target: 'digest',
    sessions: store.sessions,
    turnCounts: new Map(),
  })
  writeWiki({
    session,
    turns,
    summary: flattenOverview(cached),
    packet: { ...packet, markdown: null },
    config,
    compression: { ...cached, compressedAt: cached.compressedAt ?? null },
  })
}

/**
 * Fill in the overview for compressions that have parts but no join.
 *
 * This is the cheap half of `digest`. The expensive half - chunking and summarising a
 * whole transcript - has already run; what failed is the single call that joins the
 * parts. Measured on `cadence`: 11 parts, 340 turns, and `overview: empty response`, so
 * a complete compression was missing the only section that lists what is unfinished.
 *
 * Recompressing to fix that would spend eleven model calls to replace one. This spends
 * one, and it is the only way to get `## 未完成` onto a page whose session was already
 * digested.
 */
async function overviewCommand(options = {}) {
  const summarizer = new Summarizer(config)
  if (!summarizer.available) {
    console.error('no summarizer provider configured; nothing can be rebuilt')
    process.exitCode = 1
    return
  }

  const root = compressCacheDir(config)
  const files = []
  for (const harness of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, harness)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) files.push({ harness, file: path.join(dir, f) })
  }

  const only = options.harness ? String(options.harness) : null
  const limit = Number(options.limit ?? Infinity)
  let filled = 0
  let skipped = 0
  let failed = 0
  const started = Date.now()

  for (const { harness, file } of files) {
    if (only && harness !== only) continue
    if (filled >= limit) break
    let cached
    try {
      cached = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      failed += 1
      continue
    }
    if (cached.overview) {
      skipped += 1
      continue
    }
    if ((cached.parts ?? []).length < 2) {
      skipped += 1
      continue
    }
    const id = cached.id ?? path.basename(file, '.json')
    process.stdout.write(`overview  ${harness}:${id}  (${cached.parts.length} parts) ... `)
    const built = await buildOverview(cached.parts, summarizer)
    if (!built.ok) {
      failed += 1
      console.log(`FAILED: ${built.error}`)
      continue
    }
    // Same temp-then-rename rule as writeCompressed: a crash mid-write must not leave a
    // cache that parses and describes nothing.
    const next = { ...cached, overview: built.overview, overviewFilledAt: new Date().toISOString() }
    const tmp = `${file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), 'utf8')
      fs.renameSync(tmp, file)
      filled += 1
      console.log(`ok (${built.overview.length} chars)`)
    } catch (err) {
      failed += 1
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* nothing to clean */
      }
      console.log(`FAILED to write: ${err.message}`)
    }
  }

  const minutes = ((Date.now() - started) / 60000).toFixed(1)
  console.log('')
  console.log(`filled    ${filled}`)
  console.log(`skipped   ${skipped} (already had an overview)`)
  console.log(`failed    ${failed}`)
  console.log(`elapsed   ${minutes} min`)
  if (filled > 0) {
    console.log('')
    console.log('Pages still hold their old summary until rewritten. Run `rakko-memo digest`,')
    console.log('or let the live layer rewrite them.')
  }
}

async function digest(opts) {
  const store = new Store({ manifestDir: MANIFEST_DIR, config, sessionLimit: 2000 }).init()
  const projects = groupByProject(store.list())
  const limit = Number(opts.limit ?? 40)
  const maxTurns = Number(opts['max-turns'] ?? 400)
  const only = opts.project ?? null

  // Largest projects first: they hold the characters, and a small project proves
  // nothing about whether this is worth doing for the rest.
  // The group with no project is skipped by default.
  //
  // It holds the most turns on this machine - 75,096 of them - and it is the wrong
  // place to start: 155 sessions whose working directory is a dialogue UUID, holding
  // a LoRA tutorial, a terminal comparison, a BaZi question and a UI refactor. They
  // share a directory shape and nothing else, so the page they would share is a page
  // about nothing. Measured by running it first: nine sessions landed on one page
  // with no common subject.
  //
  // `--include-unassigned` puts it back, for when a reader wants those sessions
  // digested one by one; the per-session pages are still useful on their own.
  const skipUnassigned = !opts['include-unassigned']
  const ordered = projects
    .filter((p) => !only || p.key.includes(only) || p.name.toLowerCase() === String(only).toLowerCase())
    .filter((p) => !skipUnassigned || p.key !== 'unknown')
    .sort((a, b) => b.turns - a.turns)

  if (ordered.length === 0) {
    console.log(`no project matches ${only}`)
    return
  }

  const summarizer = new Summarizer(config)
  const available = summarizer.available
  console.log(`projects  ${ordered.length}${only ? ` (matching ${only})` : ''}`)
  console.log(`model     ${available ? 'available' : 'NOT configured - pages will have no overview'}`)
  console.log(`budget    ${limit} sessions, ${maxTurns} turns each`)
  if (skipUnassigned) console.log('skipping  the group with no project (--include-unassigned to include it)')
  console.log('')

  let done = 0
  let skipped = 0
  let failed = 0
  let turnsRead = 0
  const started = Date.now()

  for (const project of ordered) {
    if (done >= limit) break
    // Sessions that are worth a page, newest first: an empty session summarises to
    // nothing and would spend a model call to say so.
    // Largest first.
    //
    // The page's title and summary belong to the biggest session that has been
    // digested, not the newest - `renderProjectPage` enforces that by refusing to let
    // a smaller session replace them. Sorting this way means the first write is
    // already the right one, so a partial run leaves a page described correctly
    // rather than described by whatever happened to be last.
    //
    // Before this the order was "most recently updated", and on `rakko-agent` that
    // meant a 49-session codebase whose page was titled after the session where the
    // user typed `只说两个字：你好`.
    const sessions = store
      .list()
      .filter((s) => projectKeyOf(s.cwd) === project.key && (s.turnCount ?? 0) > 0)
      .sort((a, b) => (b.turnCount ?? 0) - (a.turnCount ?? 0))

    if (sessions.length === 0) continue
    console.log(`\n== ${project.name}  (${sessions.length} non-empty sessions) ==`)

    for (const session of sessions) {
      if (done >= limit) break
      const key = session.key
      const entry = store.byKey.get(key)
      if (!entry) continue

      // Already compressed and unchanged? Do not spend a model call - but do not skip
      // the session either.
      //
      // Skipping it entirely was wrong in a way that took a measurement to see: the
      // big sessions on this machine were compressed during earlier experiments, so a
      // run reported `skipped 33` and then built a project page from the handful of
      // one-turn sessions that were left. The page for a 49-session codebase described
      // three greetings.
      //
      // The cached compression is exactly what the page needs, so it is reused. The
      // model is skipped; the session is not.
      const stat = archiveFingerprint(config, session)
      const cached = readCompressed(config, session, stat, session.updatedAt ?? null)
      if (cached) {
        skipped += 1
        // Counted against the budget like any other session.
        //
        // Without this, `--limit 1` wrote all 48 sessions and the page was described
        // by whichever was written last - the smallest. The budget was being spent
        // only by sessions that needed a model call, which meant a run with a limit of
        // one did forty-eight sessions' worth of page writes.
        done += 1
        try {
          await writeCachedPage(store, session, cached, { maxTurns })
        } catch (err) {
          failed += 1
          console.log(`  ${key}  cached, page failed: ${err.message}`)
        }
        continue
      }

      if (opts['dry-run']) {
        console.log(`  would digest ${key}  ${session.turnCount} turns`)
        done += 1
        continue
      }

      const turns = store.turnsFor(key, { maxTurns }) || []
      if (turns.length === 0) continue
      turnsRead += turns.length

      const at = Date.now()
      try {
        const compression = await compressSession({ turns, summarizer: available ? summarizer : null, config })
        // The page records when it was made from, and `compressSession` does not carry
        // a timestamp - `writeCompressed` adds one to the stored copy. Set it here so
        // the page and the cache agree about when this snapshot was taken, instead of
        // the page saying `compressed_at: unknown` and looking unfinished.
        if (!compression.compressedAt) compression.compressedAt = new Date().toISOString()
        writeCompressed(config, session, compression, stat, session.updatedAt ?? null)
        // The page also wants a packet for its structure. Built without a summariser
        // on purpose: the narrative already came from `compression`, and asking the
        // model twice for the same session is the cost this command is trying to make
        // deliberate rather than incidental.
        const packet = await buildPacket({
          session,
          turns,
          config,
          summarizer: null,
          target: 'digest',
          sessions: store.sessions,
          turnCounts: new Map(),
        })
        writeWiki({
          session,
          turns,
          summary: flattenOverview(compression),
          packet: { ...packet, markdown: null },
          config,
          compression,
        })
        done += 1
        const secs = ((Date.now() - at) / 1000).toFixed(1)
        console.log(`  ${key}  ${turns.length} turns  ${secs}s  -> ${compression.overview ? 'overview' : 'parts only'}`)
      } catch (err) {
        failed += 1
        console.log(`  ${key}  FAILED: ${err.message}`)
      }
    }
  }

  const minutes = ((Date.now() - started) / 60000).toFixed(1)
  console.log('')
  console.log(`digested  ${done}`)
  console.log(`skipped   ${skipped} (already compressed)`)
  console.log(`failed    ${failed}`)
  console.log(`turns     ${turnsRead}`)
  console.log(`elapsed   ${minutes} min`)
  if (!opts['dry-run']) {
    const { root, projects: written } = readWiki(config)
    console.log(`\nwiki      ${root}`)
    console.log(`projects  ${written.length}`)
    console.log('\nA page records what the session said. Check it against the code before')
    console.log('acting on it - the pages say so themselves.')
  }
}

/**
 * The overview if there is one, else the part summaries joined.
 *
 * Withheld when the parts are not a summary at all. 43 of the 70 compression caches
 * on this machine have an empty overview, and their single part is the model
 * answering an empty transcript:
 *
 *   I don't have a conversation to compress yet — this is the first message in the
 *   session, so there's no prior transcript to summarize.
 *
 * That text was longer than the real summary for the project, so length-based
 * selection picked it and the rakko-agent page was summarised as a refusal.
 */
function flattenOverview(compression) {
  if (compression?.overview) return compression.overview
  const parts = (compression?.parts ?? []).map((p) => p.text).filter(Boolean)
  if (parts.length === 0) return null
  const joined = parts.join('\n')
  // A model saying it has nothing to summarise is not a summary.
  if (/no (?:prior )?transcript to summar|nothing to summarise|我没有.*(?:对话|内容).*(?:压缩|总结)|没有可压缩/i.test(joined)) {
    return null
  }
  return joined
}

/** A session's project key, resolved the same way `groupByProject` does. */
function projectKeyOf(cwd) {
  return isAddressPath(cwd) ? 'unknown' : projectKey(cwd) || 'unknown'
}

/** Size and mtime of a session's archive, summed across its version files. */
function archiveFingerprint(config, session) {
  const files = archiveFiles(config, session)
  if (files.length === 0) return null
  let size = 0
  let mtimeMs = 0
  for (const file of files) {
    try {
      const stat = fs.statSync(file)
      size += stat.size
      if (stat.mtimeMs > mtimeMs) mtimeMs = stat.mtimeMs
    } catch {
      continue
    }
  }
  return { size, mtimeMs }
}

/**
 * Register this MCP server with every agent config found on the machine.
 *   sessionbus install-mcp [--dry-run]
 *
 * Without this, the `relay_*` tools exist and no agent knows it - which looks
 * exactly like the tools being broken, because the agent simply never calls them.
 */
function installMcpCommand(opts) {
  const serverPath = path.join(ROOT, 'apps', 'mcp', 'server.mjs')
  if (!fs.existsSync(serverPath)) {
    console.error(`MCP server not found: ${serverPath}`)
    process.exit(1)
  }
  const entry = serverEntry({ serverPath })
  const dryRun = Boolean(opts['dry-run'])
  const results = installMcp({ entry, dryRun })
  console.log(renderInstall(results, { dryRun }))
  if (!dryRun && results.some((r) => r.action === 'install' || r.action === 'update')) {
    console.log('\n重启对应 Agent 后生效。')
  }
}

/**
 * Publish one session for another agent to subscribe to.
 *   sessionbus publish --key <harness>:<id> [--note 文字]
 *
 * The mirror is written immediately, so the published copy is usable the moment
 * this returns - waiting for the background loop would make the command's success
 * a promise rather than a fact.
 */
async function publishCommand(opts) {
  const key = opts.key
  if (!key || !key.includes(':')) {
    console.error('usage: sessionbus publish --key <harness>:<id> [--note 文字]')
    process.exit(1)
  }
  const store = new Store({ config, manifestDir: MANIFEST_DIR }).init()
  const entry = store.byKey.get(key)
  if (!entry) {
    console.error(`unknown session: ${key}`)
    process.exit(1)
  }
  const session = entry.session
  const turns = store.turnsFor(key, { maxTurns: Infinity }) || []
  if (turns.length === 0) {
    // Publishing an empty session would be a publication that says nothing and
    // looks like it worked.
    console.error(`${key} has no readable turns; nothing to publish`)
    process.exit(1)
  }
  const result = publish({ session, turns, config, note: opts.note ?? null })
  console.log(`published ${key}`)
  console.log(`         ${publishedTranscriptPath(config, session)}`)
  console.log(`         ${turns.length} turns · 本机任何 Agent 可读`)
  if (opts.note) console.log(`         note: ${result.meta.note}`)
}

function unpublishCommand(opts) {
  const key = opts.key
  if (!key || !key.includes(':')) {
    console.error('usage: sessionbus unpublish --key <harness>:<id>')
    process.exit(1)
  }
  const [harness, ...rest] = key.split(':')
  const result = unpublish(config, { harness, id: rest.join(':') })
  if (!result.ok) {
    console.error(`${key}: ${result.error}`)
    process.exit(1)
  }
  console.log(`unpublished ${key}`)
  console.log('         the transcript stays on disk: a reader that already had the path keeps what it had')
}

function publishedCommand(opts) {
  const feed = buildFeed(config)
  if (opts.json) {
    console.log(JSON.stringify(feed, null, 2))
    return
  }
  if (feed.published.length === 0) {
    console.log(`nothing published yet (${publishRoot(config)})`)
    console.log('run `sessionbus publish --key <harness>:<id>` to expose a session')
    return
  }
  console.log(`published ${feed.published.length} session(s) · 本机任何 Agent 可读\n`)
  for (const entry of feed.published) {
    const flags = []
    if (entry.sourceGone) flags.push('源已不存在（镜像为唯一副本）')
    if (entry.truncated) flags.push('源会话被压缩，镜像已重写')
    const suffix = flags.length ? `  [${flags.join(' · ')}]` : ''
    console.log(`  ${entry.key}  ${entry.turns} 轮  ${entry.publishedAt ?? ''}${suffix}`)
    if (entry.title) console.log(`    ${String(entry.title).replace(/\s+/g, ' ').slice(0, 60)}`)
  }
  console.log(`\nfeed: ${feedPath(config)}`)
}

/**
 * Report what is in the archive.
 *   sessionbus archive [--json]
 *
 * Read-only by design: it reports orphans rather than removing them. A command
 * that deletes is a command someone runs once by mistake and cannot undo.
 */
function archive(opts) {
  const report = archiveReport(config)
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(renderArchiveReport(report))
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
  sessionbus archive [--json]  what is in the archive: sizes, turns, orphan blobs
  sessionbus publish --key <harness>:<id> [--note 文字]
  sessionbus unpublish --key <harness>:<id>
  sessionbus published [--json]  sessions an agent may subscribe to
  sessionbus install-mcp [--dry-run]  register the MCP server in every agent config found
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
