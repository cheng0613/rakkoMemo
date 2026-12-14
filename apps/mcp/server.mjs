#!/usr/bin/env node
// rakko-memo MCP server (stdio).
//
// Purpose: give an agent a way to *ask* rakko-memo for context, and give
// sessionbus a way to *request* that the agent do something.
//
// The distinction matters. MCP is a client-server protocol where the agent
// decides which tools to call. A tool does not run unless the model chooses
// to call it, so a tool cannot force context into a conversation. The only
// server-to-client direction that can act on the conversation is
// sampling/createMessage, and only if the client implements it.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// Dynamic import on Windows needs a file:// URL; a bare drive path throws
// ERR_UNSUPPORTED_ESM_URL_SCHEME.
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)
const { loadConfig } = await imp('src/config.js')
const { Store } = await imp('src/store.js')
const { readWiki, wikiRoot } = await imp('src/wiki.js')
const { readSessionPage } = await imp('src/session-page.js')
const { searchArchive, readArchivedTurns } = await imp('src/search.js')
const { archiveRoot, blobPath } = await imp('src/archive.js')
const { archiveFiles } = await imp('src/archive.js')
const { buildFeed, readMeta, publish, unpublish, publishRoot, readPublishedTranscript, readCursor, writeCursor, publishedTranscriptPath } = await imp('src/publish.js')
const { projectKey } = await imp('src/project.js')
const { sessionViews, summariseViews, archivedOnly } = await imp('src/session-view.js')
const { STATE_LABELS } = await imp('src/status.js')

const { config } = loadConfig(ROOT)
const store = new Store({ config, manifestDir: path.join(ROOT, 'manifests') }).init()

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) handle(line)
  }
})

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function handle(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = msg

  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: '2025-06-18',
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: false, listChanged: true },
            logging: {},
          },
          // The server name prefixes every tool (mcp__rakko-memo__relay_search), so
          // it is part of the public surface. scripts/migrate-to-rakko-memo.js
          // updates the MCP config files that refer to the old name.
          serverInfo: { name: 'rakko-memo', version: '1.0.0' },
          instructions:
            'sessionbus records sessions across agent harnesses and keeps a redacted wiki of past work. ' +
            'Call relay_status before starting work to see whether the current session is near its context limit. ' +
            'Call relay_wiki to read prior decisions for this project.',
        })

      case 'notifications/initialized':
        return

      case 'ping':
        return reply(id, {})

      case 'tools/list':
        return reply(id, { tools: TOOLS })

      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === params?.name)
        if (!tool) return fail(id, -32602, `unknown tool: ${params?.name}`)
        const result = await tool.run(params.arguments || {})
        return reply(id, {
          content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
          isError: false,
        })
      }

      case 'resources/list': {
        const wiki = readWiki(config)
        const resources = [
          {
            uri: 'sessionbus://wiki/index',
            name: 'rakko-memo wiki index',
            description: 'Cross-harness index of projects worked on in past sessions.',
            mimeType: 'text/markdown',
          },
          ...wiki.projects.map((p) => ({
            uri: `sessionbus://wiki/project/${p.slug}`,
            name: `project ${p.slug}`,
            description: `Decisions and state for ${p.slug}`,
            mimeType: 'text/markdown',
          })),
        ]
        return reply(id, { resources })
      }

      case 'resources/read': {
        const uri = params?.uri || ''
        const text = readResource(uri)
        if (text === null) return fail(id, -32602, `no such resource: ${uri}`)
        return reply(id, { contents: [{ uri, mimeType: 'text/markdown', text }] })
      }

      case 'logging/setLevel':
        return reply(id, {})

      default:
        if (id !== undefined) return fail(id, -32601, `method not found: ${method}`)
    }
  } catch (err) {
    if (id !== undefined) return fail(id, -32603, err.message)
  }
}

