// The session library lists every session, not only the ones running now.
//
// The distinction is the whole point of the view: a session the harness has
// deleted or compacted disappears from the live list while its archive is still
// the only complete copy that exists. A library built from the live list alone
// would hide exactly the records this tool exists to keep.
//
// These tests drive the real route and check the three facts a reader relies on:
// the orphan is present, it is marked as no longer live, and its archive is
// reported from the archive rather than guessed.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createServer } from '../src/server.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-lib-'))
}

function fakeStore(sessions, dir) {
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, { session: s }]))
  return {
    config: { relay: { dir }, archive: { dir: path.join(dir, 'archive') }, wiki: { dir: path.join(dir, 'wiki') } },
    byKey,
    lastScanAt: new Date().toISOString(),
    refresh() {},
    harnessStatus: () => [],
    list: () => sessions,
    listWithTail: () => sessions,
    turnsFor: () => [],
    detail(key) {
      const entry = byKey.get(key)
      return entry ? { ...entry.session, turns: [] } : null
    },
  }
}

/** Write an archive in the layout `writeArchive` produces. */
function writeArchive(dir, session, { turns = 2, title = 'archived' } = {}) {
  const file = path.join(dir, 'archive', session.harness, `${session.id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lines = [
    JSON.stringify({ type: 'header', harness: session.harness, id: session.id, title, cwd: session.cwd, turns, archivedAt: '2026-12-10T00:00:00.000Z' }),
    ...Array.from({ length: turns }, (_, i) => JSON.stringify({ type: 'turn', index: i, role: 'user', parts: [{ kind: 'user', text: `t${i}` }] })),
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

async function withServer(store, fn) {
  const server = createServer(store)
  await new Promise((resolve) => server.listen(0, resolve))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('a session only the archive still holds appears, marked as no longer live', async () => {
  const dir = tempDir()
  const gone = { harness: 'cindy', id: 'gone1', title: 'deleted upstream', cwd: dir, updatedAt: '2026-12-01T00:00:00.000Z' }
  writeArchive(dir, gone, { turns: 5, title: 'deleted upstream' })
  // The store does not report it: the harness deleted it.
  const store = fakeStore([], dir)

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/library`)).json()
    const view = body.views.find((v) => v.key === 'cindy:gone1')
    assert.ok(view, 'an archived session must not be hidden because its source is gone')
    assert.equal(view.live, false, 'it is not live, and the view says so')
    assert.equal(view.archive.present, true)
    assert.equal(view.archive.turns, 5, 'the turn count comes from the archive header')
  })
})

test('a live session and an archived orphan are both listed, live ones first', async () => {
  const dir = tempDir()
  const live = { harness: 'pi', id: 'live1', title: 'running now', cwd: dir, updatedAt: '2026-12-05T00:00:00.000Z' }
  const gone = { harness: 'cindy', id: 'gone1', title: 'deleted', cwd: dir, updatedAt: '2026-12-09T00:00:00.000Z' }
  writeArchive(dir, gone)
  const store = fakeStore([live], dir)

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/library`)).json()
    assert.equal(body.views.length, 2)
    assert.equal(body.views[0].key, 'pi:live1', 'live sessions sort first')
    assert.equal(body.views[1].live, false)
  })
})

test('an archived session the store still reports is not listed twice', async () => {
  const dir = tempDir()
  const s = { harness: 'pi', id: 'both', title: 't', cwd: dir, updatedAt: '2026-12-05T00:00:00.000Z' }
  writeArchive(dir, s)
  const store = fakeStore([s], dir)

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/library`)).json()
    assert.equal(body.views.length, 1)
    assert.equal(body.views[0].key, 'pi:both')
    assert.equal(body.views[0].live, true, 'the live copy is the one that wins')
    assert.equal(body.views[0].archive.present, true, 'but its archive is still reported')
  })
})

test('totals count the layers, so a reader can see how much is actually archived', async () => {
  const dir = tempDir()
  const a = { harness: 'pi', id: 'a', title: 'a', cwd: dir, updatedAt: '2026-12-05T00:00:00.000Z' }
  const b = { harness: 'cindy', id: 'b', title: 'b', cwd: dir, updatedAt: '2026-12-04T00:00:00.000Z' }
  writeArchive(dir, a)
  const store = fakeStore([a, b], dir)

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/library`)).json()
    assert.equal(body.totals.total, 2)
    assert.equal(body.totals.archived, 1)
    assert.ok(body.totals.bytes > 0, 'the disk figure must be real, not zero')
  })
})

test('an install with no archive still answers, rather than failing', async () => {
  const dir = tempDir()
  const store = fakeStore([{ harness: 'pi', id: 'x', title: 'x', cwd: dir, updatedAt: null }], dir)

  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/library`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.views.length, 1)
    assert.equal(body.totals.archived, 0)
  })
})

test('the blob directory is never mistaken for a harness', async () => {
  const dir = tempDir()
  fs.mkdirSync(path.join(dir, 'archive', 'blobs'), { recursive: true })
  writeArchive(dir, { harness: 'pi', id: 'a', title: 'a', cwd: dir })
  const store = fakeStore([], dir)

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/library`)).json()
    const keys = body.views.map((v) => v.key)
    assert.deepEqual(keys, ['pi:a'])
  })
})
