// Publishing a session so another agent can subscribe to it.
//
// The design is "A publishes, B subscribes". What these tests guard is not that
// files appear, but the four things a reader will rely on:
//
//   1. the feed is the single entry point, and it is rebuilt from the per-session
//      records so a withdrawn publication really leaves it
//   2. publishing is idempotent - publishing twice must not duplicate the
//      transcript or move the published date
//   3. a source that has gone is reported as gone rather than silently frozen, so
//      a reader knows the mirror is now the only copy
//   4. credentials are redacted on the way out, including on re-publish, because
//      a published file is readable by every agent on the machine

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  publish,
  unpublish,
  readMeta,
  isPublished,
  buildFeed,
  writeFeed,
  feedPath,
  publishRoot,
  publishDir,
  syncPublished,
  readPublishedTranscript,
  publishedSessions,
  readCursor,
  writeCursor,
  publishedTranscriptPath,
} from '../src/publish.js'

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-pub-'))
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

const session = (over = {}) => ({
  harness: 'cindy',
  id: 'ba15424d',
  title: '角色页面 UI 重构',
  cwd: '/proj/loop',
  model: 'deepseek',
  ...over,
})

/** n turns, each identifiable. */
const talk = (n, prefix = 'turn') =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    at: 1000 + i,
    parts: [{ kind: i % 2 === 0 ? 'user' : 'assistant', text: `${prefix}-${i}` }],
  }))

/** All text of a session's published mirror, across its version files. */
function publishedArchiveText(config, session) {
  const read = readPublishedTranscript(config, session)
  if (!read) throw new Error('no published transcript')
  return read.turns.map((t) => JSON.stringify(t)).join('\n')
}

test('publishing writes a record, a transcript, and an entry in the feed', () => {
  const { config } = tempConfig()
  const s = session()
  const result = publish({ session: s, turns: talk(4), config })

  assert.equal(result.key, 'cindy:ba15424d')
  assert.ok(isPublished(config, s))

  const meta = readMeta(config, s)
  assert.equal(meta.harness, 'cindy')
  assert.equal(meta.sessionId, 'ba15424d')
  assert.equal(meta.turns, 4)
  assert.equal(meta.audience, '任何本机 Agent', 'publishing is broadcast, and it says so')

  const feed = buildFeed(config)
  assert.equal(feed.published.length, 1)
  assert.equal(feed.published[0].key, 'cindy:ba15424d')

  // The transcript is really readable, not just a path.
  const back = readPublishedTranscript(config, s)
  assert.equal(back.total, 4)
  assert.deepEqual(
    back.turns.map((t) => t.parts[0].text),
    ['turn-0', 'turn-1', 'turn-2', 'turn-3'],
  )
  fs.rmSync(fs.existsSync(path.join(config.relay.dir)) ? config.relay.dir : path.dirname(config.relay.dir), { recursive: true, force: true })
})

test('publishing twice does not duplicate turns or move the published date', () => {
  const { config } = tempConfig()
  const s = session()
  const first = publish({ session: s, turns: talk(3), config })
  const publishedAt = first.meta.publishedAt

  const second = publish({ session: s, turns: talk(3), config })
  assert.equal(second.meta.turns, 3)
  assert.equal(second.meta.publishedAt, publishedAt, 'the session was published then, not now')

  const back = readPublishedTranscript(config, s)
  assert.equal(back.total, 3, 'three turns, not six')
})

test('a grown session appends to the mirror, and the feed reports the new count', () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(2), config })
  publish({ session: s, turns: talk(6), config })

  const back = readPublishedTranscript(config, s)
  assert.equal(back.total, 6)
  const feed = buildFeed(config)
  assert.equal(feed.published[0].turns, 6)
})

test('withdrawing removes it from the feed but keeps the transcript', () => {
  // A reader that already holds the path must find a record, not a missing file:
  // "withdrawn" is not "never existed".
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(3), config })
  const result = unpublish(config, s)

  assert.equal(result.ok, true)
  assert.equal(isPublished(config, s), false)
  assert.equal(buildFeed(config).published.length, 0, 'the feed is what stops new readers')

  const dir = publishDir(config, s)
  assert.ok(fs.existsSync(path.join(dir, 'meta.withdrawn.json')), 'a record of the withdrawal stays')
  assert.ok(fs.existsSync(publishedTranscriptPath(config, s)), 'the transcript is not deleted')
})

