// The panel must show the copy of a transcript that survives.
//
// A session's turns can come from two places: the harness's own database, which
// rakko-memo only mirrors and somebody else cleans up, or our archive, which is
// complete, redacted, and ours. Before this, `/api/session` always read the live
// database - so an archived session showed a transcript that could disagree with
// the one the archive held, and would vanish once the harness compacted it.
//
// These tests drive the real HTTP handler, not the helper, because the defect was
// in which branch the route took.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createServer } from '../src/server.js'

/**
 * A store that reports exactly the sessions it is given.
 *
 * Only the parts `/api/session` actually uses are implemented, so the test cannot
 * accidentally rely on store behaviour that would change the answer.
 */
function fakeStore(sessions, config = {}) {
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, { session: s }]))
  return {
    config: { relay: { dir: config.dir }, archive: { dir: config.archiveDir }, wiki: { dir: config.wikiDir } },
    byKey,
    lastScanAt: new Date().toISOString(),
    refresh() {},
    harnessStatus: () => [],
    list: () => sessions,
    listWithTail: () => sessions,
    turnsFor: (key) => byKey.get(key)?.turns ?? [],
    detail(key) {
      const entry = byKey.get(key)
      if (!entry) return null
      // The turns live on the session record, matching what `publicSession`
      // spreads out in the real store.
      return { ...entry.session, turns: entry.session.turns ?? [] }
    },
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-api-'))
}

/** Write an archive the way `writeArchive` lays it out. */
function writeArchive(dir, session, turns) {
  const file = path.join(dir, 'archive', session.harness, `${session.id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lines = [
    JSON.stringify({
      type: 'header',
      harness: session.harness,
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      turns: turns.length,
      archivedAt: '2026-12-10T00:00:00.000Z',
    }),
    ...turns.map((t, i) => JSON.stringify({ type: 'turn', index: i, role: t.role, at: null, parts: t.parts })),
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

const userTurn = (text) => ({ role: 'user', parts: [{ kind: 'user', text }] })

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

test('an archived session is served from the archive, not the live database', async () => {
  const dir = tempDir()
  const session = { harness: 'pi', id: 's1', title: 't', cwd: dir }
  // The live database has one turn; the archive has three. The archive must win:
  // it is the complete copy, and the live one is the harness's to shorten.
  writeArchive(dir, session, [userTurn('archived 1'), userTurn('archived 2'), userTurn('archived 3')])
  const store = fakeStore([{ ...session, turns: [userTurn('live only')] }], { dir, archiveDir: path.join(dir, 'archive') })

  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/session?key=pi:s1`)
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.transcriptSource, 'archive')
    assert.equal(body.transcript.length, 3)
    assert.equal(body.archivedTurns, 3)
    assert.match(body.transcript[0].text, /archived 1/)
    assert.ok(!body.transcript.some((t) => /live only/.test(t.text)), 'the live copy must not leak in')
  })
})

test('a session that was never archived falls back to the live read', async () => {
  const dir = tempDir()
  const session = { harness: 'pi', id: 'never', title: 't', cwd: dir }
  const store = fakeStore([{ ...session, turns: [userTurn('live only')] }], { dir, archiveDir: path.join(dir, 'archive') })

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/session?key=pi:never`)).json()
    assert.equal(body.transcriptSource, 'live')
    assert.equal(body.archivedTurns, null)
    assert.equal(body.transcript.length, 1)
    assert.match(body.transcript[0].text, /live only/)
  })
})

test('a session the harness deleted is still readable while its archive exists', async () => {
  // The store no longer reports it, which is exactly the case the archive is
  // for. `detail()` returning null would end the request at 404.
  const dir = tempDir()
  const session = { harness: 'claude', id: 'gone', title: 'deleted upstream', cwd: dir }
  writeArchive(dir, session, [userTurn('survived')])
  const store = fakeStore([session], { dir, archiveDir: path.join(dir, 'archive') })
  store.byKey.set('claude:gone', { session: { ...session, turns: [] } })

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/session?key=claude:gone`)).json()
    assert.equal(body.transcriptSource, 'archive')
    assert.match(body.transcript[0].text, /survived/)
  })
})

test('an empty archive is not reported as a live transcript', async () => {
  // A header-only archive is still an archive: it says the session was archived
  // and held nothing. Calling that "live" would send a reader to a database the
  // archive exists to replace.
  const dir = tempDir()
  const session = { harness: 'pi', id: 'empty', title: 't', cwd: dir }
  writeArchive(dir, session, [])
  const store = fakeStore([{ ...session, turns: [userTurn('live')] }], { dir, archiveDir: path.join(dir, 'archive') })

  await withServer(store, async (base) => {
    const body = await (await fetch(`${base}/api/session?key=pi:empty`)).json()
    assert.equal(body.transcriptSource, 'archive')
    assert.equal(body.transcript.length, 0)
  })
})

test('an unknown session is still a 404', async () => {
  const dir = tempDir()
  const store = fakeStore([], { dir, archiveDir: path.join(dir, 'archive') })
  await withServer(store, async (base) => {
    const res = await fetch(`${base}/api/session?key=pi:nope`)
    assert.equal(res.status, 404)
  })
})
