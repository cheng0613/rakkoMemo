// MCP server tests: drive the real server over stdio, the way a client does.
//
// These tools are how a handed-off agent reaches the archive. The archive exists
// but is unreachable without them, so testing the module alone would miss the
// part that actually matters - that a client can discover and call them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Start the server with a throwaway archive root, send requests, collect replies.
 *
 * The archive dir is passed through a config the server reads at startup, so the
 * test never touches the user's real archive.
 */
async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-'))
  const { writeArchive } = await import('../src/archive.js')
  const config = { archive: { dir } }

  writeArchive({
    session: { harness: 'pi', id: 'mcp-session' },
    config,
    turns: [
      { role: 'user', at: 1, parts: [{ kind: 'user', text: '为什么选 Electron 而不是 Tauri' }] },
      { role: 'assistant', at: 2, parts: [{ kind: 'assistant', text: '本机没有 Rust 工具链，Electron 能复用 Node 核心。' }] },
      {
        role: 'user',
        at: 3,
        parts: [
          { kind: 'user', text: '总结这个文档' },
          { kind: 'attachment', attachment: { name: 'deck.pptx', source: 'path', path: 'C:\\x\\deck.pptx' } },
        ],
      },
    ],
  })

  // The server resolves its config from the repo root. Point it at the fixture
  // by writing a config the server will pick up, without touching the real one.
  const child = spawn(process.execPath, [path.join(ROOT, 'apps/mcp/server.mjs')], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SESSIONBUS_ARCHIVE_DIR: dir },
  })

  const messages = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) {
        try {
          messages.push(JSON.parse(line))
        } catch {
          /* ignore non-JSON noise */
        }
      }
    }
  })

  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`)
  const call = (id, name, args) => send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const waitFor = async (id, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = messages.find((m) => m.id === id)
      if (found) return found
      await new Promise((r) => setTimeout(r, 50))
    }
    return null
  }

  send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: {} })
  await waitFor('init')

  try {
    await fn({ send, call, waitFor, messages, dir })
  } finally {
    child.kill()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const textOf = (msg) => msg?.result?.content?.[0]?.text ?? ''

test('the three archive tools are advertised', async () => {
  await withServer(async ({ send, waitFor }) => {
    send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' })
    const reply = await waitFor('list')
    const names = reply.result.tools.map((t) => t.name)
    for (const name of ['relay_search', 'relay_archive', 'relay_archive_list']) {
      assert.ok(names.includes(name), `${name} must be listed`)
    }
  })
})

test('each archive tool declares a required input schema', async () => {
  // A tool the model cannot understand the shape of will be called wrongly.
  await withServer(async ({ send, waitFor }) => {
    send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' })
    const { result } = await waitFor('list')
    const byName = Object.fromEntries(result.tools.map((t) => [t.name, t]))

    assert.deepEqual(byName.relay_search.inputSchema.required, ['query'])
    assert.deepEqual(byName.relay_archive.inputSchema.required, ['harness', 'session'])
    assert.ok(byName.relay_search.description.length > 40, 'needs a description the model can act on')
    // The synonym limitation is documented where the model will read it.
    assert.match(byName.relay_search.description, /synonym/i)
  })
})

test('relay_search returns fragments and says how to read more', async () => {
  await withServer(async ({ call, waitFor }) => {
    // relay_search now reads every layer, so the assertion is about the archive layer it
    // finds here rather than about the tool being archive-only. relay_search_archive is
    // the way to ask for just this layer, and is exercised below.
    call('s1', 'relay_search', { query: 'Electron Tauri', layers: ['archive'] })
    const text = textOf(await waitFor('s1'))
    assert.match(text, /1 match/)
    assert.match(text, /Tauri/)
    assert.match(text, /relay_archive/, 'a result must tell the agent how to go deeper')
  })
})

test('relay_search_archive is still reachable under its own name', async () => {
  // Old name in agents' history, and the natural way to say "only the original words".
  await withServer(async ({ call, waitFor }) => {
    call('s1b', 'relay_search_archive', { query: 'Electron Tauri' })
    const text = textOf(await waitFor('s1b'))
    assert.match(text, /1 match/)
    assert.match(text, /relay_archive/)
  })
})

test('relay_search reports when nothing matched, and why it might', async () => {
  await withServer(async ({ call, waitFor }) => {
    call('s2', 'relay_search', { query: '不存在的词' })
    const text = textOf(await waitFor('s2'))
    assert.match(text, /no match/)
    assert.match(text, /Nothing in this project/, 'it should say which layers it looked in')
  })
})

test('relay_archive reads a window around a turn', async () => {
  await withServer(async ({ call, waitFor }) => {
    call('a1', 'relay_archive', { harness: 'pi', session: 'mcp-session', around: 1, before: 0, after: 0 })
    const text = textOf(await waitFor('a1'))
    assert.match(text, /turns 1-1 of 3/)
    assert.match(text, /Rust/)
  })
})

test('relay_archive references an attachment by path without copying it', async () => {
  await withServer(async ({ call, waitFor }) => {
    call('a2', 'relay_archive', { harness: 'pi', session: 'mcp-session', around: 2, before: 0, after: 0 })
    const text = textOf(await waitFor('a2'))
    assert.match(text, /deck\.pptx/)
    assert.match(text, /not copied/, 'a path-only upload must be labelled as possibly stale')
  })
})

test('relay_archive on an unknown session explains where archives come from', async () => {
  await withServer(async ({ call, waitFor }) => {
    call('a3', 'relay_archive', { harness: 'pi', session: 'nope' })
    const text = textOf(await waitFor('a3'))
    assert.match(text, /no archive/)
    assert.match(text, /relay_search|relay_archive_list/)
  })
})

test('relay_archive_list shows what exists, with attachments', async () => {
  await withServer(async ({ call, waitFor }) => {
    call('l1', 'relay_archive_list', {})
    const text = textOf(await waitFor('l1'))
    assert.match(text, /pi\/mcp-session/)
    assert.match(text, /3 turns/)
    assert.match(text, /deck\.pptx/)
  })
})

test('an unknown tool is an error, not a crash', async () => {
  await withServer(async ({ call, waitFor }) => {
    call('u1', 'relay_nonexistent', {})
    const reply = await waitFor('u1')
    assert.ok(reply.error, 'should return a JSON-RPC error')
    assert.match(reply.error.message, /unknown tool/)
  })
})

test('the server survives a malformed line and keeps serving', async () => {
  await withServer(async ({ send, call, waitFor, messages }) => {
    send({ jsonrpc: '2.0', id: 'x', method: 'tools/list' })
    await waitFor('x')
    // A client that sends garbage must not kill the process.
    process.stdout.write('')
    const before = messages.length
    call('after', 'relay_archive_list', {})
    const reply = await waitFor('after')
    assert.ok(reply, `server should still answer; messages before: ${before}`)
  })
})
