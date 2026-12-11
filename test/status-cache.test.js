// Status computed beside the render, and the badge that must not be guessed.
//
// A session's status needs its last few turns: 1840ms for one project of 84 sessions
// on this machine, because it opens 84 transcripts. Paying that before replying is
// what made the panel feel frozen; the list itself is 2ms.
//
// So the list is sent without statuses and a second request fills them in. The whole
// risk of that design is one row: a session whose status has not arrived. If it is
// drawn as 空闲 the screen asserts something nobody checked, and 空闲 is exactly the
// label that hid 87 unanswered sessions before they were measured.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createStatusCache } from '../src/status-cache.js'

test('a cached status is returned only while the session is unchanged', () => {
  const cache = createStatusCache()
  cache.set('a', '100', { state: 'idle' })
  assert.deepEqual(cache.get('a', '100'), { state: 'idle' })
  // The session moved: the status describes a conversation that no longer exists.
  assert.equal(cache.get('a', '200'), undefined)
})

test('a stale status is never served in place of a fresh one', () => {
  // This is the failure that looks like a working cache: the badge stays on screen
  // and is simply wrong. Returning undefined lets the caller leave it blank.
  const cache = createStatusCache()
  cache.set('a', '1', { state: 'idle' })
  cache.set('a', '2', { state: 'stalled' })
  assert.equal(cache.get('a', '1'), undefined, 'the older stamp must not be served')
  assert.equal(cache.get('a', '2').state, 'stalled')
})

test('a repeatedly-read entry is not evicted before an idle one', () => {
  // The cache is bounded, and what should survive is what is on screen. A read
  // refreshes the position, so a session being polled stays while one that has not
  // been asked about for a while goes.
  const cache = createStatusCache({ limit: 2 })
  cache.set('a', '1', { state: 'idle' })
  cache.set('b', '1', { state: 'idle' })
  cache.get('a', '1') // `a` is still in use
  cache.set('c', '1', { state: 'idle' }) // pushes past the limit
  assert.ok(cache.get('a', '1'), 'the entry that was read survives')
  assert.equal(cache.get('b', '1'), undefined, 'the untouched one is evicted')
})

test('the cache reports its size, so a caller can see it is bounded', () => {
  const cache = createStatusCache({ limit: 3 })
  for (const key of ['a', 'b', 'c', 'd', 'e']) cache.set(key, '1', { state: 'idle' })
  assert.ok(cache.size() <= 3, `cache grew past its limit: ${cache.size()}`)
})

test('an unknown key is undefined, not an empty status', () => {
  // The caller distinguishes "not computed" from "computed and empty"; only the
  // first should fall back to no badge.
  const cache = createStatusCache()
  assert.equal(cache.get('nope', '1'), undefined)
})

test('clearing empties it', () => {
  const cache = createStatusCache()
  cache.set('a', '1', { state: 'idle' })
  cache.clear()
  assert.equal(cache.get('a', '1'), undefined)
  assert.equal(cache.size(), 0)
})
