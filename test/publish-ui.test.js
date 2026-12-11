// Publishing from the panel.
//
// Publishing is the one action here that widens who can read a conversation, so the
// tests are about the two ways that can go wrong quietly:
//
//   - it succeeds but the library does not show it, so the user publishes again
//   - it succeeds for a session with no readable transcript, producing a
//     publication that looks complete and says nothing
//
// And one that is easy to get backwards: the library reads publication state once
// for the whole list. Asking per session would open a file per row.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createServer, togglePublished } from '../src/server.js'
import { buildFeed, isPublished } from '../src/publish.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-ui-pub-'))
}

/** A store holding exactly the sessions given, with their turns. */
function fakeStore(sessions, dir) {
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, { session: s, turns: s.turns ?? [] }]))
  return {
    config: {
      relay: { dir },
      archive: { dir: path.join(dir, 'archive') },
      wiki: { dir: path.join(dir, 'wiki') },
      publish: { dir: path.join(dir, 'published') },
    },
    byKey,
    lastScanAt: new Date().toISOString(),
    refresh() {},
    harnessStatus: () => [],
    list: () => sessions.map(({ turns, ...rest }) => rest),
    listWithTail: () => sessions.map(({ turns, ...rest }) => rest),
    turnsFor: (key) => byKey.get(key)?.turns ?? [],
    detail(key) {
      const e = byKey.get(key)
      return e ? { ...e.session, turns: e.turns } : null
    },
  }
}

const talk = (n) =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    at: 1000 + i,
    parts: [{ kind: 'user', text: `turn-${i}` }],
  }))

async function withServer(store, fn) {
  const server = createServer(store)
  await new Promise((r) => server.listen(0, r))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
}

test('publishing from the panel makes the session appear in the library as published', async () => {
  // The failure this guards: the publish succeeds and the list does not show it,
  // so the user publishes again and again.
  const dir = tempDir()
  const s = { harness: 'cindy', id: 'a1', title: 'a session', cwd: dir, updatedAt: 1, turns: talk(4) }
  const store = fakeStore([s], dir)

  await withServer(store, async (base) => {
    const before = await (await fetch(`${base}/api/library`)).json()
    assert.equal(before.views[0].published, null, 'nothing is published yet')

    const res = await fetch(`${base}/api/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'cindy:a1', action: 'publish', note: '接手这个' }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.turns, 4)
    assert.equal(body.audience, '任何本机 Agent', 'the reply says who can read it now')

    const after = await (await fetch(`${base}/api/library`)).json()
    const view = after.views.find((v) => v.key === 'cindy:a1')
    assert.ok(view.published, 'the library must show it as published')
    assert.equal(view.published.turns, 4)
    assert.equal(view.published.note, '接手这个')
  })
})

test('withdrawing from the panel removes it from the library and the feed', async () => {
  const dir = tempDir()
  const s = { harness: 'cindy', id: 'b1', title: 't', cwd: dir, updatedAt: 1, turns: talk(2) }
  const store = fakeStore([s], dir)

  await withServer(store, async (base) => {
    const post = (body) =>
      fetch(`${base}/api/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json())

    await post({ key: 'cindy:b1' })
    assert.equal(buildFeed(store.config).published.length, 1)

    const un = await post({ key: 'cindy:b1', action: 'unpublish' })
    assert.equal(un.ok, true)

    const after = await (await fetch(`${base}/api/library`)).json()
    assert.equal(after.views[0].published, null)
    assert.equal(buildFeed(store.config).published.length, 0, 'the feed is what stops new readers')
  })
})

test('a session with no readable turns is refused rather than published empty', async () => {
  const dir = tempDir()
  const s = { harness: 'cindy', id: 'c1', title: 't', cwd: dir, updatedAt: 1, turns: [] }
  const store = fakeStore([s], dir)

  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'cindy:c1' }),
    })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.match(body.error, /no readable turns/)
    assert.equal(isPublished(store.config, s), false, 'a refused publish leaves nothing behind')
  })
})

test('an unknown session is refused, not published from a stub', async () => {
  const dir = tempDir()
  const store = fakeStore([], dir)
  await withServer(store, async (base) => {
    const body = await (
      await fetch(`${base}/api/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'cindy:ghost' }),
      })
    ).json()
    assert.equal(body.ok, false)
    assert.match(body.error, /unknown session/)
  })
})

test('a key without a harness is rejected', async () => {
  const dir = tempDir()
  const store = fakeStore([], dir)
  const result = await togglePublished(store, { key: 'no-colon-here' })
  assert.equal(result.ok, false)
  assert.match(result.error, /harness:id/)
})

test('publishing something already published is idempotent', async () => {
  const dir = tempDir()
  const s = { harness: 'cindy', id: 'd1', title: 't', cwd: dir, updatedAt: 1, turns: talk(3) }
  const store = fakeStore([s], dir)

  const first = await togglePublished(store, { key: 'cindy:d1' })
  const second = await togglePublished(store, { key: 'cindy:d1' })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(buildFeed(store.config).published.length, 1, 'one publication, not two')
  assert.equal(first.publishedAt, undefined, 'no per-call date leak')
})

test('the library reports publication state for every row in one pass', async () => {
  // Not a timing assertion - a shape one. Every view carries `published`, either
  // an object or null, so the client never has to distinguish "absent" from
  // "not published".
  const dir = tempDir()
  const a = { harness: 'cindy', id: 'e1', title: 'a', cwd: dir, updatedAt: 2, turns: talk(1) }
  const b = { harness: 'cindy', id: 'e2', title: 'b', cwd: dir, updatedAt: 1, turns: talk(1) }
  const store = fakeStore([a, b], dir)
  await togglePublished(store, { key: 'cindy:e1' })

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/library`)).json()
    for (const view of body.views) {
      assert.ok('published' in view, `${view.key} must carry the field`)
    }
    const published = body.views.filter((v) => v.published).map((v) => v.key)
    assert.deepEqual(published, ['cindy:e1'])
  })
})

test('a published session whose source vanished is marked in the library', async () => {
  const dir = tempDir()
  const s = { harness: 'cindy', id: 'f1', title: 't', cwd: dir, updatedAt: 1, turns: talk(2) }
  const store = fakeStore([s], dir)
  await togglePublished(store, { key: 'cindy:f1' })

  // Mark the source gone, as the mirror loop would.
  const { readMeta, publishDir } = await import('../src/publish.js')
  const meta = readMeta(store.config, s)
  fs.writeFileSync(path.join(publishDir(store.config, s), 'meta.json'), JSON.stringify({ ...meta, sourceGone: true }), 'utf8')

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/library`)).json()
    const view = body.views.find((v) => v.key === 'cindy:f1')
    assert.equal(view.published.sourceGone, true, 'the reader must be told the mirror is the only copy')
  })
})
