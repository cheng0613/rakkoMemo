// Layered compression.
//
// The packet used to give the model 35% of the head and 65% of the tail with the
// middle deleted. On a real 415-turn session that meant most of the conversation
// was never seen, so nothing in the middle could be summarised, judged, or even
// mentioned - and once the summary existed there was no way to ask which step
// went wrong, because the steps no longer existed in any processed form.
//
// This compresses in layers and keeps a pointer at every level: overview → part →
// turn range → archive. The pointer is the whole point.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  chunkTurns,
  renderChunk,
  compressSession,
  readCompressed,
  writeCompressed,
  compressCacheDir,
} from '../src/compress.js'

const turn = (index, role, text, size = 100) => ({
  role,
  index,
  at: 1000 + index,
  parts: [{ kind: role, text: text.padEnd(size, 'x') }],
})

const session = (n, size = 100) =>
  Array.from({ length: n }, (_, i) => turn(i, i % 3 === 0 ? 'user' : 'assistant', `t${i}`, size))

/* ------------------------------------------------------------- chunking */

test('every turn lands in exactly one chunk', () => {
  // Losing or duplicating a turn here would silently change the narrative.
  const turns = session(200)
  const chunks = chunkTurns(turns)
  const seen = chunks.flatMap((c) => c.turns.map((t) => t.index))
  assert.equal(seen.length, turns.length)
  assert.deepEqual([...seen].sort((a, b) => a - b), turns.map((t) => t.index))
})

test('chunks cover the session with no gap', () => {
  const turns = session(200)
  const chunks = chunkTurns(turns)
  assert.equal(chunks[0].startTurn, 0)
  assert.equal(chunks[chunks.length - 1].endTurn, 199)
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(chunks[i].startTurn, chunks[i - 1].endTurn + 1, 'a gap between chunks loses turns')
  }
})

test('a chunk never starts mid-exchange', () => {
  // Starting a chunk on an assistant turn would summarise an answer with its
  // question missing.
  const turns = session(200)
  for (const chunk of chunkTurns(turns)) {
    assert.equal(chunk.turns[0].role, 'user', `chunk ${chunk.index} starts with ${chunk.turns[0].role}`)
  }
})

test('one enormous turn is still flushed', () => {
  // A session made of a few huge tool outputs must not become one chunk.
  const turns = [turn(0, 'user', 'a', 50000), turn(1, 'assistant', 'b', 50000)]
  assert.ok(chunkTurns(turns, { maxChars: 1000 }).length >= 2)
})

test('a short session is one chunk', () => {
  assert.equal(chunkTurns(session(3)).length, 1)
})

test('an empty session yields no chunks', () => {
  assert.deepEqual(chunkTurns([]), [])
})

test('rendering a chunk is bounded but says what it left out', () => {
  // Trimming inside a chunk is still a loss, so it has to be visible.
  const chunk = chunkTurns([turn(0, 'user', 'a', 9000)], { maxChars: 200000 })[0]
  const rendered = renderChunk(chunk, { maxChars: 500 })
  assert.ok(rendered.length < 1200)
  assert.match(rendered, /未展开/)
})

/* ------------------------------------------------------------ two layers */

function fakeSummarizer(replies) {
  let i = 0
  return {
    available: true,
    summarize: async () => {
      const text = replies[Math.min(i, replies.length - 1)]
      i += 1
      return { ok: true, text }
    },
  }
}

test('each part keeps the turn range it was built from', async () => {
  const turns = session(200)
  const r = await compressSession({ turns, summarizer: fakeSummarizer(['## 本段内容\nx']) })
  for (const part of r.parts) {
    assert.ok(Array.isArray([part.startTurn, part.endTurn]))
    assert.ok(part.endTurn >= part.startTurn)
  }
  assert.equal(r.parts[0].startTurn, 0)
  assert.equal(r.parts[r.parts.length - 1].endTurn, 199)
})

