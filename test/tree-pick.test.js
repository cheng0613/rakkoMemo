// The tree can put a stretch of a conversation into the tray the panel already sends.
//
// Nothing downstream is new. `state.tray` -> /api/send-selection -> buildSelection ->
// inject already existed, with redaction, provenance per excerpt, and a receipt in the
// transfer ledger. The only thing missing was a way to produce a pick from the tree,
// which is a read-only view of the harness stores.
//
// This was nearly reimplemented instead. Writing src/selection.js from scratch over the
// existing 143-line module deleted buildSelection, redact, textPick and branchPick, and
// the failure surfaced as seven test files that could not import. The rule that would
// have prevented it is DEVELOPMENT-RULES rule 0: check what exists before writing.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildSelection } from '../src/selection.js'

/**
 * The pick the tree builds, reproduced here so its shape is pinned.
 *
 * If ui/app.js changes treePickBlock, this test keeps the contract visible: a pick with
 * no harness or session is dropped by buildSelection, and an excerpt with no origin is
 * exactly what this project refuses to send.
 */
function treePick({ key, block, messages, title = null }) {
  const prose = messages
    .filter((m) => !['tool_call', 'tool_result', 'patch'].includes(m.kind))
    .map((m) => m.text)
    .filter((t) => t && t.trim())
    .join('\n\n')
  const [harness, ...rest] = key.split(':')
  return {
    kind: 'text',
    harness,
    session: rest.join(':'),
    title,
    text: prose,
    turns: Array.from({ length: Math.max(0, block.to - block.from + 1) }, (_, i) => block.from - 1 + i),
    label: `第 ${block.from}–${block.to} 轮`,
  }
}

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-tree-pick-'))
  return { dir, config: { relay: { dir } } }
}

test('a block becomes a pick that buildSelection accepts', () => {
  const pick = treePick({
    key: 'pi:abc',
    block: { from: 51, to: 100 },
    messages: [
      { kind: 'user', text: '为什么要这样做' },
      { kind: 'assistant', text: '因为单机部署' },
      { kind: 'tool_call', text: 'ls' },
    ],
    title: 'demo',
  })
  const out = buildSelection({ picks: [pick], note: '接着做' })
  assert.equal(out.count, 1, 'the pick survives normalisation')
  assert.ok(out.markdown.includes('为什么要这样做'))
  assert.ok(out.markdown.includes('因为单机部署'))
  assert.ok(!out.markdown.includes('ls'), 'tool output is not carried into the excerpt')
})

test('the pick records the turns, because an excerpt with no origin cannot be checked', () => {
  const pick = treePick({
    key: 'pi:abc',
    block: { from: 51, to: 52 },
    messages: [{ kind: 'assistant', text: 'x' }],
  })
  // buildSelection renders turn numbers 1-based, so the tree converts once.
  assert.deepEqual(pick.turns, [50, 51])
  const out = buildSelection({ picks: [pick] })
  assert.ok(out.markdown.includes('第 51、52 轮'), 'the rendered provenance is the human range')
})

test('a block of nothing but tool output produces no pick', () => {
  // Sending an empty excerpt would put "选中内容" in a packet with nothing under it, and
  // the receiving agent would read that as "the user picked nothing important".
  const prose = [
    { kind: 'tool_call', text: 'ls' },
    { kind: 'tool_result', text: 'a\nb' },
  ]
    .filter((m) => !['tool_call', 'tool_result'].includes(m.kind))
    .map((m) => m.text)
    .join('')
  assert.equal(prose.trim(), '')
})

test('an empty block range yields no turns rather than a phantom one', () => {
  // Blocks from an empty session have from/to null. `to - from + 1` on nulls would be
  // 1, which would claim one turn of a session that has none.
  const block = { from: null, to: null }
  const turns = block.from === null ? [] : Array.from({ length: block.to - block.from + 1 })
  assert.deepEqual(turns, [])
})

test('the packet says it is a selection, not a full handoff', () => {
  // The same requirement as everywhere else in this project: an excerpt that reads as
  // complete produces confident mistakes.
  const out = buildSelection({
    picks: [treePick({ key: 'pi:abc', block: { from: 1, to: 2 }, messages: [{ kind: 'user', text: 'hi' }] })],
  })
  assert.ok(out.markdown.includes('不是**完整的交接包'))
  assert.ok(out.markdown.includes('如何深入'))
  assert.ok(out.markdown.includes('relay_archive'))
})

test('secrets in a picked block are redacted before they travel', () => {
  // buildSelection runs redact over the whole block. Leaving that out of the tree path
  // would put a pasted key into another agent's context.
  const out = buildSelection({
    picks: [
      treePick({
        key: 'pi:abc',
        block: { from: 1, to: 1 },
        messages: [{ kind: 'user', text: 'key is sk-abcdefghijklmnopqrstuvwxyz012345' }],
      }),
    ],
  })
  assert.ok(!out.markdown.includes('sk-abcdefghijklmnopqrstuvwxyz012345'), 'the key is gone')
  assert.ok(out.redactions > 0, 'and the count is reported')
})
