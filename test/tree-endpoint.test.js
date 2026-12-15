// The tree's HTTP surface.
//
// These drive the real handler rather than calling treeFor, because the parts that can
// be wrong here are the route's own: which status code an out-of-range block gets, what
// a missing parameter does, whether the first screen really omits the second level.
//
// Fixtures only. Nothing reads ~/.rakko-memo - a test that reads the developer's own
// memory passes on this machine and proves nothing about any other.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createServer } from '../src/server.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-tree-http-'))
}

/** A store shaped like the real one, with fixed sessions and turns. */
function fakeStore(sessions, turnsByKey = {}) {
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, { session: s }]))
  const dir = tempDir()
  return {
    byKey,
    config: { relay: { dir }, archive: { dir: path.join(dir, 'archive') }, wiki: { dir: path.join(dir, 'wiki') } },
    list: () => sessions,
    turnsFor: (key) => turnsByKey[key] ?? [],
    lastScanAt: 1_700_000_000_000,
    // The handler touches these for other routes; harmless here.
    sessions,
    harnessStatus: () => [],
  }
}

async function withServer(store, fn) {
  const server = createServer(store)
  await new Promise((resolve) => server.listen(0, resolve))
  const port = server.address().port
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function session(id, cwd, turns) {
  return { id, harness: 'pi', key: `pi:${id}`, cwd, turnCount: turns, updatedAt: 1_700_000_000_000, title: id }
}

function turn(text) {
  return { role: 'assistant', parts: [{ kind: 'assistant', role: 'assistant', text }] }
}

test('the first screen leaves out the second level', async () => {
  // Measured: 228.7KB whole against 10.5KB for projects alone. The point of the route is
  // that the panel does not pay for what it is not drawing.
  const store = fakeStore([session('a', 'C:/proj', 100), session('b', 'C:/proj', 10)])
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/tree/projects`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.projects[0].children, null, 'no session rows')
    assert.equal(body.projects[0].sessions, 2, 'but the count is there')
    assert.equal(body.total.sessions, 2)
  })
})

test('a project lists its sessions', async () => {
  const store = fakeStore([session('a', 'C:/proj', 100), session('b', 'C:/other', 10)])
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/tree/sessions?project=${encodeURIComponent('c:/proj')}`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.total, 1)
    assert.equal(body.sessions[0].id, 'a')
    assert.equal(body.sessions[0].blocks, 2)
  })
})

test('an unknown project is an empty list, not a 404', async () => {
  // The project key is the caller's own input; a key that matches nothing is a stale
  // client, and a 404 would make it look like the server is broken.
  const store = fakeStore([session('a', 'C:/proj', 10)])
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/tree/sessions?project=nope`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { project: 'nope', sessions: [], total: 0 })
  })
})

test('a missing project is a 400', async () => {
  const store = fakeStore([session('a', 'C:/proj', 10)])
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/tree/sessions`)
    assert.equal(res.status, 400)
    assert.match((await res.json()).error, /missing project/)
  })
})

test('one block comes back with its messages', async () => {
  const turns = Array.from({ length: 120 }, (_, i) => turn(`m${i + 1}`))
  const store = fakeStore([session('a', 'C:/proj', 120)], { 'pi:a': turns })
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/tree/session?key=pi:a&block=1`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.block.from, 51)
    assert.equal(body.block.to, 100)
    assert.equal(body.messages.length, 50)
    assert.equal(body.messages[0].text, 'm51')
  })
})

test('a block past the end is a 400 carrying the valid range', async () => {
  // Measured on the largest real session: 13,141 declared turns against 13,088 readable
  // is 263 blocks against 262, so the tree offers a block that cannot be read. The
  // caller needs the range to correct itself, not a bare 404.
  const turns = Array.from({ length: 88 }, (_, i) => turn(`m${i + 1}`))
  const store = fakeStore([session('a', 'C:/proj', 141)], { 'pi:a': turns })
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/tree/session?key=pi:a&block=9`)
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error, 'block out of range')
    assert.deepEqual(body.validRange, [0, 1])
    assert.equal(body.blocksFromDeclaredTurns, 3)
    assert.equal(body.turnsRead, 88)
  })
})

test('an unknown session is a 404, which is a different answer', async () => {
  const store = fakeStore([])
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/tree/session?key=pi:nope`)
    assert.equal(res.status, 404)
  })
})

test('tools=0 drops tool output, which is most of the bulk', async () => {
  const turns = [
    {
      role: 'assistant',
      parts: [
        { kind: 'assistant', role: 'assistant', text: 'prose' },
        { kind: 'tool_call', role: 'assistant', name: 'bash', text: 'ls' },
        { kind: 'tool_result', role: 'tool', name: 'bash', text: 'a\nb' },
      ],
    },
  ]
  const store = fakeStore([session('a', 'C:/proj', 1)], { 'pi:a': turns })
  await withServer(store, async (base) => {
    const all = await (await fetch(`${base}/api/tree/session?key=pi:a&block=0`)).json()
    assert.equal(all.counts.messages, 3)
    const prose = await (await fetch(`${base}/api/tree/session?key=pi:a&block=0&tools=0`)).json()
    assert.equal(prose.counts.messages, 1)
    assert.equal(prose.messages[0].text, 'prose')
  })
})

test('handoff archives all turns and opening the map leaves the project untouched', async () => {
  const cwd = tempDir()
  fs.writeFileSync(path.join(cwd, 'existing.txt'), 'keep')
  const before = fs.readdirSync(cwd, { recursive: true })
  const store = fakeStore([session('a', cwd, 401)])
  store.config.inject = { file: { enabled: true, clipboard: false } }
  store.config.packet = { recentTurns: 6 }
  store.turnCounts = () => new Map([['pi:a', 401]])
  const turns = Array.from({ length: 401 }, (_, i) => ({ ...turn('message ' + i), at: i + 1 }))
  store.turnsFor = (_, { maxTurns = 400 } = {}) => turns.slice(-maxTurns)
  const wiki = store.config.wiki.dir
  const latest = path.join(wiki, 'inbox', 'LATEST.md')
  await withServer(store, async (base) => {
    const send = () => fetch(base + '/api/handoff?key=pi:a&target=cindy', { method: 'POST' })
    fs.writeFileSync(wiki, 'block storage')
    assert.equal((await send()).status, 500)
    assert.equal(fs.existsSync(latest), false)
    fs.unlinkSync(wiki)
    const result = await (await send()).json()
    assert.equal(result.ok, true, result.error)
    assert.equal(path.dirname(result.packetFile), path.join(wiki, 'sessions'))
    assert.equal(result.packet.file, result.packetFile)
    assert.ok(fs.existsSync(path.join(wiki, 'INDEX.md')))
    const packet = fs.readFileSync(result.packetFile, 'utf8')
    assert.equal(fs.readFileSync(latest, 'utf8'), packet)
    const { readArchive } = await import('../src/archive.js')
    assert.equal(readArchive(store.config, store.sessions[0]).turns.length, 401)
    const files = fs.readdirSync(wiki, { recursive: true })
    const map = await fetch(base + '/api/mindmap?key=pi:a')
    assert.equal(map.status, 200, await map.text())
    assert.deepEqual(fs.readdirSync(wiki, { recursive: true }), files)
    assert.equal(fs.readFileSync(result.packetFile, 'utf8'), packet)
    assert.deepEqual(fs.readdirSync(cwd, { recursive: true }), before)
    assert.equal(fs.readFileSync(path.join(cwd, 'existing.txt'), 'utf8'), 'keep')
  })
})