test('withdrawing something never published is refused rather than pretended', () => {
  const { config } = tempConfig()
  const result = unpublish(config, session({ id: 'nope' }))
  assert.equal(result.ok, false)
  assert.match(result.error, /not published/)
})

test('a source that vanished is marked, not silently frozen', () => {
  // The mirror is now the only copy. A reader must be told that, or it will assume
  // it can go and look at the original.
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(3), config })

  const outcome = syncPublished(config, s, null)
  assert.equal(outcome.sourceGone, true)

  const feed = buildFeed(config)
  assert.equal(feed.published[0].sourceGone, true)
  // And the transcript is still there: the point of keeping it.
  assert.equal(readPublishedTranscript(config, s).total, 3)
})

test('syncing an unchanged session writes nothing and appends nothing', () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(4), config })
  const feedBefore = fs.readFileSync(feedPath(config), 'utf8')
  const syncedAt = readMeta(config, s).syncedAt

  const outcome = syncPublished(config, s, talk(4))
  assert.equal(outcome.appended, 0)
  assert.equal(readMeta(config, s).syncedAt, syncedAt, 'an unchanged sync must not touch the record')
  assert.equal(fs.readFileSync(feedPath(config), 'utf8'), feedBefore, 'nor the feed')
})

test('syncing a grown session reports how many turns are new', () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(3), config })
  const outcome = syncPublished(config, s, talk(7))
  assert.equal(outcome.appended, 4)
  assert.equal(readPublishedTranscript(config, s).total, 7)
})

test('syncing something not published is refused, not created', () => {
  // The mirror loop follows the feed. A stray key must not be able to create a
  // publication that nobody asked for.
  const { config } = tempConfig()
  const outcome = syncPublished(config, session({ id: 'unpublished' }), talk(2))
  assert.equal(outcome.ok, false)
  assert.equal(isPublished(config, session({ id: 'unpublished' })), false)
})

test('a credential in a published transcript is redacted', () => {
  const { config } = tempConfig()
  const s = session()
  const turns = [
    { role: 'user', at: 1, parts: [{ kind: 'user', text: 'key: sk-ant-api03-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE' }] },
  ]
  publish({ session: s, turns, config })

  // The mirror is a directory of version files, like the archive it copies. Reading
  // one path would raise EISDIR now, so the whole set is joined.
  const raw = publishedArchiveText(config, s)
  assert.ok(!raw.includes('sk-ant-api03-EEEE'), 'a published file is readable by every agent; it must be redacted')
})

test('a credential on a re-publish is also redacted', () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(2), config })
  const leaky = [...talk(2), { role: 'user', at: 9, parts: [{ kind: 'user', text: 'token sk-ant-api03-FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF' }] }]
  publish({ session: s, turns: leaky, config })

  const raw = publishedArchiveText(config, s)
  assert.ok(!raw.includes('sk-ant-api03-FFFF'), 'the appended line must be redacted too')
})

test('a title with a credential is redacted in the record and the feed', () => {
  const { config } = tempConfig()
  const s = session({ title: '用 sk-ant-api03-GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG 调试' })
  publish({ session: s, turns: talk(1), config })

  const meta = readMeta(config, s)
  assert.ok(!String(meta.title).includes('sk-ant-api03-GGGG'))
  const feed = fs.readFileSync(feedPath(config), 'utf8')
  assert.ok(!feed.includes('sk-ant-api03-GGGG'))
})

test('the feed is rebuilt from disk, so a hand-deleted directory disappears', () => {
  const { config } = tempConfig()
  publish({ session: session({ id: 'a' }), turns: talk(2), config })
  publish({ session: session({ id: 'b' }), turns: talk(2), config })
  assert.equal(buildFeed(config).published.length, 2)

  fs.rmSync(publishDir(config, session({ id: 'a' })), { recursive: true, force: true })
  assert.equal(buildFeed(config).published.length, 1, 'a dangling entry must not survive')
})

test('the feed orders newest publication first', () => {
  const { config } = tempConfig()
  publish({ session: session({ id: 'old' }), turns: talk(1), config })
  const older = readMeta(config, session({ id: 'old' }))
  // Rewrite the record with an earlier date, as a real publish would have.
  fs.writeFileSync(
    path.join(publishDir(config, session({ id: 'old' })), 'meta.json'),
    JSON.stringify({ ...older, publishedAt: '2020-01-01T00:00:00.000Z' }),
    'utf8',
  )
  publish({ session: session({ id: 'new' }), turns: talk(1), config })

  const feed = buildFeed(config)
  assert.equal(feed.published[0].key, 'cindy:new')
  assert.equal(feed.published[1].key, 'cindy:old')
})

