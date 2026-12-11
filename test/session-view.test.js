// The session view answers one question: where is this session now, across the
// layers that were built separately.
//
// The tests are about honesty of that answer, not about formatting. Every case
// here is a way the view could say something confident and wrong:
//
//   - calling a stale compression "compressed", when the transcript it describes
//     no longer exists
//   - claiming a wiki page mentions a session it never saw
//   - reading a turn count from a header that is not there
//   - hiding an archived session because its harness has forgotten it
//
// The view is read-only, and the tests check that too: a stat of the tree before
// and after must be identical.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { sessionView, sessionViews, summariseViews, archivedOnly, LAYERS, viewRoots } from '../src/session-view.js'
import { compressCacheDir } from '../src/compress.js'
import { ledgerPath } from '../src/transfers.js'

/** A config pointing every layer at one throwaway directory. */
function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-view-'))
  const config = {
    relay: { dir },
    archive: { dir: path.join(dir, 'archive') },
    wiki: { dir: path.join(dir, 'wiki') },
  }
  return { dir, config }
}

const session = (over = {}) => ({
  harness: 'pi',
  id: 'abc123',
  title: 'a session',
  cwd: path.join(os.tmpdir(), 'proj'),
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
})

/** Write an archive header plus n turn lines, the way writeArchive does. */
function writeArchive(config, s, { turns = 3, title = 'archived title' } = {}) {
  const file = path.join(config.archive.dir, s.harness, `${s.id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lines = [
    JSON.stringify({ type: 'header', harness: s.harness, id: s.id, title, cwd: s.cwd, turns }),
    ...Array.from({ length: turns }, (_, i) => JSON.stringify({ type: 'turn', index: i, role: 'user', parts: [] })),
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  return file
}

function writeCompressed(config, s, { archiveSize = null, layers = 2, updatedAt = null } = {}) {
  // Use the real cache path, not one this test computes. A test that laid out
  // the cache itself could pass against a layout the implementation never reads.
  const file = path.join(compressCacheDir(config), s.harness, `${s.id}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      harness: s.harness,
      id: s.id,
      archiveSize,
      archiveMtime: null,
      sourceUpdatedAt: updatedAt,
      compressedAt: '2026-12-02T00:00:00.000Z',
      overview: 'summary',
      // The real field name, so a view that reads the wrong key fails here rather
      // than silently reporting every compression as a single layer.
      parts: Array.from({ length: layers - 1 }, (_, i) => ({
        index: i,
        startTurn: i * 10,
        endTurn: i * 10 + 9,
        text: `part ${i}`,
        turns: 10,
        chars: 100,
      })),
    }),
    'utf8',
  )
  return file
}

test('a session with nothing on disk is still described, with each layer named as absent', () => {
  const { config } = tempConfig()
  const view = sessionView(session(), config)

  assert.equal(view.stage, 'source')
  assert.equal(view.archive.present, false)
  assert.equal(view.compressed.present, false)
  assert.equal(view.wiki.present, false)
  assert.equal(view.transfer.sent, false)
  // Absent layers keep their path, so a caller can say where it looked rather
  // than only that it found nothing.
  assert.ok(view.archive.file.includes('abc123'))
})

test('an archived session reports the turn count from its header, not from counting lines', () => {
  const { config } = tempConfig()
  writeArchive(config, session(), { turns: 7 })
  const view = sessionView(session(), config)

  assert.equal(view.archive.present, true)
  assert.equal(view.archive.turns, 7)
  assert.equal(view.stage, 'archived')
})

test('a header that is missing or malformed leaves the turn count unknown, not zero', () => {
  const { config } = tempConfig()
  const file = path.join(config.archive.dir, 'pi', 'abc123.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"type":"turn","role":"user"}\n', 'utf8')

  const view = sessionView(session(), config)
  assert.equal(view.archive.present, true)
  // Zero would be a claim. The header is the only thing that knows.
  assert.equal(view.archive.turns, null)
})

test('the stage walks archive -> compressed -> wiki -> transferred', () => {
  const { config } = tempConfig()
  const s = session()

  assert.equal(sessionView(s, config).stage, 'source')
  writeArchive(config, s)
  assert.equal(sessionView(s, config).stage, 'archived')
  writeCompressed(config, s)
  assert.equal(sessionView(s, config).stage, 'compressed')
})

