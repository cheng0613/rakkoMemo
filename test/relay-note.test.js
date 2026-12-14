// An agent can start a page, not only append to one.
//
// `relay_note` used to answer "no page for project, create it with a handoff first" -
// and a handoff needs a session to hand off. An agent that had just made a decision,
// working alone, therefore could not record it. That is why the write path was never
// used: the memory layer's front door was locked, and the key was a different feature.
//
// These tests drive the real MCP server over stdio, because the bug was in the tool
// handler rather than in a function behind it.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.join(HERE, '..', 'apps', 'mcp', 'server.mjs')

/** Run one tool call against a real server process and return its text result. */
async function callTool(name, args, env) {
  const proc = spawn(process.execPath, [SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  let buf = ''
  const replies = []
  proc.stdout.on('data', (d) => {
    buf += d.toString()
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try {
        replies.push(JSON.parse(line))
      } catch {
        // Not a protocol line.
      }
    }
  })
  const send = (o) => proc.stdin.write(`${JSON.stringify(o)}\n`)
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  await new Promise((r) => setTimeout(r, 1200))
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
  // Poll rather than sleep a fixed time: under the full suite this server starts
  // alongside sixty other files and a fixed wait is a coin toss.
  let reply = null
  for (let i = 0; i < 60 && !reply; i += 1) {
    await new Promise((r) => setTimeout(r, 200))
    reply = replies.find((r) => r.id === 2)
  }
  proc.kill()
  if (!reply) throw new Error(`no reply; got ${JSON.stringify(replies).slice(0, 400)}`)
  if (reply.error) throw new Error(`tool error: ${JSON.stringify(reply.error)}`)
  return reply.result?.content?.[0]?.text ?? null
}

test('relay_note creates the page it writes to', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-note-'))
  const slug = `probe-${Date.now()}`
  try {
    const text = await callTool(
      'relay_note',
      { project: slug, kind: 'decision', text: '用 SQLite，不用 Postgres，因为单机部署' },
      { RAKKO_MEMO_DIR: dir },
    )
    assert.ok(text?.includes('recorded'), `expected a recorded reply, got ${text}`)

    // The page exists somewhere under the temp home, and carries the decision.
    const found = []
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.name === `${slug}.md`) found.push(p)
      }
    }
    walk(dir)
    assert.equal(found.length, 1, 'the page is created on demand')
    const page = fs.readFileSync(found[0], 'utf8')
    assert.match(page, /## 已定决策/)
    assert.match(page, /SQLite/)
    // It says what it is: written by an agent, not compressed from a session.
    assert.match(page, /relay_note/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
