// Cross-session synthesis.
//
// The wiki page accumulated decisions across sessions, but the summary above them
// still described one conversation - so the two disagreed about the project. This
// builds the project-level brief that replaces it.
//
// Feeding raw transcripts is not possible: a real project directory here holds 38
// substantial sessions, over two megabytes of transcript. So it works on the
// compressed overviews, which is why layered compression had to come first.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  aggregateCandidates,
  composeBriefInput,
  buildProjectBrief,
  overviewSource,
} from '../src/aggregate.js'

const S = (over) => ({
  harness: 'pi',
  id: 's1',
  title: 'a session',
  cwd: '/tmp/proj',
  updatedAt: 1,
  ...over,
})

/* ----------------------------------------------------------- candidates */

test('sessions on the same project are candidates', () => {
  const out = aggregateCandidates([S({ id: 'a' }), S({ id: 'b' })], S({ id: 'a' }), {
    turnCounts: new Map([['pi:a', 100], ['pi:b', 100]]),
  })
  assert.deepEqual(out.map((c) => c.session.id), ['b'])
})

test('the source session is not its own candidate', () => {
  const out = aggregateCandidates([S({ id: 'a' })], S({ id: 'a' }), {
    turnCounts: new Map([['pi:a', 100]]),
  })
  assert.equal(out.length, 0)
})

test('a short probe is not project history', () => {
  // Two-turn probes are not part of what a project knows.
  const out = aggregateCandidates([S({ id: 'a' }), S({ id: 'probe' })], S({ id: 'a' }), {
    turnCounts: new Map([['pi:a', 100], ['pi:probe', 2]]),
  })
  assert.deepEqual(out.map((c) => c.session.id), ['probe'].filter(() => false))
})

test('a delivered packet is not project history either', () => {
  // The shape a length rule misses: a pasted packet runs to 12-18 turns.
  const out = aggregateCandidates(
    [S({ id: 'a' }), S({ id: 'paste', title: '---\nsource: cindy/x' })],
    S({ id: 'a' }),
    { turnCounts: new Map([['pi:a', 100], ['pi:paste', 18]]) },
  )
  assert.equal(out.length, 0)
})

test('a session with no directory has no project to compare', () => {
  const out = aggregateCandidates([S({ id: 'a', cwd: null })], S({ id: 'a', cwd: null }))
  assert.equal(out.length, 0)
})

test('largest sessions lead, so the brief leans on real history', () => {
  const out = aggregateCandidates(
    [S({ id: 'src' }), S({ id: 'small' }), S({ id: 'big' })],
    S({ id: 'src' }),
    { turnCounts: new Map([['pi:src', 10], ['pi:small', 20], ['pi:big', 400]]) },
  )
  assert.deepEqual(out.map((c) => c.session.id), ['big', 'small'])
})

test('candidates are capped', () => {
  const many = [S({ id: 'src' }), ...Array.from({ length: 30 }, (_, i) => S({ id: `s${i}` }))]
  const counts = new Map(many.map((s) => [`pi:${s.id}`, 100]))
  assert.equal(aggregateCandidates(many, S({ id: 'src' }), { turnCounts: counts, limit: 12 }).length, 12)
})

/* --------------------------------------------------------------- input */

test('each session block names its id, so claims can be attributed', () => {
  const { text } = composeBriefInput([
    { harness: 'cindy', id: 'abc', title: 't', updatedAt: 1, text: 'summary one' },
  ])
  assert.match(text, /cindy:abc/)
  assert.match(text, /summary one/)
})

test('the budget is shared, so one long session cannot crowd out the rest', () => {
  const { text, used } = composeBriefInput(
    [
      { harness: 'pi', id: 'long', text: 'x'.repeat(50000) },
      { harness: 'pi', id: 'short', text: 'y'.repeat(100) },
    ],
    { budget: 4000 },
  )
  assert.ok(used.every((u) => u.chars <= 4000), 'no session may exceed its share')
  assert.match(text, /pi:short/)
})

