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
const { searchArchive, readArchivedTurns } = await imp('src/search.js')
const { archiveRoot, blobPath } = await imp('src/archive.js')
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
      'Read the sessionbus wiki for this project: prior goals, decisions already made, known problems and unfinished work. ' +
      'Call this at the start of a session to avoid re-deciding things or repeating failed approaches.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug. Omit to read the index.' },
      },
      required: [],
    },
    async run(args) {
      const wiki = readWiki(config)
      if (!args.project) return wiki.index ?? `(no wiki yet at ${wikiRoot(config)})`
      const file = path.join(wiki.root, 'projects', `${args.project}.md`)
      if (!fs.existsSync(file)) return `no page for project "${args.project}". Index:\n\n${wiki.index ?? '(empty)'}`
      return fs.readFileSync(file, 'utf8')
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
      if (!fs.existsSync(file)) return `no page for project "${args.project}". Create it with a handoff first.`

      const { text: safe, hits } = redact(String(args.text ?? ''))
      const heading = { decision: '已定决策', pending: '未完成', problem: '已知问题' }[args.kind]
      if (!heading) return `unknown kind: ${args.kind}`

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
      'Search the full archived transcripts of past sessions for specific words, returning short fragments rather than whole conversations. ' +
      'Use this when you need to know why something was decided, or what was already tried, without reading an entire session. ' +
      'All query terms must appear in the same turn. Matching is keyword-based, so synonyms are missed: search the words that were actually used.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to find. Every term must appear in the same turn.' },
        harness: { type: 'string', description: 'Restrict to one harness, e.g. "pi", "claude", "cindy".' },
        project: { type: 'string', description: 'Restrict to sessions mentioning this path or name.' },
        limit: { type: 'number', description: `Maximum fragments to return (default ${8}, max ${50}).` },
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
        for (const file of fs.readdirSync(path.join(root, entry.name)).filter((f) => f.endsWith('.jsonl')).sort()) {
          const full = path.join(root, entry.name, file)
          let turns = 0
          let attachments = []
          let bytes = 0
          try {
            bytes = fs.statSync(full).size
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
          rows.push({ harness: entry.name, session: path.basename(file, '.jsonl'), turns, bytes, attachments })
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
]

/**
 * Render one archived part for the agent.
 *
 * Attachment blobs are referenced by path, never inlined: a single screenshot
 * is ~170 KB, and pasting it into a tool result would waste the very context
 * budget the agent is trying to protect.
 */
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
