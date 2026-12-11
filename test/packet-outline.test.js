// The panel could start a handoff but could not answer "what am I about to send".
// The CLI has `--dry-run`; the interface had nothing, so the only way to find out
// was to do it - spending tokens in another agent to discover you had sent the
// wrong thing.
//
// The outline has one property worth testing beyond its contents: it must not
// spend anything. A preview that called the summariser would take thirty seconds
// and cost an LLM call to show a label, and nobody would use it.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { packetOutline } from '../src/packet.js'

const config = { packet: { recentTurns: 6 }, summarizer: { maxTranscriptChars: 60000 } }

const turn = (i, role = i % 2 === 0 ? 'user' : 'assistant') => ({
  role,
  at: 1000 + i,
  parts: [{ kind: role, text: `${role} ${i} 这是第 ${i} 轮的内容，用于凑出一个像样的长度。` }],
})

const session = (over = {}) => ({
  harness: 'pi',
  id: 'abc',
  title: 'a session',
  cwd: path.join(os.tmpdir(), 'rakko-outline-missing'),
  updatedAt: 2000,
  ...over,
})

test('the outline reports the real shape of a long session', async () => {
  const turns = Array.from({ length: 400 }, (_, i) => turn(i))
  const outline = await packetOutline({ session: session(), turns, config, summarizer: null })

  assert.equal(outline.turns, 400)
  const recent = outline.sections.find((s) => s.id === 'recent')
  assert.equal(recent.count, 6, 'the excerpt is bounded, not the whole transcript')
  assert.match(recent.detail, /从 400 轮里挑 6 轮/)
})

test('the outline says what is being left out', async () => {
  // Silence about the other 394 turns would let a reader believe they sent
  // everything, which is the opposite of what the excerpt does.
  const turns = Array.from({ length: 400 }, (_, i) => turn(i))
  const outline = await packetOutline({ session: session(), turns, config, summarizer: null })
  const rest = outline.omitted.find((o) => o.id === 'excerpt')
  assert.ok(rest, 'the omitted turns are named')
  assert.match(rest.label, /394 轮/)
})

test('the outline counts the turns the packet never read, not just the ones it dropped', async () => {
  // A real session here holds 9,394 turns while the read that feeds the packet is
  // bounded at 400. Saying "the other 394" would understate the gap by 8,994 on
  // exactly the sessions where it matters most.
  const turns = Array.from({ length: 400 }, (_, i) => turn(i))
  const outline = await packetOutline({
    session: session(),
    turns,
    config,
    summarizer: null,
    totalTurns: 9394,
  })
  assert.equal(outline.turns, 9394, 'the session size is the real one')
  assert.equal(outline.readTurns, 400, 'the read is reported separately')
  const beyond = outline.omitted.find((o) => o.id === 'beyond')
  assert.ok(beyond, 'the unread turns are named')
  assert.match(beyond.label, /8994 轮/)
  assert.match(beyond.detail, /9394/)
})

test('no unread section appears when the whole session was read', async () => {
  const turns = Array.from({ length: 30 }, (_, i) => turn(i))
  const outline = await packetOutline({ session: session(), turns, config, summarizer: null, totalTurns: 30 })
  assert.equal(outline.omitted.find((o) => o.id === 'beyond'), undefined)
})

test('a model-dependent summary is marked pending, not claimed', async () => {
  const turns = [turn(0), turn(1)]
  const withModel = await packetOutline({
    session: session(),
    turns,
    config,
    summarizer: { available: true, summarize: async () => ({ ok: true, text: 'x' }) },
  })
  const summary = withModel.sections.find((s) => s.id === 'summary')
  assert.equal(summary.pending, true, 'the summary is not produced here')
  assert.equal(withModel.needsModel, true)

  const without = await packetOutline({ session: session(), turns, config, summarizer: null })
  const fallback = without.sections.find((s) => s.id === 'summary')
  assert.equal(fallback.pending, false)
  assert.equal(without.needsModel, false)
  assert.match(fallback.detail, /没有可用模型/)
})

test('a project brief replaces the session summary in the outline too', async () => {
  // The packet prefers the brief, so an outline that still promised a
  // single-session summary would describe a packet that will not be built.
  const outline = await packetOutline({
    session: session(),
    turns: [turn(0), turn(1)],
    config,
    summarizer: { available: true, summarize: async () => ({ ok: true, text: 'x' }) },
    projectBrief: { ok: true, brief: 'brief text', sessions: [{}, {}, {}] },
  })
  const summary = outline.sections.find((s) => s.id === 'summary')
  assert.match(summary.detail, /项目简报/)
  assert.match(summary.detail, /3 个会话/)
})

test('the outline never calls the summariser', async () => {
  // The point of the whole function. A model call here would make the preview
  // slow, cost money, and be wrong the second time it was opened.
  let called = 0
  const summarizer = {
    available: true,
    summarize: async () => {
      called += 1
      return { ok: true, text: 'should never run' }
    },
  }
  await packetOutline({ session: session(), turns: Array.from({ length: 20 }, (_, i) => turn(i)), config, summarizer })
  assert.equal(called, 0, 'no model call while building an outline')
})

test('the outline writes nothing to disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-outline-'))
  const before = fs.readdirSync(dir)
  await packetOutline({ session: session({ cwd: dir }), turns: [turn(0)], config, summarizer: null })
  assert.deepEqual(fs.readdirSync(dir), before, 'a preview must not leave a packet behind')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a deleted project directory is reported rather than assumed', async () => {
  const outline = await packetOutline({
    session: session({ cwd: path.join(os.tmpdir(), 'definitely-not-here-xyz') }),
    turns: [turn(0)],
    config,
    summarizer: null,
  })
  const git = outline.sections.find((s) => s.id === 'git')
  assert.match(git.detail, /目录已不存在/)
})

test('every section carries a label a reader can act on', async () => {
  const outline = await packetOutline({ session: session(), turns: [turn(0), turn(1)], config, summarizer: null })
  assert.ok(outline.sections.length > 0)
  for (const section of outline.sections) {
    assert.ok(section.id && section.label && section.detail, `incomplete section: ${JSON.stringify(section)}`)
    assert.ok(!/undefined|null|NaN/.test(section.detail), `section detail leaks a raw value: ${section.detail}`)
  }
})