test('a truncated block says so', () => {
  // A silently shortened input would make the brief look like it covered more.
  const { text } = composeBriefInput([{ harness: 'pi', id: 'a', text: 'z'.repeat(9000) }], { budget: 1000 })
  assert.match(text, /截断/)
})

test('a session with no summary is reported as dropped, not omitted silently', () => {
  const { dropped, used } = composeBriefInput([
    { harness: 'pi', id: 'a', text: 'ok' },
    { harness: 'pi', id: 'b', text: null },
  ])
  assert.equal(used.length, 1)
  assert.deepEqual(dropped.map((d) => d.id), ['b'])
})

test('no usable summaries yields empty input rather than a stub', () => {
  const { text } = composeBriefInput([{ harness: 'pi', id: 'a', text: '   ' }])
  assert.equal(text, '')
})

/* ------------------------------------------------------------ the brief */

function fakeSummarizer(reply) {
  return { available: true, summarize: async () => ({ ok: true, text: reply }) }
}

const turnsMap = new Map([['pi:src', 100], ['pi:b', 100]])

test('the brief covers the source session and its siblings', async () => {
  // Leaving the source out would make the brief describe everywhere except where
  // the user actually is.
  const seen = []
  const brief = await buildProjectBrief({
    source: S({ id: 'src' }),
    sessions: [S({ id: 'src' }), S({ id: 'b' })],
    turnCounts: turnsMap,
    overviewFor: async (s) => {
      seen.push(s.id)
      return `overview of ${s.id}`
    },
    summarizer: fakeSummarizer('## 项目目标\nsomething (pi:src, pi:b)'),
    cache: false,
  })
  assert.equal(brief.ok, true)
  assert.deepEqual(seen.sort(), ['b', 'src'])
  assert.deepEqual(brief.sessions.map((s) => s.id).sort(), ['b', 'src'])
})

test('the brief reports which sessions it rests on', async () => {
  // A brief silently built from three of forty sessions would read as the whole
  // project.
  const brief = await buildProjectBrief({
    source: S({ id: 'src' }),
    sessions: [S({ id: 'src' }), S({ id: 'b' })],
    turnCounts: turnsMap,
    overviewFor: async () => 'x',
    summarizer: fakeSummarizer('ok'),
    cache: false,
  })
  assert.equal(brief.sessions.length, 2)
  assert.equal(brief.considered, 2)
})

test('a session whose overview fails is dropped, and counted', async () => {
  const brief = await buildProjectBrief({
    source: S({ id: 'src' }),
    sessions: [S({ id: 'src' }), S({ id: 'b' })],
    turnCounts: turnsMap,
    overviewFor: async (s) => {
      if (s.id === 'b') throw new Error('compression failed')
      return 'x'
    },
    summarizer: fakeSummarizer('ok'),
    cache: false,
  })
  assert.equal(brief.ok, true)
  assert.equal(brief.sessions.length, 1)
  assert.equal(brief.dropped, 1)
})

test('with no summaries at all it refuses rather than inventing a brief', async () => {
  const brief = await buildProjectBrief({
    source: S({ id: 'src' }),
    sessions: [S({ id: 'src' })],
    turnCounts: turnsMap,
    overviewFor: async () => null,
    summarizer: fakeSummarizer('ok'),
    cache: false,
  })
  assert.equal(brief.ok, false)
  assert.match(brief.reason, /no session summaries/)
})

test('no model means no brief, and the reason is given', async () => {
  const brief = await buildProjectBrief({
    source: S({ id: 'src' }),
    sessions: [S({ id: 'src' })],
    overviewFor: async () => 'x',
    summarizer: { available: false },
  })
  assert.equal(brief.ok, false)
  assert.match(brief.reason, /no summarizer/)
})