test('the whole session is covered, not just the ends', async () => {
  // The old behaviour kept head and tail and dropped the middle, which is what
  // made "which step went wrong" unanswerable.
  const turns = session(400)
  const r = await compressSession({ turns, summarizer: fakeSummarizer(['## 本段内容\nx']) })
  assert.equal(r.covered, 400)
  assert.equal(r.totalTurns, 400)
})

test('an overview is produced only when there is more than one part', async () => {
  const many = await compressSession({ turns: session(400), summarizer: fakeSummarizer(['## 本段内容\nx']) })
  assert.ok(many.overview, 'several parts need a joined overview')

  const one = await compressSession({ turns: session(2), summarizer: fakeSummarizer(['## 本段内容\nx']) })
  assert.equal(one.overview, null, 'one part summarised again would be a summary of a summary')
})

test('a model failure leaves a visible gap, not a silent one', async () => {
  // A part that failed must still be listed with its range, or the map would
  // imply nothing happened there.
  const broken = {
    available: true,
    summarize: async () => ({ ok: false, error: 'boom' }),
  }
  const r = await compressSession({ turns: session(200), summarizer: broken })
  assert.ok(r.parts.length > 0)
  assert.ok(r.parts.every((p) => p.text === null && p.error))
  assert.ok(r.failures.length > 0)
  assert.equal(r.overview, null)
})

test('no summarizer still yields the structure', async () => {
  const r = await compressSession({ turns: session(100), summarizer: null })
  assert.ok(r.parts.length > 0)
  assert.ok(r.parts.every((p) => p.error === 'no summarizer configured'))
  assert.ok(r.parts[0].turns > 0, 'the turn counts are still known')
})

test('a throwing summarizer does not lose the compression run', async () => {
  const throws = {
    available: true,
    summarize: async () => {
      throw new Error('network down')
    },
  }
  const r = await compressSession({ turns: session(100), summarizer: throws })
  assert.ok(r.parts.length > 0)
  assert.ok(r.failures.some((f) => /network down/.test(f)))
})

/* --------------------------------------------------------------- caching */

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-compress-'))
  return { dir, config: { relay: { dir } } }
}

test('a result is cached against the archive it describes', () => {
  const { dir, config } = tmpConfig()
  const stat = { size: 100, mtimeMs: 1000 }
  writeCompressed(config, { harness: 'pi', id: 'a' }, { parts: [], overview: 'x' }, stat)
  const back = readCompressed(config, { harness: 'pi', id: 'a' }, stat)
  assert.equal(back.overview, 'x')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a changed archive invalidates the cache', () => {
  // A stale compression describes a conversation that no longer exists.
  const { dir, config } = tmpConfig()
  writeCompressed(config, { harness: 'pi', id: 'a' }, { overview: 'old' }, { size: 100, mtimeMs: 1000 })
  assert.equal(readCompressed(config, { harness: 'pi', id: 'a' }, { size: 200, mtimeMs: 1000 }), null)
  assert.equal(readCompressed(config, { harness: 'pi', id: 'a' }, { size: 100, mtimeMs: 2000 }), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a corrupt cache reads as absent rather than throwing', () => {
  const { dir, config } = tmpConfig()
  const file = path.join(compressCacheDir(config), 'pi', 'a.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{ truncated', 'utf8')
  assert.equal(readCompressed(config, { harness: 'pi', id: 'a' }, { size: 1, mtimeMs: 1 }), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('writing the cache leaves no temp file behind', () => {
  const { dir, config } = tmpConfig()
  writeCompressed(config, { harness: 'pi', id: 'a' }, { overview: 'x' }, { size: 1, mtimeMs: 1 })
  const files = fs.readdirSync(path.join(compressCacheDir(config), 'pi'))
  assert.ok(!files.some((f) => f.endsWith('.tmp')))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the cache lives outside any project', () => {
  // Same rule as the wiki and archive: session content must not be committable.
  const dir = compressCacheDir({})
  assert.match(dir, /\.(rakko-memo|sessionbus)/)
})