test('a cursor records how far a reader got, and is per reader', () => {
  const { config } = tempConfig()
  const s = session()
  publish({ session: s, turns: talk(5), config })

  assert.equal(readCursor(config, s, 'claude:newtask'), null, 'an unknown reader has read nothing')
  writeCursor(config, s, 'claude:newtask', { turns: 5 })
  writeCursor(config, s, 'cindy:other', { turns: 2 })

  assert.equal(readCursor(config, s, 'claude:newtask').turns, 5)
  assert.equal(readCursor(config, s, 'cindy:other').turns, 2)
})

test('publishedSessions lists only what is still published', () => {
  const { config } = tempConfig()
  publish({ session: session({ id: 'keep' }), turns: talk(1), config })
  publish({ session: session({ id: 'drop' }), turns: talk(1), config })
  unpublish(config, session({ id: 'drop' }))

  const list = publishedSessions(config)
  assert.deepEqual(list.map((p) => p.id), ['keep'])
})

test('an install with nothing published answers with an empty feed', () => {
  const { config } = tempConfig()
  const feed = buildFeed(config)
  assert.deepEqual(feed.published, [])
  // writeFeed must create the directory rather than fail on it.
  const written = writeFeed(config)
  assert.ok(fs.existsSync(feedPath(config)))
  assert.deepEqual(written.published, [])
})

test('the published root is user-level, never inside a project', () => {
  const { config } = tempConfig()
  assert.equal(publishRoot(config), config.publish.dir)
  const fallback = publishRoot({ relay: { dir: config.relay.dir } })
  assert.ok(fallback.endsWith(path.join('.rakko-memo', 'published')) || fallback.includes('published'))
})

// "Keep this" and "publish this" are different sentences, and the difference is not
// where the file is - both store the whole transcript in the same place. It is
// whether the feed other agents read lists it.
//
// The temptation is to treat keeping as a weaker publication, which it is not: a kept
// session is one the user does not want shared, and putting it in the feed would be
// the exact disclosure they avoided.
test('a kept session is stored but absent from the feed', async () => {
  const { dir, config } = tempConfig()
  const s = session({ id: 'keep1' })
  const turns = talk(2)
  const published = publish({ session: s, turns, config, visibility: 'publish' })

  if (published.meta.visibility !== 'publish') throw new Error('publish should be published by default')
  const feedWith = buildFeed(config)
  assert.ok(feedWith.published.some((e) => e.key === 'cindy:keep1'), 'a published session is in the feed')

  // Now the same session, kept.
  publish({ session: s, turns, config, visibility: 'keep' })
  const feed = buildFeed(config)
  assert.equal(
    feed.published.some((e) => e.key === 'cindy:keep1'),
    false,
    'a kept session must not be readable by other agents',
  )
  // But the transcript is still there - that is what "kept" means.
  assert.ok(fs.existsSync(publishedTranscriptPath(config, s)), 'the transcript survives being kept')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('keeping a published session withdraws it from the feed', async () => {
  const { dir, config } = tempConfig()
  const s = session({ id: 'drop1' })
  const turns = talk(2)
  publish({ session: s, turns, config, visibility: 'publish' })
  publish({ session: s, turns, config, visibility: 'keep' })
  assert.equal(buildFeed(config).published.some((e) => e.key === 'cindy:drop1'), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('publishing a kept session makes it visible, and re-publishing changes nothing', async () => {
  const { dir, config } = tempConfig()
  const s = session({ id: 'later1' })
  const turns = talk(2)
  publish({ session: s, turns, config, visibility: 'keep' })
  assert.equal(buildFeed(config).published.length, 0)

  publish({ session: s, turns, config, visibility: 'publish' })
  assert.equal(buildFeed(config).published.length, 1)

  // A second publish without a visibility keeps it public: re-sharing must not
  // quietly take access away from agents that already have the path.
  publish({ session: s, turns, config })
  assert.equal(buildFeed(config).published.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a first write with no visibility is a publication, as it always was', async () => {
  // The field is new; every existing caller passes nothing and must keep working.
  const { dir, config } = tempConfig()
  const s = session({ id: 'compat1' })
  publish({ session: s, turns: talk(2), config })
  assert.equal(buildFeed(config).published.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})