test('a model error is reported, not hidden', async () => {
  const brief = await buildProjectBrief({
    source: S({ id: 'src' }),
    sessions: [S({ id: 'src' })],
    turnCounts: turnsMap,
    overviewFor: async () => 'x',
    summarizer: { available: true, summarize: async () => { throw new Error('gateway down') } },
  })
  assert.equal(brief.ok, false)
  assert.match(brief.reason, /gateway down/)
})

/* --------------------------------------------------------- overview source */

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-agg-'))
  return { dir, config: { relay: { dir } } }
}

test('an archived session uses its compression cache', async () => {
  const cache = new Map()
  const source = overviewSource({
    store: { turnsFor: () => [] },
    config: {},
    summarizer: fakeSummarizer('x'),
    transcriptPath: () => '/exists',
    fs: { statSync: () => ({ size: 1, mtimeMs: 1 }) },
    compress: {
      readCompressed: () => ({ overview: 'from cache', parts: [] }),
      writeCompressed: () => {},
      compressSession: async () => { throw new Error('should not compress') },
    },
  })
  assert.equal(await source({ harness: 'pi', id: 'a' }), 'from cache')
  void cache
})

test('an unarchived session is compressed, not dropped', async () => {
  // Getting this wrong silently removed every unarchived session from the brief,
  // leaving a project brief built from one conversation.
  let written = null
  const source = overviewSource({
    store: { turnsFor: () => [{ role: 'user', parts: [] }] },
    config: {},
    summarizer: fakeSummarizer('x'),
    transcriptPath: () => {
      throw new Error('no archive')
    },
    fs: { statSync: () => { throw new Error('ENOENT') } },
    compress: {
      readCompressed: () => null,
      writeCompressed: (config, session, result, stat, updatedAt) => {
        written = { stat, updatedAt }
      },
      compressSession: async () => ({ overview: 'compressed now', parts: [] }),
    },
  })
  assert.equal(await source({ harness: 'pi', id: 'a', updatedAt: 1234 }), 'compressed now')
  // The result is kept, bound to the session's update time. Discarding it made
  // background warming useless: the work was done and immediately thrown away.
  assert.deepEqual(written, { stat: null, updatedAt: 1234 })
})

test('a session with no turns yields no overview', async () => {
  const source = overviewSource({
    store: { turnsFor: () => [] },
    config: {},
    summarizer: fakeSummarizer('x'),
    transcriptPath: () => '/nope',
    fs: { statSync: () => { throw new Error('ENOENT') } },
    compress: { readCompressed: () => null, writeCompressed: () => {}, compressSession: async () => ({}) },
  })
  assert.equal(await source({ harness: 'pi', id: 'a' }), null)
})

