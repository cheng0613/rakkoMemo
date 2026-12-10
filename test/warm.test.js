// Background warming after a successful transfer.
//
// Compression costs model calls, so warming on startup would spend quota on
// projects nobody asked about. A completed transfer is the evidence that a project
// matters. Three properties matter more than throughput: it must never block the
// handoff, it must retry transient failures, and it must not compress the same
// session twice at once.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { warmTargets, createWarmer, warmAfterTransfer } from '../src/warm.js'

const S = (over) => ({
  harness: 'pi',
  id: 's1',
  title: 'a session',
  cwd: '/tmp/proj',
  updatedAt: 1,
  ...over,
})

/* -------------------------------------------------------------- targets */

test('the source session is not warmed', () => {
  // It was just compressed to build the brief; doing it again is waste.
  const out = warmTargets([S({ id: 'a' })], S({ id: 'a' }), { turnCounts: new Map([['pi:a', 100]]) })
  assert.equal(out.length, 0)
})

test('short probes and delivered packets are not warmed', () => {
  // Warming noise spends quota on nothing.
  const out = warmTargets(
    [S({ id: 'src' }), S({ id: 'probe' }), S({ id: 'paste', title: '---\nsource: cindy/x' })],
    S({ id: 'src' }),
    { turnCounts: new Map([['pi:src', 100], ['pi:probe', 2], ['pi:paste', 18]]) },
  )
  assert.equal(out.length, 0)
})

test('larger sessions are warmed first', () => {
  // They are what a later brief leans on, and their absence costs the most time.
  const out = warmTargets(
    [S({ id: 'src' }), S({ id: 'small' }), S({ id: 'big' })],
    S({ id: 'src' }),
    { turnCounts: new Map([['pi:src', 10], ['pi:small', 20], ['pi:big', 400]]) },
  )
  assert.deepEqual(out.map((t) => t.session.id), ['big', 'small'])
})

test('warming is capped', () => {
  const many = [S({ id: 'src' }), ...Array.from({ length: 30 }, (_, i) => S({ id: `s${i}` }))]
  const counts = new Map(many.map((s) => [`pi:${s.id}`, 100]))
  assert.equal(warmTargets(many, S({ id: 'src' }), { turnCounts: counts, limit: 5 }).length, 5)
})

/* --------------------------------------------------------------- queue */

const settle = () => new Promise((r) => setTimeout(r, 30))

test('adding work returns immediately', () => {
  // The caller is a finishing handoff; waiting on warming would make it slower
  // for no benefit.
  const warmer = createWarmer({
    overviewFor: async () => {
      await new Promise((r) => setTimeout(r, 500))
    },
  })
  const started = Date.now()
  warmer.add([S({ id: 'a' }), S({ id: 'b' })])
  assert.ok(Date.now() - started < 100, 'add must not block')
})

test('the queue drains and reports completion', async () => {
  const done = []
  const warmer = createWarmer({
    overviewFor: async (s) => {
      done.push(s.id)
      return 'ok'
    },
  })
  warmer.add([S({ id: 'a' }), S({ id: 'b' })])
  await warmer.idle()
  assert.deepEqual(done.sort(), ['a', 'b'])
  assert.equal(warmer.stats().done, 2)
})

test('a failing session does not stop the queue', async () => {
  // One bad session must not leave every other one cold.
  const done = []
  const warmer = createWarmer({
    overviewFor: async (s) => {
      if (s.id === 'bad') throw new Error('always fails')
      done.push(s.id)
      return 'ok'
    },
    maxAttempts: 2,
    baseDelayMs: 1,
  })
  warmer.add([S({ id: 'bad' }), S({ id: 'good' })])
  await warmer.idle()
  assert.deepEqual(done, ['good'])
  assert.equal(warmer.stats().failed, 1)
})

test('a transient failure is retried', async () => {
  let attempts = 0
  const warmer = createWarmer({
    overviewFor: async () => {
      attempts += 1
      if (attempts < 3) throw new Error('rate limited')
      return 'ok'
    },
    maxAttempts: 3,
    baseDelayMs: 1,
  })
  warmer.add([S({ id: 'a' })])
  await warmer.idle()
  assert.equal(attempts, 3, 'it should have been retried until it succeeded')
  assert.equal(warmer.stats().done, 1)
  assert.equal(warmer.stats().failed, 0)
})

test('retries stop at the cap rather than hammering a broken gateway', async () => {
  let attempts = 0
  const warmer = createWarmer({
    overviewFor: async () => {
      attempts += 1
      throw new Error('down')
    },
    maxAttempts: 3,
    baseDelayMs: 1,
  })
  warmer.add([S({ id: 'a' })])
  await warmer.idle()
  assert.equal(attempts, 3)
})

test('backoff grows between attempts', async () => {
  const delays = []
  const warmer = createWarmer({
    overviewFor: async () => {
      throw new Error('down')
    },
    maxAttempts: 3,
    baseDelayMs: 1000,
    // Only backoff waits are long; idle()'s own polling sleep is short. Recording
    // everything would mix the two and measure the wrong thing.
    sleep: async (ms) => {
      if (ms >= 900) delays.push(ms)
      await new Promise((r) => setTimeout(r, 5))
    },
  })
  warmer.add([S({ id: 'a' })])
  await warmer.idle()
  assert.deepEqual(delays, [1000, 2000], 'a fixed delay would reproduce the same rejection')
})

test('the same session is queued once', () => {
  // Two transfers of the same project must not compress it twice at once.
  const warmer = createWarmer({ overviewFor: async () => 'ok' })
  warmer.add([S({ id: 'a' })])
  const second = warmer.add([S({ id: 'a' })])
  assert.equal(second, 0)
  assert.equal(warmer.stats().skipped, 1)
})

test('concurrency is bounded', async () => {
  let inFlight = 0
  let peak = 0
  const warmer = createWarmer({
    concurrency: 2,
    overviewFor: async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 10))
      inFlight -= 1
      return 'ok'
    },
  })
  warmer.add(Array.from({ length: 6 }, (_, i) => S({ id: `s${i}` })))
  await warmer.idle()
  assert.ok(peak <= 2, `peak was ${peak}`)
  void settle
})

/* ---------------------------------------------------- the one-line call */

test('warming never throws, even when the store is broken', () => {
  // A warm-up that can fail the handoff is worse than no warm-up.
  const warmer = createWarmer({ overviewFor: async () => 'ok' })
  const queued = warmAfterTransfer({
    warmer,
    store: { sessions: null },
    session: S({ id: 'src' }),
  })
  assert.equal(queued, 0)
})

test('a session with no directory warms nothing', () => {
  const warmer = createWarmer({ overviewFor: async () => 'ok' })
  assert.equal(warmAfterTransfer({ warmer, store: { sessions: [] }, session: S({ cwd: null }) }), 0)
})

test('the queued count is returned so the caller can report it', () => {
  const warmer = createWarmer({ overviewFor: async () => 'ok' })
  const queued = warmAfterTransfer({
    warmer,
    store: { sessions: [S({ id: 'src' }), S({ id: 'b' })] },
    session: S({ id: 'src' }),
    turnCounts: new Map([['pi:src', 100], ['pi:b', 100]]),
  })
  assert.equal(queued, 1)
})
