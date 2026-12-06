// Test runner: plain node:test, no dependencies.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { partsFromContent, renderTurn, contextRatio, makePart } from '../src/schema.js'
import { classify } from '../src/status.js'
import { expandPlaceholders, resolveGlob } from '../src/glob.js'
import { pick, toEpoch } from '../src/manifest.js'

test('content strings become a single part with the turn role', () => {
  assert.deepEqual(partsFromContent('hi', 'user'), [{ kind: 'user', text: 'hi' }])
  assert.deepEqual(partsFromContent('hi', 'assistant'), [{ kind: 'assistant', text: 'hi' }])
  assert.deepEqual(partsFromContent('out', 'tool'), [{ kind: 'tool_result', text: 'out' }])
})

test('noise blocks produce no parts and never null', () => {
  const parts = partsFromContent([{ type: 'step-start' }, { type: 'text', text: 'x' }], 'assistant')
  assert.deepEqual(parts, [{ kind: 'assistant', text: 'x' }])
  assert.deepEqual(partsFromContent({ type: 'step-finish' }, 'assistant'), [])
})

test('pi-style toolCall and Anthropic-style tool_use both normalize', () => {
  const pi = partsFromContent([{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { a: 1 } }], 'assistant')
  assert.equal(pi[0].kind, 'tool_call')
  assert.equal(pi[0].tool, 'bash')
  assert.deepEqual(pi[0].input, { a: 1 })

  const cc = partsFromContent([{ type: 'tool_use', id: 'c2', name: 'Read', input: { p: 'f' } }], 'assistant')
  assert.equal(cc[0].kind, 'tool_call')
  assert.equal(cc[0].tool, 'Read')
})

test('a bare text block on a tool turn is a tool result, not speech', () => {
  const parts = partsFromContent([{ type: 'text', text: 'output' }], 'tool')
  assert.deepEqual(parts, [{ kind: 'tool_result', text: 'output' }])
})

test('tool_result error flag survives', () => {
  const parts = partsFromContent([{ type: 'tool_result', content: 'boom', is_error: true }], 'user')
  assert.equal(parts[0].error, true)
})

test('nested content is flattened to text', () => {
  const parts = partsFromContent(
    [{ type: 'tool_result', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }],
    'user',
  )
  assert.equal(parts[0].text, 'a\nb')
})

test('renderTurn labels tool parts', () => {
  const turn = {
    role: 'assistant',
    parts: [makePart('tool_call', { tool: 'bash', input: { cmd: 'ls' } })],
  }
  assert.match(renderTurn(turn), /\[tool bash\]/)
})

test('contextRatio needs both used and limit', () => {
  assert.equal(contextRatio({ contextUsed: 50, contextLimit: 100 }), 0.5)
  assert.equal(contextRatio({ contextUsed: 50 }), null)
  assert.equal(contextRatio({ contextLimit: 0 }), null)
})

test('classify flags a nearly full context', () => {
  const status = classify({ contextUsed: 90, contextLimit: 100 })
  assert.equal(status.state, 'near_full')
  assert.equal(status.handoffSuggested, true)
})

test('classify flags a harness-reported abort', () => {
  const turns = [{ role: 'assistant', error: 'MessageAbortedError', parts: [] }]
  assert.equal(classify({}, turns).state, 'stalled')
})

test('classify flags a failed tool result', () => {
  const turns = [{ role: 'assistant', parts: [{ kind: 'tool_result', text: 'x', error: true }] }]
  assert.equal(classify({}, turns).state, 'stalled')
})

test('classify does not scan successful tool output for scary words', () => {
  // An agent reading a file that mentions "aborted" must not mark the session
  // as stalled. Only error-flagged parts and harness error fields count.
  const turns = [
    {
      role: 'assistant',
      parts: [{ kind: 'tool_result', text: 'const ABORT_PATTERNS = [/aborted/i]'.repeat(20) }],
    },
  ]
  const status = classify({}, turns)
  assert.equal(status.state, 'idle')
  assert.equal(status.handoffSuggested, false)
})

test('classify reads a short status line from a successful tool result', () => {
  const turns = [{ role: 'assistant', parts: [{ kind: 'tool_result', text: 'Tool execution aborted' }] }]
  assert.equal(classify({}, turns).state, 'stalled')
})

test('classify prefers quota_dead over stalled', () => {
  const turns = [
    { role: 'assistant', error: '429 rate limit exceeded', parts: [{ kind: 'tool_result', text: 'x', error: true }] },
  ]
  assert.equal(classify({}, turns).state, 'quota_dead')
})

test('pick walks dotted paths and tolerates gaps', () => {
  assert.equal(pick({ a: { b: { c: 1 } } }, 'a.b.c'), 1)
  assert.equal(pick({ a: null }, 'a.b.c'), undefined)
  assert.equal(pick(null, 'a'), undefined)
})

test('toEpoch normalizes seconds, milliseconds and ISO strings', () => {
  assert.equal(toEpoch(1700000000), 1700000000000)
  assert.equal(toEpoch(1700000000000), 1700000000000)
  assert.equal(toEpoch('2026-12-06T09:53:02.039Z'), Date.parse('2026-12-06T09:53:02.039Z'))
  assert.equal(toEpoch(null), undefined)
})

test('expandPlaceholders substitutes known keys and rejects unknown', () => {
  const out = expandPlaceholders('{home}/x', { USERPROFILE: 'C:\\Users\\T' })
  assert.ok(out.endsWith('/x'))
  assert.throws(() => expandPlaceholders('{nope}/x'), /unknown placeholder/)
})

test('resolveGlob returns [] for a path that does not exist', () => {
  assert.deepEqual(resolveGlob('{home}/definitely-not-here-*/nope.db'), [])
})
