// A handoff takes about a minute, and the panel could not say what was happening
// during it: one line, "生成中…（可能需要几十秒）", then silence until it finished. A
// slow handoff was indistinguishable from a hung one.
//
// The queue exists to answer "which stage is it on", and these tests are about the
// three ways that answer can be wrong:
//
//   - a stage left running after the work returned, so the panel still says
//     进行中 under a result that already arrived
//   - a failure that names no stage, leaving the reader with an error and no idea
//     which step failed
//   - a finished job kept forever, which grows without bound and answers nothing
//
// Plus the property that makes it usable at all: `start` must return immediately.
// Waiting for the work there would be the same silence in a new shape.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createJobQueue, HANDOFF_STAGES } from '../src/jobs.js'

/** A promise plus the calls that settle it, for ordering assertions by hand. */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Let the microtask queue drain, so a started job has run to its first await. */
const tick = () => new Promise((resolve) => setImmediate(resolve))

test('start returns an id before any work happens', async () => {
  const queue = createJobQueue()
  const gate = deferred()
  const id = queue.start({ key: 'pi:1', target: 'claude' }, () => gate.promise)

  assert.equal(typeof id, 'string')
  const job = queue.get(id)
  assert.equal(job.running, true, 'the job is running before its work resolves')
  // Every stage is pending, because nothing has been announced yet.
  assert.deepEqual(
    job.stages.map((s) => s.state),
    HANDOFF_STAGES.map(() => 'pending'),
  )

  gate.resolve({ ok: true })
  await tick()
  assert.equal(queue.get(id).running, false)
})

test('each stage is announced when it starts and when it ends', async () => {
  const queue = createJobQueue()
  const seen = []
  const id = queue.start({ key: 'pi:1', target: 'claude' }, async (p) => {
    for (const stage of HANDOFF_STAGES) {
      p.stage(stage.id)
      seen.push(queue.get(id).stages.find((s) => s.id === stage.id).state)
      await tick()
      p.done(stage.id)
    }
    return { ok: true }
  })
  await tick()
  await tick()
  await tick()
  await tick()

  assert.deepEqual(seen, ['running', 'running', 'running'])
  const job = queue.get(id)
  assert.deepEqual(
    job.stages.map((s) => s.state),
    HANDOFF_STAGES.map(() => 'done'),
    'every stage is done once the work returned',
  )
})

test('a stage left running when the work returns is marked done, not left running', async () => {
  // This is the failure that looks like a hang: the result has arrived, but the
  // panel still shows the last stage as 进行中 and the reader waits for nothing.
  const queue = createJobQueue()
  const id = queue.start({ key: 'pi:1', target: 'claude' }, async (p) => {
    p.stage('brief')
    p.done('brief')
    p.stage('packet')
    return { ok: true }
  })
  await tick()
  const job = queue.get(id)
  assert.equal(job.running, false)
  assert.equal(job.stages.find((s) => s.id === 'packet').state, 'done')
  assert.equal(job.current, null)
})

test('a failure names the stage that failed', async () => {
  const queue = createJobQueue()
  const id = queue.start({ key: 'pi:1', target: 'claude' }, async (p) => {
    p.stage('brief')
    p.done('brief')
    p.stage('packet')
    throw new Error('summariser timed out')
  })
  await tick()
  const job = queue.get(id)
  assert.equal(job.error, 'summariser timed out')
  assert.equal(job.stages.find((s) => s.id === 'packet').state, 'failed')
  assert.equal(job.stages.find((s) => s.id === 'packet').note, 'summariser timed out')
  assert.equal(job.stages.find((s) => s.id === 'brief').state, 'done', 'earlier stages keep their state')
})

test('a rejected job does not throw at the caller', async () => {
  // Nothing is awaiting the run, so an unhandled rejection would crash the process
  // rather than show up as a failed job.
  const queue = createJobQueue()
  queue.start({ key: 'pi:1', target: 'claude' }, () => Promise.reject(new Error('nope')))
  await tick()
  await tick()
  // Reaching here without an unhandled rejection is the assertion.
  assert.ok(true)
})

test('a note is attached to the stage that is running', async () => {
  const queue = createJobQueue()
  const gate = deferred()
  const id = queue.start({ key: 'pi:1', target: 'claude' }, async (p) => {
    p.stage('packet')
    p.note('压缩 24 段')
    await gate.promise
  })
  await tick()
  assert.equal(queue.get(id).stages.find((s) => s.id === 'packet').note, '压缩 24 段')
  gate.resolve()
})

test('a finished job is dropped after the keep window, and not before', async () => {
  let clock = 1_000_000
  const queue = createJobQueue({ now: () => clock })
  const id = queue.start({ key: 'pi:1', target: 'claude' }, async () => ({ ok: true }))
  await tick()
  assert.ok(queue.get(id), 'a just-finished job is still readable, for a late poll')

  clock += 4 * 60 * 1000
  queue.sweep()
  assert.ok(queue.get(id), 'four minutes is inside the window')

  clock += 2 * 60 * 1000
  queue.sweep()
  assert.equal(queue.get(id), null, 'six minutes is past it')
})

test('an unknown id is null, not an empty job', async () => {
  // The route turns null into a 404, which is what tells a poll to stop waiting.
  const queue = createJobQueue()
  assert.equal(queue.get('job-nope'), null)
  assert.equal(queue.get(undefined), null)
})

test('the job a caller reads cannot be mutated into a different state', async () => {
  const queue = createJobQueue()
  const gate = deferred()
  const id = queue.start({ key: 'pi:1', target: 'claude' }, async (p) => {
    p.stage('brief')
    await gate.promise
  })
  await tick()
  const first = queue.get(id)
  first.stages[0].state = 'failed'
  first.running = false
  const second = queue.get(id)
  assert.equal(second.stages[0].state, 'running', 'mutating the copy must not change the job')
  assert.equal(second.running, true)
  gate.resolve()
})

test('every stage has a label, so the panel never prints a raw id', () => {
  for (const stage of HANDOFF_STAGES) {
    assert.ok(stage.id && stage.label, `incomplete stage: ${JSON.stringify(stage)}`)
    // `brief` / `packet` / `deliver` are keys, not words to show a person.
    assert.ok(!/^[a-z]+$/.test(stage.label), `stage label looks like an id: ${stage.label}`)
  }
})
