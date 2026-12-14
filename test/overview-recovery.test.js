// Recovering a failed overview without recompressing the session.
//
// Measured on `cadence`: compressSession wrote eleven parts over 340 turns and then the
// single joining call returned `juneyao-gateway: empty response`. The compression was
// complete except for the only layer that carries `## 未完成` - so its page had no
// unfinished items, and the project looked finished.
//
// Recompressing to fix that spends eleven model calls to replace one. `buildOverview`
// runs the one, against the parts already on disk.

import test from 'node:test'
import assert from 'node:assert/strict'

import { buildOverview } from '../src/compress.js'

const PARTS = [
  { index: 0, startTurn: 1, endTurn: 40, text: '第一段的内容' },
  { index: 1, startTurn: 41, endTurn: 90, text: '第二段的内容' },
]

test('one call joins every part, with turn ranges the overview prompt needs', async () => {
  const calls = []
  const summarizer = {
    available: true,
    summarize: async (text, { system }) => {
      calls.push({ text, system })
      return { ok: true, text: '## 未完成\n1. 一件真正没做的事。\n' }
    },
  }
  const built = await buildOverview(PARTS, summarizer)

  assert.equal(built.ok, true)
  assert.match(built.overview, /未完成/)
  assert.equal(calls.length, 1, 'one model call, not one per part')
  assert.match(calls[0].system, /未完成/, 'the overview prompt still asks for that section')
  assert.match(calls[0].text, /第 1 段/, 'parts are labelled')
  assert.match(calls[0].text, /第 1–40 轮/, 'with the turn range each conclusion rests on')
})

test('a single part needs no overview', async () => {
  // An overview of one summary is a summary of a summary. compressSession already skips
  // that case; recovery must agree, or it would rewrite a good compression with a worse
  // one.
  let called = 0
  const summarizer = { available: true, summarize: async () => ((called += 1), { ok: true, text: 'x' }) }
  const built = await buildOverview([PARTS[0]], summarizer)
  assert.equal(built.ok, false)
  assert.equal(called, 0)
})

test('an empty model response is reported, not stored', async () => {
  // This is the failure that produced the broken page: the provider answered ok with no
  // text, and an empty overview reads as a session with nothing unfinished.
  const summarizer = { available: true, summarize: async () => ({ ok: false, error: 'empty response' }) }
  const built = await buildOverview(PARTS, summarizer)
  assert.equal(built.ok, false)
  assert.match(built.error, /empty response/)
})

test('no provider is reported without a call', async () => {
  const built = await buildOverview(PARTS, { available: false })
  assert.equal(built.ok, false)
  assert.match(built.error, /no summarizer/)
})
