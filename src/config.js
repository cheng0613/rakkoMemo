// Configuration loading. relay.config.json holds secrets (API keys) and is
// gitignored; relay.config.example.json is the checked-in template.

import { envValue } from './paths.js'
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_CONFIG = {
  summarizer: {
    providers: [],
    maxTranscriptChars: 60000,
    temperature: 0.2,
  },
  packet: {
    dir: '.relay/handoffs',
    recentTurns: 6,
  },
  // The wiki lives outside any project, so it is never committed by accident
  // and never lands in a directory the user did not ask for. Agents reach it
  // by path, so the user has to point them at it.
  wiki: {
    dir: null, // null = <data dir>/wiki
    maxSessionChars: 20000,
  },
  // Full-fidelity archive. Transcripts and attachment blobs are counted
  // separately because they differ by orders of magnitude: a pile of
  // screenshots must not make the transcript warning meaningless.
  // Both limits are soft - they warn and stop. Deleting archives automatically
  // would defeat the point of having one, since the user may not know which
  // sessions matter.
  //
  // There is deliberately no retention/expiry setting. Archives are kept until
  // the user removes them by hand: a knob that silently deletes transcripts on a
  // timer would be a trap, and nothing here is important enough to guess at.
  archive: {
    dir: null, // null = <data dir>/archive
    softLimitMb: 200,
    blobLimitMb: 2048,
  },
  inject: {
    opencode: { enabled: false, bin: 'opencode', port: 4599, startTimeoutMs: 30000, noReply: true },
    claude: { enabled: false, bin: 'claude' },
    codex: { enabled: false, bin: 'codex' },
    file: { enabled: true, clipboard: true },
  },
  // Published sessions: the ones another agent may subscribe to.
  //
  // Separate from `archive` on purpose. The archive holds everything that was ever
  // handed off; `published` holds only what an A-side agent explicitly chose to
  // expose, and the mirror loop polls just those. Conflating them would mean the
  // loop had to watch every session, which is what made the panel slow.
  publish: {
    dir: null, // null = <data dir>/published
    intervalMs: 15000,
  },
  // Used only by `rakko-memo verify`: which MCP server the tested agent is
  // given, and how long each model call may take.
  verify: {
    mcpServer: null, // null = apps/mcp/server.mjs next to this install
    timeoutMs: 240000,
  },
}

export function loadConfig(root) {
  const file = path.join(root, 'relay.config.json')
  const config = structuredClone(DEFAULT_CONFIG)
  let loaded = false

  if (fs.existsSync(file)) {
    let user
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      throw new Error(`relay.config.json is not valid JSON: ${err.message}`)
    }

    for (const section of ['summarizer', 'packet', 'wiki', 'archive', 'inject', 'verify', 'publish']) {
      if (!user[section] || typeof user[section] !== 'object') continue
      for (const [key, value] of Object.entries(user[section])) {
        if (key.startsWith('$')) continue
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          config[section][key] = { ...config[section][key], ...value }
        } else {
          config[section][key] = value
        }
      }
    }
    loaded = true
  }

  // Environment overrides, applied after the file so they win. Useful for
  // pointing the MCP server at a different archive without editing config, and
  // for tests that must not touch the user's real data.
  // Both spellings are accepted: a rename that breaks an existing shell profile
  // or service definition is a rename the user will undo.
  const archiveDir = envValue('ARCHIVE_DIR')
  if (archiveDir) config.archive.dir = archiveDir
  const wikiDir = envValue('WIKI_DIR')
  if (wikiDir) config.wiki.dir = wikiDir

  config.summarizer.providers = (config.summarizer.providers || []).filter(
    (provider) => provider && provider.baseUrl && provider.model,
  )
  return { config, file, loaded }
}

/** True when at least one summarizer provider has a usable key. */
export function summarizerReady(config) {
  return config.summarizer.providers.some(
    (provider) => provider.apiKey && !/^PASTE_|^YOUR_|^<.*>$/.test(provider.apiKey),
  )
}