function readResource(uri) {
  const wiki = readWiki(config)
  if (uri === 'sessionbus://wiki/index') return wiki.index ?? '(wiki empty)'
  const m = uri.match(/^sessionbus:\/\/wiki\/project\/(.+)$/)
  if (m) {
    const file = path.join(wiki.root, 'projects', `${m[1]}.md`)
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8')
  }
  return null
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'relay_status',
    description:
      'Report the context usage and health of this session, and whether a handoff is advisable. ' +
      'Call this before starting a long task, and whenever a command fails for no clear reason.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    async run() {
      const list = store.list()
      return {
        sessions: list.length,
        note: 'sessionbus reads sessions from disk. Use relay_wiki for prior project context.',
        states: Object.fromEntries(list.map((s) => [s.key, STATE_LABELS?.[s.status?.state] ?? s.status?.state])),
      }
    },
  },
  {
    name: 'relay_wiki',
    description:
      'Read the wiki: what has already been decided on this project, what is unfinished, and per-session detail. ' +
      'Two kinds of page exist. A project page accumulates decisions across every session on the project; ' +
      'a session page holds one conversation\'s compression, each section naming the turns it came from. ' +
      'Call this at the start of a session to avoid re-deciding things or repeating failed approaches. ' +
      'Read a section rather than the whole page when you only need one thing.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug. Omit to read the index.' },
        session: {
          type: 'string',
          description:
            'Session key as harness:id. Reads that session\'s own page instead of the project page. ' +
            'Use this when the project page points at a session and you need its detail.',
        },
        budget: {
          type: 'number',
          description:
            'How many sessions may be compressed to build a page when none exists. ' +
            'Default 1. Pass 0 to spend nothing and just learn that the page is missing. ' +
            'Compressing a large session takes minutes.',
        },
        section: {
          type: 'string',
          description:
            'Return only this `## heading` section of the page, without the rest. ' +
            'A whole project page can be tens of KB; asking for `未完成` when that is all you need ' +
            'leaves context for the work itself.',
        },
      },
      required: [],
    },
    async run(args) {
      const wiki = readWiki(config)

      if (args.session) {
        const raw = String(args.session)
        const at = raw.indexOf(':')
        if (at === -1) return `not a session key: ${raw} (expected harness:id)`
        const page = readSessionPage(config, { harness: raw.slice(0, at), id: raw.slice(at + 1) })
        if (!page) {
          return (
            `no session page for ${raw}.\n` +
            `Session pages are written when a session is compressed (on handoff). ` +
            `Read the original instead with relay_archive(harness=..., session=...).`
          )
        }
        const text = pickSection(page.text, args.section)
        return `${page.file}\n\n${text}`
      }

      if (!args.project) return wiki.index ?? `(no wiki yet at ${wikiRoot(config)})`
      const file = path.join(wiki.root, 'projects', `${args.project}.md`)
      if (fs.existsSync(file)) {
        const page = fs.readFileSync(file, 'utf8')
        return `${file}\n\n${pickSection(page, args.section)}`
      }

      // No page yet. Rather than saying so, build one - if a summarizer is configured
      // and the caller did not ask us not to spend anything.
      //
      // This is what makes the memory a memory instead of a folder of files someone has
      // to remember to fill: an agent asking about a project it has never seen is the
      // exact moment the page is worth writing, and it is the only moment that can be
      // justified as spending the user's tokens.
      const { ensureProjectPage, pageFromCache } = await imp('src/on-demand.js')
      const { Summarizer } = await imp('src/summarizer.js')
      const summarizer = new Summarizer(config)
      const budget = args.budget ?? (summarizer.available ? 1 : 0)

      // Compressions that already exist cost nothing to render. Checked before asking for
      // a budget: a project compressed by an earlier handoff has a page one write away,
      // and telling the agent to pay for it would be wrong.
      const free = await pageFromCache(store, config, args.project)
      if (free.ok && fs.existsSync(file)) {
        const page = fs.readFileSync(file, 'utf8')
        return `${file}\n\n${pickSection(page, args.section)}`
      }

      if (!summarizer.available) {
        return (
          `no page for project "${args.project}", and no summarizer is configured so one cannot be written.\n` +
          `Index:\n\n${wiki.index ?? '(empty)'}`
        )
      }
      if (budget === 0) {
        return (
          `no page for project "${args.project}" yet, and no compression on disk to build one from.\n` +
          `Call relay_wiki again with budget=1 to compress it now.\n` +
          `Index:\n\n${wiki.index ?? '(empty)'}`
        )
      }

      const built = await ensureProjectPage(store, config, summarizer, args.project, { budget })
      if (!built.ok) {
        return `could not build a page for "${args.project}": ${built.reason}. Index:\n\n${wiki.index ?? '(empty)'}`
      }
      if (!fs.existsSync(file)) {
        return (
          `compressed ${built.compressedNow.length} session(s) for "${args.project}" but no page was written ` +
          `(${built.reason ?? 'the largest session produced no summary'}). Index:\n\n${wiki.index ?? '(empty)'}`
        )
      }
      const page = fs.readFileSync(file, 'utf8')
      const cost = built.compressedNow.length
        ? `\n\n> 本页刚刚生成：压缩了 ${built.compressedNow.length} 个会话` +
          `${built.remaining > 0 ? `，还有 ${built.remaining} 个未压缩（再调一次 relay_wiki 可继续）` : ''}。`
        : ''
      return `${file}${cost}\n\n${pickSection(page, args.section)}`
    },
  },
  {
    name: 'relay_note',
    description:
      'Record a decision or an unfinished item into the sessionbus wiki for this project, so a later session in any agent can pick it up. ' +
      'Use this when a decision is made or when work is left incomplete. Values are redacted before being written.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug from the wiki index.' },
        kind: { type: 'string', enum: ['decision', 'pending', 'problem'], description: 'What kind of note this is.' },
        text: { type: 'string', description: 'The decision, pending item or problem, in one sentence.' },
      },
      required: ['project', 'kind', 'text'],
    },
    async run(args) {
      const { redact } = await imp('src/redact.js')
      const wiki = readWiki(config)
      const file = path.join(wiki.root, 'projects', `${args.project}.md`)

      const { text: safe, hits } = redact(String(args.text ?? ''))
      const heading = { decision: '已定决策', pending: '未完成', problem: '已知问题' }[args.kind]
      if (!heading) return `unknown kind: ${args.kind}`

      // A note can create the page it lands on.
      //
      // It used to return "no page for project, create it with a handoff first" - which made
      // the only write path depend on the handoff path, and the handoff path is the one that
      // needs a session to hand off. An agent that had just made a decision, with no session
      // to hand off, could not record it. That is the reason `relay_note` was never used:
      // the memory layer's front door had a lock on it, and the key was a different feature.
      //
      // The page is written in the same shape `writeWiki` produces, so the two writers are
      // interchangeable and a later digest merges into it rather than replacing it.
      if (!fs.existsSync(file)) {
        const now = new Date().toISOString()
        const header = [
          '---',
          `project: ${args.project}`,
          `slug: ${args.project}`,
          `updated: ${now}`,
          'source_harness: manual',
          'source_session: note',
          'page_turns: 0',
          '---',
          '',
          `# ${args.project}`,
          '',
          '> 本页由 agent 通过 relay_note 写入，未经压缩或摘要。',
          '> 记的是当时定下的事，不是代码现状；具体值以代码为准。',
          '',
        ].join('\n')
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, header, 'utf8')
      }

      let page = fs.readFileSync(file, 'utf8')
      const line = `- ${safe}`
      const idx = page.indexOf(`## ${heading}`)
      if (idx === -1) {
        page = `${page.trimEnd()}\n\n## ${heading}\n\n${line}\n`
      } else {
        const after = page.slice(idx + `## ${heading}`.length)
        const nextHeading = after.search(/\n## /)
        if (nextHeading === -1) {
          page = `${page.trimEnd()}\n${line}\n`
        } else {
          const cut = idx + `## ${heading}`.length + nextHeading
          page = `${page.slice(0, cut).trimEnd()}\n${line}\n${page.slice(cut)}`
        }
      }
      fs.writeFileSync(file, page, 'utf8')
      const { writeIndex } = await imp('src/wiki.js')
      writeIndex(wiki.root)
      const n = hits.reduce((s, h) => s + h.count, 0)
      return `recorded under ${heading}${n ? ` (redacted ${n} credential(s))` : ''}`
    },
  },
  {
    name: 'relay_search',
    description:
      'Search the whole memory: project pages, session pages, compressions, and archived transcripts. ' +
      'Use this when you half-remember something - a decision, a phrase, a file name - and do not know which project page holds it. ' +
      'Results are labelled by layer: a project-page hit is a conclusion merged across sessions; an archive hit is the words actually typed. ' +
      'All query terms must appear in the same line or turn. Matching is keyword-based, so synonyms are missed: search the words that were actually used.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to find. Every term must appear in the same line or turn.' },
        harness: { type: 'string', description: 'Restrict to one harness, e.g. "pi", "claude", "cindy".' },
        project: { type: 'string', description: 'Restrict to a project slug, path, or name.' },
        limit: { type: 'number', description: `Maximum matches to return (default ${8}, max ${50}).` },
        layers: {
          type: 'array',
          items: { type: 'string', enum: ['wiki', 'session', 'compressed', 'archive'] },
          description:
            'Which layers to search. Default: all. Pass ["wiki"] for conclusions only, ' +
            'or ["archive"] for the original words only.',
        },
      },
      required: ['query'],
    },
    async run(args) {
      const { searchMemory, renderSearch } = await imp('src/memory-search.js')
      const layered = searchMemory(config, {
        query: args.query,
        harness: args.harness,
        project: args.project,
        layers: args.layers,
        limit: args.limit,
      })
      if (layered.error) return 'search needs a non-empty query.'
      return renderSearch(layered)
    },
  },
  {
    // Kept because the old name is in agents' history, and because a caller that wants
    // only the original words should have a way to say so without guessing the layers.
    name: 'relay_search_archive',
    description:
      'Search only the archived original transcripts. Equal to relay_search with layers=["archive"], ' +
      'and the right tool when you need the exact words rather than a summary. All terms must appear in the same turn.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to find. Every term must appear in the same turn.' },
        harness: { type: 'string', description: 'Restrict to one harness.' },
        project: { type: 'string', description: 'Restrict to sessions mentioning this path or name.' },
        limit: { type: 'number', description: 'Maximum fragments to return (default 8, max 50).' },
      },
      required: ['query'],
    },
    async run(args) {
      const result = searchArchive(config, {
        query: args.query,
        harness: args.harness,
        project: args.project,
        limit: args.limit,
      })
      if (result.error) return `search needs a non-empty query.`
      if (result.matches.length === 0) {
        return (
          `No turn contains all of: ${result.terms.join(', ')}\n` +
          `(scanned ${result.scanned} turns). ` +
          'Keyword search is literal - try fewer terms, or the exact words used at the time.'
        )
      }
      const lines = result.matches.map((m) => {
        const where = `${m.harness}/${m.session} turn ${m.turn}`
        const extra = m.attachments.length ? `\n    attachments: ${m.attachments.join(', ')}` : ''
        return `- ${where} (${m.role})\n    ${m.snippet}${extra}`
      })
      const more = result.truncated ? `\n\n(More matches exist. Narrow the query or raise limit.)` : ''
      return (
        `${result.matches.length} match(es) for ${result.terms.join(' + ')} in ${result.scanned} turns:\n\n` +
        lines.join('\n\n') +
        `\n\nRead one in full with relay_archive(session=..., harness=..., around=<turn>).` +
        more
      )
    },
  },
  {
    name: 'relay_archive',
    description:
      'Read the original, uncompressed transcript of an archived session, optionally a window around one turn. ' +
      'Use this after relay_search found a relevant turn, or when a handoff packet references a session id. ' +
      'Prefer a window over reading everything: a long session can be hundreds of turns. ' +
      'Attachment payloads are not inlined; their blob paths are given instead.',
    inputSchema: {
      type: 'object',
      properties: {
        harness: { type: 'string', description: 'Harness the session belongs to, e.g. "pi", "claude".' },
        session: { type: 'string', description: 'Session id, as shown by relay_search or a handoff packet.' },
        around: { type: 'number', description: 'Turn index to centre the window on. Omit to read from the start.' },
        before: { type: 'number', description: 'Turns to include before `around` (default 2).' },
        after: { type: 'number', description: 'Turns to include after `around` (default 2).' },
        limit: { type: 'number', description: 'When `around` is omitted, how many turns to read from the start.' },
      },
      required: ['harness', 'session'],
    },
    async run(args) {
      const result = readArchivedTurns(config, {
        harness: args.harness,
        session: args.session,
        around: Number.isInteger(args.around) ? args.around : undefined,
        before: Number.isInteger(args.before) ? args.before : 2,
        after: Number.isInteger(args.after) ? args.after : 2,
        limit: Number.isInteger(args.limit) ? args.limit : undefined,
      })
      if (!result) {
        return (
          `no archive for ${args.harness}/${args.session}.\n` +
          `Archives are written on handoff and live under ${archiveRoot(config)}.\n` +
          'Check the id with relay_search, or list what exists with relay_archive_list.'
        )
      }

      const body = result.turns.map((turn) => {
        if (turn.unparsable) return `[unparsable line] ${turn.unparsable}`
        const at = turn.at ? ` @ ${new Date(turn.at).toISOString()}` : ''
        const parts = (turn.parts || []).map((p) => renderArchivedPart(p)).filter(Boolean)
        return `### ${turn.role ?? '?'} #${turn.index ?? '?'}${at}\n${parts.join('\n')}`
      })

      const window = result.start === 0 && result.end === result.total
        ? `all ${result.total} turns`
        : `turns ${result.start}-${result.end - 1} of ${result.total}`
      return `${args.harness}/${args.session} (${window})\n\n${body.join('\n\n')}`
    },
  },
  {
    name: 'relay_archive_list',
    description:
      'List which sessions have been archived, with turn counts and attachment names. ' +
      'Use this to discover ids before calling relay_search or relay_archive, since archives only exist for sessions that were handed off.',
    inputSchema: {
      type: 'object',
      properties: {
        harness: { type: 'string', description: 'Restrict to one harness. Omit for all.' },
      },
      required: [],
    },
    async run(args) {
      const root = archiveRoot(config)
      if (!fs.existsSync(root)) return `no archive yet (${root}). Archives are written when a session is handed off.`
      const entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())
      const rows = []
      for (const entry of entries) {
        if (entry.name === 'blobs') continue
        if (args.harness && entry.name !== args.harness) continue
        // Both layouts: `<id>.jsonl` from before the change, and `<id>/v0001-…` after.
        //
        // Listed through the directory rather than by filtering `.jsonl` names, because
        // a session archived since the layout changed has no `.jsonl` directly under
        // the harness - it has a directory. Filtering would report "no archived
        // sessions" for an archive that is full, which is a claim the tool cannot back
        // up.
        for (const dirent of fs.readdirSync(path.join(root, entry.name), { withFileTypes: true })) {
          const name = dirent.name
          const isDir = dirent.isDirectory()
          if (!isDir && !name.endsWith('.jsonl')) continue
          const id = isDir ? name : name.replace(/\.jsonl$/, '')
          const files = archiveFiles(config, { harness: entry.name, id })
          if (files.length === 0) continue
          let turns = 0
          const attachments = []
          let bytes = 0
          for (const full of files) {
            try {
              bytes += fs.statSync(full).size
              const lines = fs.readFileSync(full, 'utf8').split('\n').filter((l) => l.trim())
              for (const line of lines) {
                try {
                  const parsed = JSON.parse(line)
                  // The header is session metadata, not a turn. Counting it would
                  // overstate every session by one.
                  if (parsed?.type === 'header') continue
                  turns += 1
                  for (const p of parsed.parts || []) if (p.kind === 'attachment' && p.name) attachments.push(p.name)
                } catch {
                  /* a bad line must not hide the session */
                }
              }
            } catch {
              continue
            }
          }
          rows.push({ harness: entry.name, session: id, turns, bytes, attachments })
        }
      }
      if (rows.length === 0) return `no archived sessions${args.harness ? ` for harness "${args.harness}"` : ''}.`
      return rows
        .map((r) => {
          const att = r.attachments.length ? `\n    attachments: ${r.attachments.join(', ')}` : ''
          return `- ${r.harness}/${r.session} - ${r.turns} turns, ${(r.bytes / 1024).toFixed(1)} KB${att}`
        })
        .join('\n')
    },
  },
  {
    name: 'relay_session',
    description:
      'Describe one session across every layer it can reach: archived transcript, compression cache, ' +
      'wiki page, and whether it was transferred. ' +
      'Use this before assuming what can be read about a session - it says what actually exists on disk, ' +
      'and which layers are stale. Call it with no arguments to list every session the archive knows about.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Session key as harness:id. Omit to list all known sessions.' },
        harness: { type: 'string', description: 'When listing, restrict to one harness.' },
        missing: {
          type: 'boolean',
          description: 'When listing, only show sessions the live store no longer reports but the archive still holds.',
        },
        touched: {
          type: 'boolean',
          description:
            'When listing, only show sessions that reached the archive, compression or wiki. ' +
            'A machine can hold hundreds of sessions that were never touched, and listing them all wastes the reader\'s context.',
        },
        limit: { type: 'number', description: 'When listing, show at most this many (default 40).' },
      },
      required: [],
    },
    async run(args) {
      // A single session: describe it even if the store has forgotten it, since
      // an archived session outliving its harness record is the normal case this
      // exists to surface.
      if (args.key) {
        const [harness, ...rest] = String(args.key).split(':')
        const id = rest.join(':')
        if (!harness || !id) return `not a session key: ${args.key} (expected harness:id)`
        const known = store.list().find((s) => s.harness === harness && s.id === id)
        const session = known ?? archivedOnly(config, new Set([`${harness}:${id}`])).find((s) => s.id === id)
        if (!session) return `no session ${args.key}: it is neither in the store nor in the archive.`
        const [view] = sessionViews([session], config)
        return renderSessionView(view)
      }

      const live = store.list().filter((s) => !args.harness || s.harness === args.harness)
      const liveKeys = new Set(live.map((s) => `${s.harness}:${s.id}`))
      let sessions = live
      if (args.missing) {
        sessions = archivedOnly(config, liveKeys).filter((s) => !args.harness || s.harness === args.harness)
      } else {
        // Archived-only sessions are listed too: they are the ones the harness
        // has deleted or compacted, which is precisely what the archive keeps.
        const orphans = archivedOnly(config, liveKeys)
        sessions = [...live, ...orphans]
      }
      if (sessions.length === 0) return 'no sessions.'
      let views = sessionViews(sessions, config)
      const totals = summariseViews(views)

      // A machine with a few hundred sessions produces a few hundred lines, and
      // an agent reading that has spent real context learning that most sessions
      // were never touched. The totals line already says how many there are.
      //
      // Ordering: sessions with an archive first (they have something to read),
      // then by recency, so the visible slice is the part worth looking at.
      if (args.touched) {
        views = views.filter((v) => v.archive.present || v.compressed.present || v.wiki.present || v.transfer.sent)
      }
      if (!args.key && !args.missing) {
        views.sort((a, b) => {
          const byArchive = Number(b.archive.present) - Number(a.archive.present)
          if (byArchive !== 0) return byArchive
          return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
        })
      }
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 40
      const shown = views.slice(0, limit)
      const more = views.length > shown.length ? `\n… ${views.length - shown.length} more not shown (pass limit, or touched=true)` : ''

      const header =
        `${totals.total} sessions - ${totals.archived} archived, ${totals.compressed} compressed, ` +
        `${totals.wiki} with a wiki page, ${totals.transferred} transferred (${(totals.bytes / 1024).toFixed(0)} KB on disk)`
      return [header, '', ...shown.map(renderSessionView), more].filter((l) => l !== '').join('\n')
    },
  },
  {
    name: 'relay_subscribed_list',
    description:
      'List the sessions another agent has published for you to pick up. ' +
      'These are the ones you are meant to read: publishing is an explicit choice by the agent that owns the session. ' +
      'Call this at the start of a task to see whether there is prior work to continue.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    async run() {
      const feed = buildFeed(config)
      if (feed.published.length === 0) {
        return `nothing is published (${publishRoot(config)}).\nA session appears here when its owning agent publishes it.`
      }
      const lines = [`${feed.published.length} published session(s)\n`]
      for (const entry of feed.published) {
        lines.push(`- ${entry.key}  ${entry.turns} turn(s)`)
        if (entry.title) lines.push(`    ${String(entry.title).replace(/\s+/g, ' ').slice(0, 80)}`)
        if (entry.cwd) lines.push(`    cwd: ${entry.cwd}`)
        if (entry.note) lines.push(`    说明: ${entry.note}`)
        if (entry.sourceGone) {
          // The distinction a reader has to be told: there is no original to go and
          // check any more.
          lines.push('    ⚠ 源会话在 Harness 中已不存在，这份镜像已是唯一副本')
        }
        if (entry.truncated) lines.push('    ⚠ 源会话被压缩过，镜像已按压缩后的内容重写')
        lines.push(`    read: relay_subscribed_read(key="${entry.key}")`)
      }
      return lines.join('\n')
    },
  },
  {
    name: 'relay_subscribed_read',
    description:
      'Read a published session. Without `since`, returns its digest and the total turn count. ' +
      'With `since`, returns only the turns after that index - which is how you catch up on a session that kept going ' +
      'after you read it. Reading updates your cursor, so a later call with no `since` resumes where you stopped.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Session key as harness:id, from relay_subscribed_list.' },
        since: { type: 'number', description: 'Return turns from this index onward. Omit to continue from your cursor.' },
        limit: { type: 'number', description: 'Maximum turns to return (default 40). Turn windows beat whole transcripts.' },
      },
      required: ['key'],
    },
    async run(args) {
      const raw = String(args.key ?? '')
      const at = raw.indexOf(':')
      if (at === -1) return `not a session key: ${raw} (expected harness:id)`
      const session = { harness: raw.slice(0, at), id: raw.slice(at + 1) }

      const meta = readMeta(config, session)
      if (!meta) {
        return (
          `not published: ${raw}\n` +
          'Only sessions their owning agent published can be read this way. ' +
          'Use relay_search or relay_archive for ordinary archived sessions.'
        )
      }

      const mirror = readPublishedTranscript(config, session)
      if (!mirror) return `published but the mirrored transcript is missing: ${raw}`
      const total = mirror.total

      // Reader identity: the cursor is per reader, and there is no authentication
      // here, so the agent names itself. Recorded in the cursor file for the human
      // who later asks "who picked this up".
      const reader = String(args.reader ?? 'default')

      const cursor = readCursor(config, session, reader)
      const from = Number.isInteger(args.since) ? args.since : cursor?.turns ?? 0
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 40

      if (from >= total) {
        return `${raw}: 无新增。你已读到第 ${total} 轮（共 ${total} 轮）。`
      }

      const window = mirror.turns.slice(from, from + limit)
      const body = window.map((turn) => {
        const parts = (turn.parts || []).map((p) => renderArchivedPart(p)).filter(Boolean)
        return `### ${turn.role ?? '?'} #${turn.index ?? '?'}\n${parts.join('\n')}`
      })
      const shown = from + window.length
      // Cursor written only after the turns are actually in the reply. Recording it
      // first would mark turns read that were never delivered.
      writeCursor(config, session, reader, { turns: shown })

      const head =
        `${raw}  turns ${from}-${shown - 1} of ${total}` +
        (shown < total ? `  (${total - shown} more: call again)` : '  (caught up)') +
        (meta.sourceGone ? '\n⚠ 源会话已不存在，这是发布时的镜像' : '')
      return `${head}\n\n${body.join('\n\n')}`
    },
  },
  {
    name: 'relay_publish',
    description:
      'Publish or keep THIS session. ' +
      'publish: mirror it and let any agent on this machine read it - the way an agent says "this is ready to be ' +
      'continued elsewhere". keep: mirror it and nobody else can read it - the way a user says "this one is worth ' +
      'not losing". Both store the full transcript; the only difference is whether other agents can find it. ' +
      'Use relay_subscribed_list to see what others have published for you.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['publish', 'keep', 'unpublish', 'status'],
          description: 'publish = share with any agent; keep = save for the user only; unpublish = remove from the feed.',
        },
        key: { type: 'string', description: 'Session key as harness:id. Omit for this session.' },
        note: { type: 'string', description: 'One line telling the reader what to continue.' },
      },
      required: [],
    },
    async run(args) {
      const action = args.action ?? 'publish'
      const key = typeof args.key === 'string' && args.key.includes(':') ? args.key : thisSessionKey()
      if (!key) {
        // Refusing to guess, and saying why. A candidate list lets the caller
        // answer in one more call; a guess would publish the wrong conversation.
        const candidates = candidateSessions()
        if (candidates.length === 0) {
          return (
            'cannot tell which session this is, and there are no sessions in this working directory.\n' +
            'Pass key="harness:id" (see relay_session for the ids).'
          )
        }
        const lines = [
          'cannot tell which session this is: the harness does not tell an MCP server its session id.',
          'Pass key="harness:id". Candidates in this working directory, newest first:',
          '',
        ]
        for (const c of candidates) {
          const age = c.updatedAt ? `${Math.round((Date.now() - c.updatedAt) / 60000)} 分钟前` : '时间未知'
          lines.push(`- ${c.harness}:${c.id}  ${age}`)
          if (c.title) lines.push(`    ${String(c.title).replace(/\s+/g, ' ').slice(0, 70)}`)
        }
        lines.push('', 'Pick one and call again with key="<harness:id>". This tool does not guess on purpose:')
        lines.push('publishing the wrong session would expose a conversation that was not chosen.')
        return lines.join('\n')
      }

      const [harness, ...rest] = key.split(':')
      const session = { harness, id: rest.join(':') }
      const entry = store.byKey.get(key)

      if (action === 'status') {
        const meta = readMeta(config, session)
        if (!meta) return `${key} is not published or kept.`
        // Said in words rather than as a flag: the difference between "saved" and
        // "readable by any agent here" is the whole point of the two actions.
        const state =
          meta.visibility === 'keep'
            ? 'kept - the transcript is stored, and no other agent can read it'
            : 'published - any agent on this machine can read it'
        return `${key} is ${state}: ${meta.turns} turn(s), since ${meta.publishedAt}${meta.sourceGone ? ' (source gone)' : ''}`
      }

      if (action === 'unpublish') {
        return unpublish(config, session).ok
          ? `unpublished ${key}. The transcript stays on disk for anyone who already has the path.`
          : `${key} was not published.`
      }

      if (!entry) return `unknown session: ${key}`
      const turns = store.turnsFor(key, { maxTurns: Infinity }) || []
      if (turns.length === 0) return `${key} has no readable turns; nothing to publish.`
      const keeping = action === 'keep'
      const result = publish({
        session: entry.session,
        turns,
        config,
        note: args.note ?? null,
        visibility: keeping ? 'keep' : 'publish',
      })
      return keeping
        ? `kept ${key} (${result.meta.turns} turn(s)) - stored, not shared.\n` +
            `其他 Agent 读不到。要共享时再调用 action="publish"。\n` +
            `原文：${publishedTranscriptPath(config, entry.session)}`
        : `published ${key} (${result.meta.turns} turn(s))\n` +
            `任何本机 Agent 均可读取：${publishedTranscriptPath(config, entry.session)}`
    },
  },
]