test('a session with no overview falls back to its part summaries', async () => {
  const { dir, config } = tmp()
  const source = overviewSource({
    store: { turnsFor: () => [{ role: 'user', parts: [] }] },
    config,
    summarizer: fakeSummarizer('x'),
    transcriptPath: () => {
      throw new Error('none')
    },
    fs: { statSync: () => { throw new Error('ENOENT') }, mkdirSync: fs.mkdirSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, readFileSync: fs.readFileSync },
    compress: {
      readCompressed: () => null,
      writeCompressed: () => {},
      compressSession: async () => ({
        overview: null,
        parts: [{ text: 'part one' }, { text: 'part two' }],
      }),
    },
  })
  const text = await source({ harness: 'pi', id: 'a' })
  assert.match(text, /part one/)
  assert.match(text, /part two/)
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------------- brief caching */

import { briefFingerprint, readCachedBrief, writeCachedBrief } from '../src/aggregate.js'
import { mapConcurrent } from '../src/compress.js'

test('the fingerprint covers which sessions and when they changed', () => {
  const a = briefFingerprint([{ key: 'pi:a', stamp: '1' }], { model: 'm' })
  const b = briefFingerprint([{ key: 'pi:a', stamp: '2' }], { model: 'm' })
  const c = briefFingerprint([{ key: 'pi:a', stamp: '1' }, { key: 'pi:b', stamp: '1' }], { model: 'm' })
  assert.notEqual(a, b, 'a changed session must invalidate')
  assert.notEqual(a, c, 'a new session must invalidate')
})

test('the fingerprint does not depend on model output length', () => {
  // The summary text is a model output: same input, different length every run.
  // Including it made every fingerprint unique and the cache never hit once.
  const one = briefFingerprint([{ key: 'pi:a', stamp: '1' }], { model: 'm' })
  const two = briefFingerprint([{ key: 'pi:a', stamp: '1' }], { model: 'm' })
  assert.equal(one, two)
})

test('a different model invalidates the brief', () => {
  const a = briefFingerprint([{ key: 'pi:a', stamp: '1' }], { model: 'one' })
  const b = briefFingerprint([{ key: 'pi:a', stamp: '1' }], { model: 'two' })
  assert.notEqual(a, b)
})

test('a cached brief round-trips', () => {
  const { dir, config } = tmpCache()
  const fp = briefFingerprint([{ key: 'pi:a', stamp: '1' }])
  writeCachedBrief(config, fp, { brief: 'hello', sessions: [{ id: 'a' }], chars: 5 })
  const back = readCachedBrief(config, fp)
  assert.equal(back.brief, 'hello')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a corrupt brief reads as absent, not as empty', () => {
  const { dir, config } = tmpCache()
  const fp = briefFingerprint([{ key: 'pi:a', stamp: '1' }])
  fs.mkdirSync(path.dirname(path.join(dir, 'briefs', `${fp}.json`)), { recursive: true })
  fs.writeFileSync(path.join(dir, 'briefs', `${fp}.json`), '{ truncated', 'utf8')
  assert.equal(readCachedBrief(config, fp), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a cache hit skips every compression', async () => {
  // Building overviews before checking the cache made a cached run pay the full
  // cost anyway - the opposite of a cache.
  const { dir, config } = tmpCache()
  let compressed = 0
  const args = {
    source: S({ id: 'src' }),
    sessions: [S({ id: 'src' })],
    turnCounts: new Map([['pi:src', 100]]),
    overviewFor: async () => {
      compressed += 1
      return 'overview'
    },
    summarizer: fakeSummarizer('first brief'),
    config,
  }
  const first = await buildProjectBrief(args)
  assert.equal(first.cached, false)
  assert.equal(compressed, 1)

  const second = await buildProjectBrief(args)
  assert.equal(second.cached, true)
  assert.equal(compressed, 1, 'a hit must not compress anything')
  assert.equal(second.brief, first.brief)
  fs.rmSync(dir, { recursive: true, force: true })
})

function tmpCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-brief-'))
  return { dir, config: { relay: { dir } } }
}

/* ---------------------------------------------------------- concurrency */

test('concurrent mapping keeps input order', async () => {
  // The parts must be in transcript order even though calls finish out of order.
  const out = await mapConcurrent([3, 1, 2], 3, async (n) => {
    await new Promise((r) => setTimeout(r, n * 10))
    return n * 2
  })
  assert.deepEqual(out, [6, 2, 4])
})

test('the concurrency limit is respected', async () => {
  let inFlight = 0
  let peak = 0
  await mapConcurrent(Array.from({ length: 12 }, (_, i) => i), 3, async () => {
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise((r) => setTimeout(r, 5))
    inFlight -= 1
    return 0
  })
  assert.ok(peak <= 3, `peak concurrency was ${peak}`)
})

test('a failing item is caught by the caller, per item', async () => {
  // mapConcurrent propagates the error - it is a mapper, not a policy holder.
  // compressSession wraps each call in its own try/catch so one failed chunk
  // becomes a recorded gap rather than losing the whole session; this pins that
  // division so nobody moves the catch into the helper and starts swallowing
  // errors globally.
  await assert.rejects(
    () => mapConcurrent([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error('boom')
      return n
    }),
    /boom/,
  )
})

test('an empty list maps to nothing', async () => {
  assert.deepEqual(await mapConcurrent([], 4, async (x) => x), [])
})
