// The summary must say what it describes and when.
//
// Observed failure: a model took an earlier packet's "74/74 tests passing, 4/4
// harnesses readable" as the present truth, and the receiving agent repeated it
// as fact long after those numbers had stopped being true.
//
// Two defences, because either alone is insufficient:
//   - the prompt tells the model to attach a moment to every number;
//   - the packet stamps the summary's source and time itself, so a model that
//     ignores the instruction cannot present stale state as current.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPacket, SUMMARY_SYSTEM } from '../src/packet.js'

const session = {
  id: 'ses_src',
  harness: 'pi',
  title: 'work',
  cwd: 'D:\\codespace\\proj',
  updatedAt: Date.UTC(2026, 11, 6, 12, 39, 53),
}

const turns = [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'start' }] }]
const summarizer = (text) => ({ available: true, summarize: async () => ({ ok: true, text }) })

/* ------------------------------------------------------------- the stamp */

test('the summary is stamped with its source session and time', async () => {
  const p = await buildPacket({ session, turns, config: {}, summarizer: summarizer('### 目标\n做点什么') })
  assert.match(p.markdown, /只根据一个会话/)
  assert.match(p.markdown, /ses_src/)
  assert.match(p.markdown, /2026-12-06 12:39:53/)
})

test('the stamp says the state was true at that moment, not now', async () => {
  const p = await buildPacket({ session, turns, config: {}, summarizer: summarizer('### 目标\n做点什么') })
  assert.match(p.markdown, /该会话结束那一刻/)
  assert.match(p.markdown, /不是现在/)
})

test('the stamp tells the reader to verify before trusting the numbers', async () => {
  const p = await buildPacket({ session, turns, config: {}, summarizer: summarizer('### 目标\n做点什么') })
  assert.match(p.markdown, /动手前先核实/)
  assert.match(p.markdown, /不要直接相信摘要里的数字/)
})

test('the stamp names the working directory that may have moved on', async () => {
  const p = await buildPacket({ session, turns, config: {}, summarizer: summarizer('### 目标\nx') })
  assert.match(p.markdown, /D:\\codespace\\proj/)
})

test('the stamp appears without any session timestamp', async () => {
  // A session with no recorded update time still needs the warning.
  const p = await buildPacket({
    session: { ...session, updatedAt: null },
    turns,
    config: {},
    summarizer: summarizer('### 目标\nx'),
  })
  assert.match(p.markdown, /只根据一个会话/)
})

test('the stamp is written by the code, so a model cannot suppress it', async () => {
  // The model output is deliberately empty of any warning; the packet must
  // still carry one.
  const p = await buildPacket({
    session,
    turns,
    config: {},
    summarizer: summarizer('### 目标\n一切正常，78 个测试全部通过，可以放心继续。'),
  })
  assert.match(p.markdown, /该会话结束那一刻/)
  assert.match(p.markdown, /可以放心继续/, 'the model text is still shown')
  // The stamp sits above it, so it is read first.
  const stampAt = p.markdown.indexOf('该会话结束那一刻')
  const claimAt = p.markdown.indexOf('可以放心继续')
  assert.ok(stampAt !== -1 && stampAt < claimAt, 'the warning must precede the claim')
})

test('no summary means no stamp, and the fallback says so itself', async () => {
  const p = await buildPacket({ session, turns, config: {} })
  assert.ok(!/只根据一个会话/.test(p.markdown))
  assert.match(p.markdown, /未生成 LLM 摘要/)
})

/* ------------------------------------------------------------ the prompt */

test('the prompt forbids presenting a past count as current', () => {
  assert.match(SUMMARY_SYSTEM, /WHEN THE SESSION LAST SPOKE/)
  assert.match(SUMMARY_SYSTEM, /not now/)
  assert.match(SUMMARY_SYSTEM, /74\/74/)
})

test('the prompt tells the model to attach a moment to each claim', () => {
  assert.match(SUMMARY_SYSTEM, /截至该会话结束/)
})

test('the prompt forbids presenting a proposal as a settled decision', () => {
  // "把插件方案也做了" was discussed and never committed; the summary listed it
  // among decisions, which tells the next agent the choice was made.
  assert.match(SUMMARY_SYSTEM, /A suggestion is not a decision/)
})

test('the prompt tells the model not to list resolved work as pending', () => {
  assert.match(SUMMARY_SYSTEM, /do not list resolved items/)
})

test('the prompt asks for unverified work to be marked unconfirmed', () => {
  assert.match(SUMMARY_SYSTEM, /未确认/)
})
