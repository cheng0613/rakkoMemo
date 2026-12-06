#!/usr/bin/env node
// sessionbus MCP server (stdio).
//
// Purpose: give an agent a way to *ask* sessionbus for context, and give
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
          serverInfo: { name: 'sessionbus', version: '1.0.0' },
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
            name: 'sessionbus wiki index',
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
]