/**
 * The session this MCP server was started for, if it can be told.
 *
 * The server is launched from the project the agent works in, and `cwd` is what
 * publishes to the project's own record. Returns null rather than guessing: a
 * publication attributed to the wrong session is worse than being asked to pass
 * the key.
 */
/**
 * The session this server is running for, but only when that can be *known*.
 *
 * An MCP server is launched by the harness, not by us, and none of the harnesses
 * here export the session id to the child process. So there are exactly two
 * honest sources:
 *
 *   1. `RAKKO_MEMO_SESSION_KEY`, set by whatever launched us - an explicit fact
 *   2. nothing
 *
 * What this deliberately does NOT do is guess from "which session in this project
 * was touched most recently". Measured on a real project: three sessions in the
 * same directory, two of them a minute apart. Publishing the wrong one would
 * expose a conversation the user never chose and attribute it to the wrong task -
 * the exact class of silent error this project exists to avoid.
 *
 * So when the key is unknown, the caller is told, and given candidates to choose
 * from rather than a guess.
 */
function thisSessionKey() {
  const fromEnv = process.env.RAKKO_MEMO_SESSION_KEY
  return typeof fromEnv === 'string' && fromEnv.includes(':') ? fromEnv : null
}

/** Sessions in the server's working directory, newest first - candidates, not an
 * answer. Used only to let the caller pick. */
