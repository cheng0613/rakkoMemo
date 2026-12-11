// Two things used to be conflated here, and the cost was measured rather than
// guessed: "a tool call failed" and "the agent never answered you".
//
// On 730 real sessions, of the 21 marked `stalled`, only 12 had actually gone
// unanswered - the other 9 had replied and then been aborted. Meanwhile 87 sessions
// that ended without a reply were labelled `idle` and never surfaced at all. So the
// old signal was neither necessary nor sufficient, and `handoffSuggested` inherited
// that: it fired on permission denials (a routine thing) while missing every real
// loose end.
//
// These tests pin the split, since a regression here silently changes what the
// panel offers to hand over.

import assert from 'node:assert/strict'
import test from 'node:test'

import { classify, STATE_LABELS } from '../src/status.js'

const user = (text = 'do the thing') => ({ role: 'user', parts: [{ kind: 'user', text }] })
const assistant = (text = 'done') => ({ role: 'assistant', parts: [{ kind: 'assistant', text }] })
const toolResult = (over = {}) => ({
  role: 'assistant',
  parts: [{ kind: 'tool_result', tool: 'bash', text: 'output', ...over }],
})

test('a session that ends on a user turn is unanswered', () => {
  const status = classify({}, [user('请帮我改一下配色')])
  assert.equal(status.unanswered, true)
  assert.equal(status.interrupted, false)
})

test('a session that ends on an assistant turn is answered', () => {
  const status = classify({}, [user('hi'), assistant('hello')])
  assert.equal(status.unanswered, false)
})

test('a trailing tool result leaves the user unanswered', () => {
  // The tool ran and the transcript stopped. No reply was delivered, so the user's
  // message went unanswered - and this is the case worth surfacing, because it is
  // a session that died mid-work rather than one the agent finished.
  const status = classify({}, [user('run the tests'), toolResult()])
  assert.equal(status.unanswered, true)
})

test('a user turn that pressed stop is not a loose end', () => {
  const status = classify({}, [user('[Request interrupted by user]'), assistant('stopped')])
  assert.equal(status.interrupted, false, 'it ended on an assistant turn')

  const stopped = classify({}, [{ role: 'user', parts: [{ kind: 'user', text: '[Request interrupted by user]' }] }])
  assert.equal(stopped.unanswered, true)
  assert.equal(stopped.interrupted, true, 'the user stopped it on purpose')
})

test('no turns means nothing is known, not that it is unanswered', () => {
  const status = classify({}, [])
  assert.equal(status.unanswered, false)
  assert.equal(status.interrupted, false)
})

test('a failed tool call no longer suggests a handoff', () => {
  // Resuming a session whose tool was denied works. Handing it off is not what
  // the failure calls for, and offering it made the panel ask for a handoff every
  // time a user declined a tool.
  const status = classify({}, [user('x'), toolResult({ error: true })])
  assert.equal(status.state, 'stalled')
  assert.equal(status.handoffSuggested, false)
})

test('a harness abort no longer suggests a handoff', () => {
  const status = classify({}, [{ role: 'assistant', error: 'MessageAbortedError', parts: [] }])
  assert.equal(status.state, 'stalled')
  assert.equal(status.handoffSuggested, false)
})

test('a full context still suggests a handoff, because continuing in place cannot work', () => {
  const status = classify({ contextUsed: 95, contextLimit: 100 }, [])
  assert.equal(status.state, 'near_full')
  assert.equal(status.handoffSuggested, true)
})

test('a dead quota still suggests a handoff', () => {
  const status = classify({}, [user('x'), toolResult({ error: true, text: '429 rate limit exceeded' })])
  assert.equal(status.state, 'quota_dead')
  assert.equal(status.handoffSuggested, true)
})

test('unanswered and stalled are independent', () => {
  // The measured case that made the split necessary: a session whose last tool
  // failed but which the user then replied to, versus one where the reply never
  // came and nothing failed.
  const repliedThenAborted = classify({}, [assistant('finished'), toolResult({ error: true })])
  assert.equal(repliedThenAborted.state, 'stalled')
  assert.equal(repliedThenAborted.unanswered, false)

  const neverReplied = classify({}, [user('逻辑在哪里')])
  assert.equal(neverReplied.state, 'idle')
  assert.equal(neverReplied.unanswered, true)
})

test('every state still has a label, so the panel never renders a raw key', () => {
  for (const state of ['running', 'active', 'idle', 'near_full', 'quota_dead', 'stalled']) {
    assert.ok(STATE_LABELS[state], `no label for ${state}`)
  }
})