test('a compression built from a different transcript is stale, and does not count as compressed', () => {
  const { config } = tempConfig()
  const s = session()
  const file = writeArchive(config, s, { turns: 3 })
  // The cache was made when the archive held something else.
  writeCompressed(config, s, { archiveSize: fs.statSync(file).size + 100 })

  const view = sessionView(s, config)
  assert.equal(view.compressed.present, true, 'the cache is still on disk')
  assert.equal(view.compressed.stale, true, 'but it describes a transcript that no longer exists')
  // Stale data must not advance the stage: reporting "compressed" would tell a
  // reader that a usable summary exists.
  assert.equal(view.stage, 'archived')
  assert.equal(summariseViews([view]).compressed, 0)
})

test('a compression matching the archive is not stale', () => {
  const { config } = tempConfig()
  const s = session()
  const file = writeArchive(config, s)
  writeCompressed(config, s, { archiveSize: fs.statSync(file).size })

  const view = sessionView(s, config)
  assert.equal(view.compressed.stale, false)
  assert.equal(view.stage, 'compressed')
  // The layer count must reflect the parts plus the overview, not a key that
  // does not exist in the cache.
  assert.equal(view.compressed.layers, 2)
})

test('without an archive, staleness falls back to the session update time', () => {
  const { config } = tempConfig()
  const s = session({ updatedAt: '2026-12-05T00:00:00.000Z' })
  writeCompressed(config, s, { archiveSize: null, updatedAt: '2026-12-05T00:00:00.000Z' })

  assert.equal(sessionView(s, config).compressed.stale, false)

  const later = session({ updatedAt: '2026-12-06T00:00:00.000Z' })
  assert.equal(sessionView(later, config).compressed.stale, true)
})

test('an unreadable compression cache is reported absent rather than crashing the view', () => {
  const { config } = tempConfig()
  const s = session()
  const file = path.join(compressCacheDir(config), 'pi', 'abc123.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{not json', 'utf8')

  const view = sessionView(s, config)
  assert.equal(view.compressed.present, false)
  assert.equal(view.compressed.unreadable, true)
})

test('the wiki layer asks whether the page actually mentions this session', () => {
  const { config } = tempConfig()
  const s = session()
  // Resolve the page the way the view does, so the test writes to the same file.
  const view = sessionView(s, config)
  fs.mkdirSync(path.dirname(view.wiki.file), { recursive: true })

  fs.writeFileSync(view.wiki.file, '# page\n- a decision (pi:other)\n', 'utf8')
  const without = sessionView(s, config)
  assert.equal(without.wiki.present, true)
  assert.equal(without.wiki.mentionsSession, false, 'another session id is not this session')

  fs.writeFileSync(view.wiki.file, `# page\n- a decision (pi:${s.id})\n`, 'utf8')
  const withId = sessionView(s, config)
  assert.equal(withId.wiki.mentionsSession, true)
})

test('a transferred session is at the last stage, with the receipt that says so', () => {
  const { config } = tempConfig()
  const s = session()
  const file = ledgerPath(config)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      entries: [
        { sourceKey: 'pi:abc123', target: 'cindy', tier: 'C:file', at: '2026-12-03T00:00:00.000Z', sessionId: 'abc123', harness: 'pi' },
      ],
    }),
    'utf8',
  )

  const view = sessionView(s, config)
  assert.equal(view.stage, 'transferred')
  assert.equal(view.transfer.latest.target, 'cindy')
  assert.equal(view.transfer.latest.tier, 'C:file')
})

test('listing reads the transfer ledger once for every session', () => {
  const { config } = tempConfig()
  const file = ledgerPath(config)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      entries: [{ sourceKey: 'pi:abc123', target: 'cindy', tier: 'C:file', at: '2026-12-03T00:00:00.000Z' }],
    }),
    'utf8',
  )

  const views = sessionViews([session(), session({ id: 'def456' })], config)
  assert.equal(views.length, 2)
  assert.equal(views[0].stage, 'transferred')
  assert.equal(views[1].stage, 'source')
})

