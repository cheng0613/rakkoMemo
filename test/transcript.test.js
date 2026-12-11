// Two places decide what counts as host preamble rather than a person's words:
//
//   src/title.js       for a session's title, in Node
//   ui/transcript.js   for a turn, in the browser
//
// They cannot share code - the browser is served only from `ui/`, and `src/` is Node
// - so the risk is that they drift and one starts calling a sentence machine text
// while the other treats it as speech. That would be a transcript showing a turn in
// full while the list folded the same text, which is the sort of quiet contradiction
// this project keeps finding.
//
// So they are checked against each other over the real shapes. The title rules are
// the measured ones - derived by classifying all 730 sessions on this machine - and
// they win any disagreement.

import assert from 'node:assert/strict'
import test from 'node:test'

import { cleanTitle, TITLE_SOURCES } from '../src/title.js'
import { isMachineText, isMachineTurn, markTurns, foldedSummary } from '../ui/transcript.js'

/** Real first-turn text from a Cindy session on this machine. */
const REAL_PREAMBLES = [
  '<cindy-extra-writable-directories>\nThe user explicitly allowed additional writable locations for this task.',
  '<prior_task_context mode="full" from="Claude Code" to="Pi"> This conversation was forked',
  '[UI language] System note appended each turn. This is not a user message.',
  '[客户端说明] 系统追加的环境说明，不是用户消息，不要回应或复述。',
  '[Session fork · internal context] This conversation was forked by the user from',
  '[Session handoff · internal context] This conversation was previously driven by',
  '[Task delivery] Host bookkeeping, not a user message: before your final answer in',
  '[系统] Orca Worker 已就绪，当前没有待执行任务。',
  '[/learn] Distil a reusable skill from the request below',
  'You are participating as yourself in a Cindy group chat. Reply to the current re',
  '   ',
]

/** Real text a person typed, including the markers that must NOT be folded. */
const REAL_SPEECH = [
  '我要做一个多 agent leader/worker 的 AI native 应用',
  '[image] 训练内容阶段配置需要重构，新需求如下',
  '[Schedule] Osica · 整理记忆',
  '[From Orca Lead] 做产品sop的审查，逐句校验',
  '$opendesign /unslop 角色页面ui重构，label改为伙伴',
  '将上述内容中参与过得项目按照项目-负责的核心模块整理出来；',
  '1992年8月8日出生是庚金嘛',
]

test('both sides agree: everything in the preamble set is machine text', () => {
  for (const text of REAL_PREAMBLES) {
    const fromTitle = cleanTitle(text).source
    const titleSaysMachine = fromTitle === TITLE_SOURCES.MACHINE || fromTitle === TITLE_SOURCES.EMPTY
    assert.equal(isMachineText(text), true, `transcript does not fold a preamble: ${text.slice(0, 40)}`)
    assert.equal(titleSaysMachine, true, `title does not recognise a preamble: ${text.slice(0, 40)}`)
  }
})

test('both sides agree: nothing in the speech set is machine text', () => {
  for (const text of REAL_SPEECH) {
    const fromTitle = cleanTitle(text).source
    const titleSaysMachine = fromTitle === TITLE_SOURCES.MACHINE || fromTitle === TITLE_SOURCES.EMPTY
    assert.equal(isMachineText(text), false, `transcript would fold real words: ${text.slice(0, 40)}`)
    assert.equal(titleSaysMachine, false, `title would discard real words: ${text.slice(0, 40)}`)
  }
})

test('a turn is folded only when every user part is machine text', () => {
  // One real sentence anywhere and the turn is content: a turn can carry both the
  // preamble and the request, and only the request is the point.
  const preamble = { kind: 'user', text: REAL_PREAMBLES[0] }
  const speech = { kind: 'user', text: REAL_SPEECH[0] }

  assert.equal(isMachineTurn({ parts: [preamble] }), true)
  assert.equal(isMachineTurn({ parts: [preamble, speech] }), false, 'one real sentence keeps the turn open')
  assert.equal(isMachineTurn({ parts: [speech] }), false)
})

test('an agent or tool turn is never folded', () => {
  // The question is about the user's words. A turn with no user part is the reply,
  // and hiding replies would hide the conversation.
  assert.equal(isMachineTurn({ parts: [] }), false)
  assert.equal(isMachineTurn({ parts: [{ kind: 'assistant', text: 'hello' }] }), false)
  assert.equal(isMachineTurn({ parts: [{ kind: 'tool_result', text: '<cindy-x> y' }] }), false)
  assert.equal(isMachineTurn(null), false)
  assert.equal(isMachineTurn(undefined), false)
})

test('markTurns keeps every turn and only marks', () => {
  // Nothing is dropped. The index is what `relay_archive(around=...)` uses, so a
  // folded turn must keep its position or every later reference shifts.
  const turns = [
    { parts: [{ kind: 'user', text: REAL_PREAMBLES[0] }] },
    { parts: [{ kind: 'user', text: REAL_SPEECH[0] }] },
    { parts: [{ kind: 'assistant', text: 'ok' }] },
  ]
  const marked = markTurns(turns)
  assert.equal(marked.length, 3)
  assert.deepEqual(marked.map((m) => m.index), [0, 1, 2])
  assert.deepEqual(marked.map((m) => m.folded), [true, false, false])
})

test('folding can be turned off, for a reader who wants everything', () => {
  const turns = [{ parts: [{ kind: 'user', text: REAL_PREAMBLES[0] }] }]
  assert.equal(markTurns(turns, { foldMachine: false })[0].folded, false)
})

test('the folded summary reports what is hidden', () => {
  // The UI prints this next to the summary line. "3 lines" would be a lie when one
  // of them is 8,844 characters.
  // Only the preamble turns fold, so only their characters are reported. A long
  // paragraph a person wrote is content and must not be counted as hidden.
  const long = 'x'.repeat(1000)
  const marked = markTurns([
    { parts: [{ kind: 'user', text: long }] },
    { parts: [{ kind: 'user', text: REAL_PREAMBLES[0] }] },
    { parts: [{ kind: 'user', text: REAL_SPEECH[0] }] },
  ])
  const summary = foldedSummary(marked)
  assert.equal(summary.count, 1, 'only the preamble folds')
  assert.equal(summary.chars, REAL_PREAMBLES[0].length, 'a person\'s paragraph is not counted as hidden')
})

test('missing or odd input does not throw', () => {
  for (const input of [null, undefined, [], 'x', 42]) {
    assert.doesNotThrow(() => markTurns(input))
    assert.doesNotThrow(() => foldedSummary(input))
    assert.doesNotThrow(() => isMachineText(input))
  }
})