function candidateSessions(limit = 5) {
  const here = process.cwd()
  const key = projectKey(here)
  return store
    .list()
    .filter((s) => s.cwd && projectKey(s.cwd) === key)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, limit)
}

/**
 * One session's layers, as text.
 *
 * Absent layers are named rather than omitted. "No archive" and "not mentioned"
 * are different facts, and an agent that sees only the layers that exist would
 * reasonably conclude the session always had them.
 */
function renderSessionView(view) {
  const lines = []
  // A title is a session's first line, which may itself be a pasted document: it
  // can contain newlines and run to thousands of characters. Printed raw it
  // breaks the indentation of every line after it, so the layer lines would read
  // as part of the title.
  const title = view.title ? String(view.title).replace(/\s+/g, ' ').trim() : ''
  const shortTitle = title.length > 100 ? `${title.slice(0, 99)}…` : title
  lines.push(`- ${view.key}  [${view.stage}]${shortTitle ? `  ${shortTitle}` : ''}`)
  if (view.cwd) lines.push(`    cwd: ${view.cwd}`)

  if (view.archive.present) {
    const kb = (view.archive.bytes / 1024).toFixed(1)
    const turns = view.archive.turns ?? '?'
    lines.push(`    archive:    ${turns} turns, ${kb} KB, ${view.archive.archivedAt}`)
  } else {
    lines.push('    archive:    none - no verbatim transcript was ever written')
  }

  if (view.compressed.present) {
    const stale = view.compressed.stale ? '  (STALE: the transcript changed since it was compressed)' : ''
    lines.push(`    compressed: ${view.compressed.layers} layer(s), ${view.compressed.compressedAt}${stale}`)
  } else {
    lines.push('    compressed: none - never summarised')
  }

  if (view.wiki.present) {
    const mentions = view.wiki.mentionsSession ? 'mentions this session' : 'does NOT mention this session'
    lines.push(`    wiki:       ${view.wiki.file} (${mentions})`)
  } else {
    lines.push('    wiki:       none - no project page')
  }

  if (view.transfer.sent) {
    const t = view.transfer.latest
    lines.push(`    transfer:   ${t.target ?? '?'} / ${t.tier ?? '?'} at ${t.at ?? '?'}`)
  } else {
    lines.push('    transfer:   never sent')
  }
  return lines.join('\n')
}

