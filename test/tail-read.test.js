// The status poll must stay cheap without changing its answer.
//
// `/api/sessions` asks for the last three turns of every session. With 574
// sessions and transcripts up to 5 MB, doing that literally took ~6 seconds,
// which is longer than the panel's 4-second poll - so the UI never caught up and
// felt frozen.
//
// Two things were fixed, and both can silently change results if done wrong:
//
//   - JSONL and SQLite now read only a tail window instead of the whole file
//     or table
//   - the tail is cached per session until that session's `updatedAt` moves
//
// So these tests compare against a full read rather than against a snapshot of
// the optimised code: the only acceptable outcome is the same turns.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readTurns, readTurnTail } from '../src/manifest.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-tail-'))
}

/** A JSONL manifest shaped like claude.json's. */
const jsonlManifest = {
  id: 'fake',
  storage: { type: 'jsonl', sessionPath: 'x' },
  sessions: { fromHeader: 'summary' },
  messages: {
    include: ['user', 'assistant'],
    rolePath: 'type',
    contentPath: 'message',
    atPath: 'timestamp',
  },
}

/** Write a transcript of `n` turns, padded so the file is realistically large. */
function writeJsonl(file, n, { pad = 200 } = {}) {
  const lines = [JSON.stringify({ type: 'summary', sessionId: 's1' })]
  for (let i = 0; i < n; i += 1) {
    lines.push(
      JSON.stringify({
        type: i % 2 === 0 ? 'user' : 'assistant',
        timestamp: 1000 + i,
        message: `turn-${i} ${'x'.repeat(pad)}`,
      }),
    )
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

const texts = (turns) => turns.map((t) => (t.parts?.[0]?.text ?? '').split(' ')[0])

test('a JSONL tail read returns exactly what a full read would', () => {
  const dir = tempDir()
  const file = path.join(dir, 'a.jsonl')
  writeJsonl(file, 40)
  const session = { sourceFile: file, id: 's1' }

  const full = readTurns(jsonlManifest, session, { maxTurns: Infinity })
  const tail = readTurnTail(jsonlManifest, session, 3)

  assert.deepEqual(texts(tail), texts(full).slice(-3))
})

test('the tail is correct even when the window has to grow', () => {
  // Skipped rows (the `summary` line, and any type not in `include`) mean the
  // last few turns can sit further back than the last few lines. The window has
  // to expand until it has enough turns - a fixed-size read would return fewer.
  const dir = tempDir()
  const file = path.join(dir, 'b.jsonl')
  const lines = []
  for (let i = 0; i < 30; i += 1) {
    lines.push(JSON.stringify({ type: 'summary', timestamp: i }))
    lines.push(JSON.stringify({ type: i % 2 === 0 ? 'user' : 'assistant', timestamp: 100 + i, message: `turn-${i}` }))
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const session = { sourceFile: file, id: 's1' }

  // The tail path returns the last N real turns. A bounded read from the top
  // instead inserts a synthetic "turns omitted" marker as its first entry. For
  // the status machine the tail path is strictly better - one more real turn -
  // and this asserts it really returns five turns rather than being quietly
  // shorter.
  const tail = readTurnTail(jsonlManifest, session, 5)
  assert.deepEqual(texts(tail), ['turn-25', 'turn-26', 'turn-27', 'turn-28', 'turn-29'])
})

test('a tail read of a small file falls back to reading all of it', () => {
  // A file smaller than the window is not a tail at all; returning "I read the
  // last 64 KB" would be a lie about coverage.
  const dir = tempDir()
  const file = path.join(dir, 'c.jsonl')
  writeJsonl(file, 3, { pad: 10 })
  const session = { sourceFile: file, id: 's1' }

  assert.deepEqual(texts(readTurnTail(jsonlManifest, session, 2)), ['turn-1', 'turn-2'])
})

test('a partially written last line does not lose the turns before it', () => {
  // A live harness appends while we read. The last line can be half-written, and
  // treating that as fatal would blank the status of a session that is actively
  // running.
  const dir = tempDir()
  const file = path.join(dir, 'd.jsonl')
  writeJsonl(file, 5)
  fs.appendFileSync(file, '{"type":"user","timestamp":99,"mess', 'utf8')
  const session = { sourceFile: file, id: 's1' }

  const tail = readTurnTail(jsonlManifest, session, 3)
  assert.deepEqual(texts(tail), ['turn-2', 'turn-3', 'turn-4'])
})

test('a malformed line in the middle does not shift the tail', () => {
  const dir = tempDir()
  const file = path.join(dir, 'e.jsonl')
  const lines = []
  for (let i = 0; i < 10; i += 1) {
    if (i === 4) lines.push('not json at all')
    lines.push(JSON.stringify({ type: i % 2 === 0 ? 'user' : 'assistant', timestamp: 100 + i, message: `turn-${i}` }))
  }
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const session = { sourceFile: file, id: 's1' }

  assert.deepEqual(texts(readTurnTail(jsonlManifest, session, 3)), ['turn-7', 'turn-8', 'turn-9'])
})

test('an unbounded read is still unbounded', () => {
  // The archive depends on this: a bounded read must never be served to a caller
  // that asked for everything, or the archive silently loses turns.
  const dir = tempDir()
  const file = path.join(dir, 'f.jsonl')
  writeJsonl(file, 50, { pad: 10 })
  const session = { sourceFile: file, id: 's1' }

  assert.equal(readTurns(jsonlManifest, session, { maxTurns: Infinity }).length, 50)
})
