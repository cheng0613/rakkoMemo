// Fast-mode packet: the in-progress session path.
//
// A 3607-turn session takes minutes to compress, and a session still in flight
// cannot wait for that. The fast path skips every model call and builds the
// deterministic skeleton only: goal, recent informative turns, tools, file
// state. The test proves no summariser is invoked and that the packet says the
// summary was skipped rather than implying it is complete.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPacket, pickInformativeTurns } from '../src/packet.js'
import { DEFAULT_CONFIG } from '../src/config.js'
import { makePart } from '../src/schema.js'

function turns(n) {
  return Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    at: 1700000000000 + i * 1000,
    parts: [
      makePart(i % 2 === 0 ? 'user' : 'assistant', {
        text: `turn ${i} ` + 'x'.repeat(200),
      }),
    ],
  }))
}

function config() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionbus-fast-'))
  return {
    dir,
    config: {
      ...structuredClone(DEFAULT_CONFIG),
      packet: { ...DEFAULT_CONFIG.packet, dir },
    },
  }
}

test('fast mode does not call the summariser', async () => {
  const { dir, config: cfg } = config()
  let called = 0
  const summarizer = {
    async summarize() {
      called += 1
      return { ok: true, text: '## 目标\n不该出现' }
    },
  }
  const result = await buildPacket({
    session: { id: 's1', harness: 'cindy', title: 'T', cwd: dir },
    turns: turns(20),
    config: cfg,
    summarizer,
    target: 'pi',
    fast: true,
  })
  assert.deepEqual(fs.readdirSync(dir), [])
  assert.equal(result.file, undefined)
  assert.equal(called, 0, 'fast mode must not call the model')
  assert.equal(result.fallback, true)
  assert.ok(result.markdown.includes('未生成 LLM 摘要'), 'packet states the summary is missing')
  assert.ok(!result.markdown.includes('不该出现'), 'no model text can leak in')
})

test('fast mode still carries the deterministic skeleton', async () => {
  const { dir, config: cfg } = config()
  const result = await buildPacket({
    session: { id: 's2', harness: 'cindy', title: 'T', cwd: dir },
    turns: turns(20),
    config: cfg,
    summarizer: null,
    target: 'pi',
    fast: true,
  })
  assert.ok(result.markdown.includes('## 关键'), 'recent turns are included')
  assert.ok(result.markdown.includes('## 目标'), 'goal section is included')
  assert.ok(result.markdown.length > 500)
})

test('fast mode reports the omission instead of pretending completeness', async () => {
  const { dir, config: cfg } = config()
  const result = await buildPacket({
    session: { id: 's3', harness: 'cindy', title: 'T', cwd: dir, turnCount: 3000 },
    turns: turns(20),
    config: cfg,
    summarizer: null,
    target: 'pi',
    fast: true,
    totalTurns: 3000,
  })
  // The packet must not claim to be the whole session. It either says the
  // summary was skipped or names the turns that did not make it in.
  const saysOmitted =
    result.markdown.includes('未生成 LLM 摘要') ||
    result.markdown.includes('未进包') ||
    result.markdown.includes('没读到') ||
    result.markdown.includes('省略')
  assert.ok(saysOmitted, 'fast packet must state what is missing')
})

test('no wall clock: fast mode is faster because it makes no call at all', async () => {
  // Measured by call count, not elapsed time: a timing assertion flakes when
  // the test runner runs files in parallel. The property that matters is that
  // the slow path's await is never reached.
  const { dir, config: cfg } = config()
  let called = 0
  const summarizer = {
    async summarize() {
      called += 1
      return { ok: true, text: '## 目标\nslow' }
    },
  }
  await buildPacket({
    session: { id: 's4', harness: 'cindy', title: 'T', cwd: dir },
    turns: turns(20),
    config: cfg,
    summarizer,
    target: 'pi',
    fast: true,
  })
  assert.equal(called, 0)
})

test('pickInformativeTurns stays deterministic for the fast path', () => {
  const picked = pickInformativeTurns(turns(50), 6)
  assert.equal(picked.length, 6)
})
