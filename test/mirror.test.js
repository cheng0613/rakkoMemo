// The mirror loop keeps published sessions current.
//
// Two properties matter more than any feature here:
//
//   1. **It only touches published sessions.** Reading every session on a timer is
//      what froze the panel before. These tests count reads so a future change
//      that quietly scans everything fails loudly here.
//   2. **An unreadable source is not a missing source.** A harness mid-write throws
//      or returns nothing; treating that as "the session is gone" would mark a live
//      session as the last copy and stop mirroring it forever.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createMirror } from '../src/mirror.js'
import { publish, buildFeed, publishedSessions, readMeta, readPublishedTranscript } from '../src/publish.js'

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-mirror-'))
  return {
    dir,
    config: {
      relay: { dir },
      archive: { dir: path.join(dir, 'archive') },
      wiki: { dir: path.join(dir, 'wiki') },
      publish: { dir: path.join(dir, 'published') },
    },
  }
}

const session = (id = 's1') => ({ harness: 'cindy', id, title: `会话 ${id}`, cwd: '/proj' })

const talk = (n, prefix = 'turn') =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    at: 1000 + i,
    parts: [{ kind: i % 2 === 0 ? 'user' : 'assistant', text: `${prefix}-${i}` }],
  }))

test('a cycle mirrors new turns into a published session', async () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(2), config })

  const reads = []
  const mirror = createMirror({
    config,
    turnsFor: (src) => {
      reads.push(`${src.harness}:${src.id}`)
      return talk(5)
    },
  })

  const result = await mirror.tick()
  assert.equal(reads.length, 1, 'one published session, one read')
  assert.equal(result.outcomes[0].appended, 3)
  assert.equal(readPublishedTranscript(config, s).total, 5)
})

test('the loop reads only published sessions, never every session', async () => {
  // This is the property that keeps the app responsive. A regression here would
  // reintroduce the freeze that took two rounds to find.
  const { config } = tempConfig()
  publish({ session: session('pub1'), turns: talk(1), config })
  publish({ session: session('pub2'), turns: talk(1), config })

  const reads = []
  const mirror = createMirror({
    config,
    // The caller is given a session and nothing else; it cannot enumerate.
    turnsFor: (src) => {
      reads.push(src.id)
      return talk(2)
    },
  })

  await mirror.tick()
  assert.deepEqual(reads.sort(), ['pub1', 'pub2'], 'exactly the published ones')
})

test('an unchanged session produces no write and no feed churn', async () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(3), config })
  const before = readMeta(config, s)

  const mirror = createMirror({ config, turnsFor: () => talk(3) })
  await mirror.tick()

  const after = readMeta(config, s)
  assert.equal(after.syncedAt, before.syncedAt, 'nothing changed, so nothing was touched')
})

test('a source that is no longer reported is marked gone, once', async () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(3), config })

  const logs = []
  const mirror = createMirror({ config, turnsFor: () => null, log: (m) => logs.push(m) })
  await mirror.tick()
  assert.equal(readMeta(config, s).sourceGone, true)
  assert.equal(logs.length, 1, 'the event is worth one line')

  // A second cycle must not repeat the announcement.
  await mirror.tick()
  assert.equal(logs.length, 1, 'a persistent condition is not a stream of alerts')
})

test('an unreadable source is not the same as a missing one', async () => {
  // A harness mid-write throws. Marking that as "gone" would stop mirroring a
  // session that is very much alive, and tell the reader the mirror is the last
  // copy when it is not.
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(2), config })

  const mirror = createMirror({
    config,
    turnsFor: () => {
      throw new Error('database is locked')
    },
  })
  await mirror.tick()

  assert.notEqual(readMeta(config, s).sourceGone, true, 'a transient failure must not become a permanent state')
  assert.equal(mirror.stats.failed, 1)

  // And it recovers on the next pass.
  const healthy = createMirror({ config, turnsFor: () => talk(4) })
  await healthy.tick()
  assert.equal(readPublishedTranscript(config, s).total, 4)
})

test('one failing session does not stop the others', async () => {
  const { config } = tempConfig()
  publish({ session: session('good'), turns: talk(1), config })
  publish({ session: session('bad'), turns: talk(1), config })

  const mirror = createMirror({
    config,
    turnsFor: (src) => {
      if (src.id === 'bad') throw new Error('boom')
      return talk(3)
    },
  })
  const result = await mirror.tick()

  assert.equal(readPublishedTranscript(config, session('good')).total, 3, 'the healthy one was still mirrored')
  assert.ok(result.outcomes.some((o) => o.ok === false))
})

test('the feed is rebuilt once per cycle, reflecting the new counts', async () => {
  const { config } = tempConfig()
  publish({ session: session('a'), turns: talk(1), config })
  const mirror = createMirror({ config, turnsFor: () => talk(4) })
  await mirror.tick()

  const feed = buildFeed(config)
  assert.equal(feed.published[0].turns, 4)
})

test('with nothing published, a cycle is a no-op', async () => {
  const { config } = tempConfig()
  const reads = []
  const mirror = createMirror({
    config,
    turnsFor: (src) => {
      reads.push(src.id)
      return talk(1)
    },
  })
  const result = await mirror.tick()
  assert.deepEqual(reads, [])
  assert.deepEqual(result.outcomes, [])
})

test('a cycle cannot overlap itself', async () => {
  // Two concurrent cycles would write the same turns and make `appended` a lie.
  const { config } = tempConfig()
  publish({ session: session(), turns: talk(1), config })

  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const mirror = createMirror({
    config,
    turnsFor: () => {
      // Block until the test releases, keeping the first cycle in flight.
      return new Promise((resolve) => gate.then(() => resolve(talk(2))))
    },
  })

  const first = mirror.tick()
  const second = await mirror.tick()
  assert.deepEqual(second, { skipped: 'in flight' })
  release()
  await first
})

test('a cycle count is recorded, so "is it running" is answerable', async () => {
  const { config } = tempConfig()
  const mirror = createMirror({ config, turnsFor: () => null })
  await mirror.tick()
  assert.equal(mirror.stats.cycles, 1)
  assert.ok(mirror.stats.lastCycleAt)
})
