// A selection is a few excerpts the user picked, sent to an agent.
//
// The rules here are about not letting an excerpt pass as a complete story, and
// not letting one pass without an origin:
//
//   - the block must say it is not a handoff packet, or the receiver will treat
//     it as the whole session and stop looking
//   - every excerpt names the session and turns it came from, or it cannot be
//     checked against the archive
//   - an excerpt with no harness or session is dropped, not rendered bare
//   - credentials are redacted on the way out, as everywhere else

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildSelection, textPick, branchPick } from '../src/selection.js'

const text = (over = {}) => ({
  kind: 'text',
  harness: 'cindy',
  session: 'aaa',
  text: 'ECONNREFUSED 127.0.0.1:56866',
  turns: [29],
  ...over,
})

test('the block says plainly that it is not a complete packet', () => {
  const { markdown } = buildSelection({ picks: [text()] })
  assert.match(markdown, /不是\*\*完整的交接包/)
  assert.match(markdown, /relay_archive/)
})

test('every excerpt names the session and the turns it came from', () => {
  const { markdown } = buildSelection({ picks: [text()] })
  assert.match(markdown, /### 1\. cindy:aaa/)
  // Turn numbers are shown 1-based, matching what relay_archive takes.
  assert.match(markdown, /来源：第 30 轮/)
})

test('several turns are listed so a branch can be traced as a range', () => {
  const { markdown } = buildSelection({ picks: [text({ turns: [3, 4, 5] })] })
  assert.match(markdown, /来源：第 4、5、6 轮/)
})

test('a user note comes before the excerpts, because it is the instruction', () => {
  const { markdown } = buildSelection({ picks: [text()], note: '接着这个报错排查' })
  const noteAt = markdown.indexOf('## 用户说明')
  const picksAt = markdown.indexOf('## 选中内容')
  assert.ok(noteAt > 0)
  assert.ok(noteAt < picksAt)
})

test('an excerpt with no session cannot be attributed, so it is dropped', () => {
  const { markdown } = buildSelection({
    picks: [text(), text({ session: '' }), text({ harness: '' })],
  })
  assert.match(markdown, /（1 项）/, 'only the attributable pick survives')
  assert.equal((markdown.match(/### /g) ?? []).length, 1)
})

test('whitespace-only excerpts are dropped rather than rendered as empty items', () => {
  const { markdown } = buildSelection({ picks: [text({ text: '   \n  ' })] })
  assert.match(markdown, /（没有选中任何内容）/)
})

test('a credential in an excerpt is redacted before it is sent', () => {
  const { markdown, redactions } = buildSelection({
    picks: [text({ text: 'key is sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' })],
  })
  assert.ok(!markdown.includes('sk-ant-api03-BBBB'), 'the raw key must not be sent')
  assert.ok(redactions > 0)
})

test('the branch pick keeps its summary shape as an indented list', () => {
  const pick = branchPick({
    harness: 'pi',
    session: 'bbb',
    text: '- 决策 A\n  - 原因 A1\n  - 原因 A2',
    turns: [1, 2],
    label: '归档设计',
  })
  const { markdown } = buildSelection({ picks: [pick] })
  assert.match(markdown, /### 1\. pi:bbb — 归档设计/)
  assert.match(markdown, /  - 原因 A1/, 'indentation is what makes it readable as a subtree')
})

test('textPick and branchPick produce picks buildSelection accepts', () => {
  const a = textPick({ harness: 'cindy', session: 'a', text: 'x' })
  const b = branchPick({ harness: 'pi', session: 'b', text: '- y' })
  assert.equal(a.kind, 'text')
  assert.equal(b.kind, 'branch')
  const { markdown } = buildSelection({ picks: [a, b] })
  assert.match(markdown, /cindy:a/)
  assert.match(markdown, /pi:b/)
})

test('the deep-dive hint lists each harness that contributed', () => {
  const { markdown } = buildSelection({ picks: [text(), text({ harness: 'pi', session: 'zzz' })] })
  assert.match(markdown, /harness="cindy"/)
  assert.match(markdown, /harness="pi"/)
})