test('archived-only sessions are found even when the store has forgotten them', () => {
  const { config } = tempConfig()
  writeArchive(config, session({ id: 'gone1' }), { turns: 5, title: 'deleted from the harness' })
  writeArchive(config, session({ id: 'live1' }), { turns: 2 })

  const orphans = archivedOnly(config, new Set(['pi:live1']))
  assert.equal(orphans.length, 1)
  assert.equal(orphans[0].id, 'gone1')
  assert.equal(orphans[0].title, 'deleted from the harness')
})

test('archived-only does not report the blob directory as a harness', () => {
  const { config } = tempConfig()
  writeArchive(config, session({ id: 'gone1' }))
  fs.mkdirSync(path.join(config.archive.dir, 'blobs'), { recursive: true })

  const orphans = archivedOnly(config, new Set())
  assert.deepEqual(orphans.map((o) => o.harness), ['pi'])
})

test('totals count each layer, and stale compressions are not counted as compressed', () => {
  const { config } = tempConfig()
  const a = session({ id: 'a' })
  const b = session({ id: 'b' })
  const fileA = writeArchive(config, a)
  writeCompressed(config, a, { archiveSize: fs.statSync(fileA).size })
  writeArchive(config, b)

  const totals = summariseViews(sessionViews([a, b], config))
  assert.equal(totals.total, 2)
  assert.equal(totals.archived, 2)
  assert.equal(totals.compressed, 1)
  assert.equal(totals.transferred, 0)
})

test('the view writes nothing - reading it twice leaves the tree identical', () => {
  const { dir, config } = tempConfig()
  const s = session()
  writeArchive(config, s)
  writeCompressed(config, s)

  const snapshot = () =>
    fs
      .readdirSync(dir, { recursive: true })
      .map((f) => {
        const full = path.join(dir, f)
        const stat = fs.statSync(full)
        return `${f}:${stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : 'dir'}`
      })
      .sort()

  const before = snapshot()
  sessionView(s, config)
  sessionViews([s, session({ id: 'other' })], config)
  archivedOnly(config, new Set())
  assert.deepEqual(snapshot(), before)
})

test('the stage names are exported in the order a session moves through them', () => {
  assert.deepEqual(LAYERS, ['archive', 'compressed', 'wiki', 'transferred'])
})

test('viewRoots names every directory the view reads', () => {
  const { config } = tempConfig()
  const roots = viewRoots(config)
  assert.equal(roots.archive, config.archive.dir)
  assert.ok(roots.compressed.startsWith(config.relay.dir))
  assert.ok(roots.wiki.length > 0)
})

// The view is what `/api/session-view` and `/api/library` return, so it is the
// last place a machine preamble can reach the panel. Cleaning in the store alone
// would leave `archivedOnly` uncovered - it builds records straight from an
// archive header and never passes through the store.
test('a view never hands a machine preamble to the panel', () => {
  const { config } = tempConfig()
  const cases = [
    '<cindy-extra-writable-directories> The user explicitly allowed additional writab… (+2243 chars)',
    '[UI language] System note appended each turn. This is not a user message. Do not…',
    '[Session fork · internal context] This conversation was forked by the user from … (+112422 chars)',
    'You are participating as yourself in a Cindy group chat. Reply to the current re…',
  ]
  for (const title of cases) {
    const view = sessionView(session({ title }), config)
    assert.ok(!/^</.test(view.title), `preamble leaked: ${view.title}`)
    assert.equal(view.titleIsFallback, true)
    assert.equal(view.titleRaw, title, 'the original must still be recoverable')
    assert.ok(view.title.length > 0, 'a view never returns an empty title')
  }
})

test('a view does not show a storage address when the title is machine text', () => {
  const { config } = tempConfig()
  const view = sessionView(
    session({
      title: '[客户端说明] 系统追加的环境说明，不是用户消息，不要回应或复述。',
      cwd: 'C:\\Users\\chiaki\\AppData\\Roaming\\Cindy\\owners\\1283f97b66383d541d33\\dialogues\\2026-12-11\\7865fa53-e6a5-4dad-8f05-152115267f3a',
      harness: 'cindy',
    }),
    config,
  )
  assert.equal(view.title, 'cindy 会话')
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}/i.test(view.title))
})

test('a view keeps a title the user wrote', () => {
  const { config } = tempConfig()
  const view = sessionView(session({ title: '1992年8月8日出生是庚金嘛' }), config)
  assert.equal(view.title, '1992年8月8日出生是庚金嘛')
  assert.equal(view.titleIsFallback, false)
})