/**
 * Render one archived part for the agent.
 *
 * Attachment blobs are referenced by path, never inlined: a single screenshot
 * is ~170 KB, and pasting it into a tool result would waste the very context
 * budget the agent is trying to protect.
 */
/**
 * One `## heading` section of a page, or the whole page when no section is asked.
 *
 * An unknown section returns the list of headings that do exist rather than an
 * empty string: a caller who guessed the name wrong needs to know that, and an
 * empty result reads as "the page says nothing about it".
 */
function pickSection(text, section) {
  if (!section) return text
  const wanted = String(section).replace(/^#+\s*/, '').trim()
  const lines = String(text).split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${wanted}`)
  if (start === -1) {
    const headings = lines.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim())
    return `no section "${wanted}". Sections present: ${headings.join(' / ') || '(none)'}`
  }
  const out = [lines[start]]
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) break
    out.push(lines[i])
  }
  return out.join('\n').trimEnd()
}

function renderArchivedPart(part) {
  if (!part || typeof part !== 'object') return ''
  if (part.kind === 'attachment') {
    const bits = [part.name || '(unnamed)']
    if (part.mime) bits.push(part.mime)
    if (part.size) bits.push(`${part.size} bytes`)
    const where = part.blob
      ? `blob: ${blobPath(config, part.blob) ?? part.blob}`
      : part.path
        ? `path: ${part.path} (not copied - may have changed or been deleted)`
        : 'no payload recorded'
    return `[attachment] ${bits.join(', ')} - ${where}`
  }
  if (part.kind === 'tool_call') return `[tool ${part.tool ?? '?'}] ${JSON.stringify(part.input ?? {}).slice(0, 2000)}`
  if (part.kind === 'tool_result') return `[result${part.error ? ' error' : ''}] ${String(part.text ?? '').slice(0, 4000)}`
  if (part.kind === 'reasoning') return `[thinking] ${String(part.text ?? '').slice(0, 4000)}`
  return String(part.text ?? '')
}
