// The empty screen said one thing for three different situations.
//
// "还没读到会话。检查「来源」里有没有可读的 harness" was shown whether a source was
// broken, merely not installed, or fine and empty. Those need different actions -
// update a manifest, use the agent once, or nothing at all - and only the first is
// something going wrong. A screen that cannot tell them apart sends the reader to
// the wrong place.

import assert from 'node:assert/strict'
import test from 'node:test'

import { classifySources, emptyCase, ABSENT } from '../ui/empty-state.js'

const source = (over) => ({ name: 'x', ok: true, error: null, sessions: 10, ...over })

test('a source that was found and cannot be parsed is a defect', () => {
  const { unreadable, absent, readable } = classifySources([
    source({ id: 'claude', ok: false, error: 'Unexpected token < in JSON at position 0' }),
  ])
  assert.equal(unreadable.length, 1)
  assert.equal(absent.length, 0)
  assert.equal(readable.length, 0)
})

test('a source that was looked for and is not there is not a defect', () => {
  const { unreadable, absent } = classifySources([source({ id: 'pi', ok: false, error: ABSENT })])
  assert.equal(unreadable.length, 0, 'missing storage is not something to fix')
  assert.equal(absent.length, 1)
})

test('an unexplained failure is read as absent rather than corrupt', () => {
  // `harnessStatus` can report ok:false with a null error. Filing that as broken
  // would tell a fresh install that its storage had failed.
  const { unreadable, absent } = classifySources([source({ ok: false, error: null })])
  assert.equal(unreadable.length, 0)
  assert.equal(absent.length, 1)
})

test('an error carrying extra detail is treated as a real failure', () => {
  // The absent case is an exact value, not a prefix: something that found files and
  // then failed on them must not be quietly filed under "not installed".
  const { unreadable } = classifySources([source({ ok: false, error: `${ABSENT}: /x/y` })])
  assert.equal(unreadable.length, 1)
})

test('a broken source outranks a missing one', () => {
  // Both are true at once on a machine missing one agent and unable to parse
  // another. The broken one is the only one that needs action, so it is what the
  // screen leads with.
  const harnesses = [
    source({ id: 'pi', ok: false, error: ABSENT }),
    source({ id: 'claude', ok: false, error: 'parse error' }),
  ]
  assert.equal(emptyCase(harnesses), 'unreadable')
})

test('no manifests at all is its own case', () => {
  // Without this the screen would say "找不到任何会话", which implies it looked and
  // found none - when in fact it has no descriptions of where to look.
  assert.equal(emptyCase([]), 'no-manifests')
  assert.equal(emptyCase(null), 'no-manifests')
  assert.equal(emptyCase(undefined), 'no-manifests')
})

test('sources that are all missing is absent', () => {
  assert.equal(emptyCase([source({ ok: false, error: ABSENT })]), 'absent')
})

test('sources that read fine but hold nothing is empty', () => {
  // The one case where nothing is wrong and nothing needs doing.
  assert.equal(emptyCase([source({ ok: true, sessions: 0 })]), 'empty')
  assert.equal(emptyCase([source({ ok: true, sessions: 0 }), source({ id: 'b', ok: true, sessions: 0 })]), 'empty')
})

test('one working source among missing ones is still "empty", not "absent"', () => {
  // The screen should list the sessions that exist. Calling this "absent" would
  // describe a machine that has sessions as one that has none.
  const harnesses = [source({ ok: true, sessions: 3 }), source({ id: 'b', ok: false, error: ABSENT })]
  assert.equal(emptyCase(harnesses), 'empty')
})

test('junk input does not throw', () => {
  for (const input of [null, undefined, [], 'nope', 42, [{}], [{ ok: false }]]) {
    assert.doesNotThrow(() => classifySources(input))
    assert.doesNotThrow(() => emptyCase(input))
  }
})

// The empty screen shows where a source was looked for. A template like
// `{appData}/Cindy/cindy-*.db` is not a place the reader can go and check, so the
// server expands it - and `probe.files` is empty in exactly the case where the path
// is needed, which is why the patterns are expanded separately.
test('harnessStatus reports expanded paths, not only templates', async () => {
  const { Store } = await import('../src/store.js')
  const path = await import('node:path')
  const store = new Store({ manifestDir: path.join(process.cwd(), 'manifests') }).init()
  for (const h of store.harnessStatus()) {
    assert.ok(Array.isArray(h.lookedIn), `${h.id} must report where it looked`)
    assert.equal(h.lookedIn.length, h.paths.length, `${h.id} must report one path per template`)
    for (const p of h.lookedIn) {
      assert.ok(!/\\{\\w+\\}/.test(p), `${h.id} still shows an unexpanded placeholder: ${p}`)
      assert.ok(!/[\\\\/][\\\\/]/.test(p.replace(/^[A-Za-z]:/, '')), `${h.id} mixes separators: ${p}`)
    }
  }
})
