// The session scan is cached per file, and the only thing that makes that safe is
// noticing when a file changed.
//
// The scan runs on every poll. Without a cache it re-parsed pi's and claude's
// entire JSONL archives - 3.6 seconds every five seconds, blocking the event loop
// while it ran, which is what made the panel freeze.
//
// A cache here has exactly one dangerous failure: reporting a session that has
// moved on as if it had not. So these tests are about invalidation, not speed.
//
//   - unchanged file: the cached result is served (the win)
//   - file grew: the new turns are visible (the risk)
//   - file rewritten at the same mtime: size catches it
//   - an explicit clear really clears

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readSessions, clearScanCache } from '../src/manifest.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-scan-'))
}

/** A bare-JSONL manifest shaped like pi.json: no header, metadata scanned. */
function manifestFor(dir) {
  return {
    id: 'fake',
    name: 'Fake',
    storage: { type: 'jsonl', path: path.join(dir, '*.jsonl').replace(/\\/g, '/') },
    sessions: {
      scan: {
        include: ['user', 'assistant'],
        idPath: 'sessionId',
        titlePath: 'session.title',
        cwdPath: 'cwd',
        modelPath: 'message.model',
        createdAtPath: 'timestamp',
        updatedAtPath: 'timestamp',
        usagePath: 'message.usage',
      },
    },
    messages: { include: ['user', 'assistant'], rolePath: 'type', contentPath: 'message' },
  }
}

/** Write a transcript of `n` turns; returns nothing, the file is the state. */
function writeJsonl(file, n, { sessionId = 's1', startAt = 1000 } = {}) {
  const lines = []
  for (let i = 0; i < n; i += 1) {
    lines.push(
      JSON.stringify({
        type: i % 2 === 0 ? 'user' : 'assistant',
        sessionId,
        timestamp: startAt + i,
        cwd: '/proj',
        message: { model: 'm1', content: `turn-${i}` },
      }),
    )
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

test('an unchanged file is served from the cache, and returns the same answer', () => {
  clearScanCache()
  const dir = tempDir()
  const file = path.join(dir, 'a.jsonl')
  writeJsonl(file, 10)
  const manifest = manifestFor(dir)

  const first = readSessions(manifest, { env: { ...process.env } })
  const second = readSessions(manifest, { env: { ...process.env } })
  assert.deepEqual(
    second.map((s) => ({ id: s.id, updatedAt: s.updatedAt, turns: s.turnCount })),
    first.map((s) => ({ id: s.id, updatedAt: s.updatedAt, turns: s.turnCount })),
  )
})

test('a file that grew is re-read, not served stale', () => {
  // The whole point of the cache is skipping work, and the whole risk is skipping
  // a session that moved. This is the risk.
  clearScanCache()
  const dir = tempDir()
  const file = path.join(dir, 'b.jsonl')
  writeJsonl(file, 5)
  const manifest = manifestFor(dir)

  const before = readSessions(manifest, { env: { ...process.env } })[0]
  assert.equal(before.turnCount, 5)
  assert.equal(before.updatedAt, 1000 + 4)

  writeJsonl(file, 12)
  const after = readSessions(manifest, { env: { ...process.env } })[0]
  assert.equal(after.turnCount, 12, 'the new turns must be visible')
  assert.equal(after.updatedAt, 1000 + 11, 'the timestamp must move with the file')
})

test('a rewrite at the same mtime is caught by the size', () => {
  // Some filesystems only resolve mtime to the second, so two writes can share one.
  // Size is the second half of the key for exactly that case.
  clearScanCache()
  const dir = tempDir()
  const file = path.join(dir, 'c.jsonl')
  writeJsonl(file, 3)
  const manifest = manifestFor(dir)
  const stat = fs.statSync(file)

  readSessions(manifest, { env: { ...process.env } })
  writeJsonl(file, 9, { startAt: 2000 })
  // Force the original mtime back, leaving size as the only difference.
  fs.utimesSync(file, stat.atime, stat.mtime)

  const after = readSessions(manifest, { env: { ...process.env } })[0]
  assert.equal(after.turnCount, 9, 'size must invalidate the entry when mtime cannot')
})

test('a new file appears without clearing the cache', () => {
  clearScanCache()
  const dir = tempDir()
  const manifest = manifestFor(dir)
  writeJsonl(path.join(dir, 'one.jsonl'), 4, { sessionId: 'a' })
  assert.equal(readSessions(manifest, { env: { ...process.env } }).length, 1)

  writeJsonl(path.join(dir, 'two.jsonl'), 4, { sessionId: 'b' })
  const both = readSessions(manifest, { env: { ...process.env } })
  assert.equal(both.length, 2, 'the directory listing is not cached, only file contents')
})

test('an unchanged session keeps its identity, so cache hits are actually hits', () => {
  // If the cached result were rebuilt per call, two reads would return equal-but-
  // -distinct objects and a caller comparing identity would redo its own work.
  clearScanCache()
  const dir = tempDir()
  writeJsonl(path.join(dir, 'd.jsonl'), 6)
  const manifest = manifestFor(dir)

  const first = readSessions(manifest, { env: { ...process.env } })[0]
  const second = readSessions(manifest, { env: { ...process.env } })[0]
  assert.equal(first, second)
})

test('clearing the cache forces a real re-read', () => {
  clearScanCache()
  const dir = tempDir()
  const file = path.join(dir, 'e.jsonl')
  writeJsonl(file, 4)
  const manifest = manifestFor(dir)

  const first = readSessions(manifest, { env: { ...process.env } })[0]
  clearScanCache()
  const second = readSessions(manifest, { env: { ...process.env } })[0]
  assert.notEqual(first, second, 'a clear must not be served from the old entry')
  assert.deepEqual(second.turnCount, first.turnCount)
})

test('cache: false bypasses it, for callers that must not be served a snapshot', () => {
  clearScanCache()
  const dir = tempDir()
  writeJsonl(path.join(dir, 'f.jsonl'), 4)
  const manifest = manifestFor(dir)

  const cached = readSessions(manifest, { env: { ...process.env } })[0]
  const fresh = readSessions(manifest, { env: { ...process.env }, cache: false })[0]
  assert.notEqual(cached, fresh)
  assert.equal(cached.turnCount, fresh.turnCount)
})

test('sessions with the same timestamp sort the same way every time', () => {
  // Two sessions written in the same second share an `updatedAt`, and the tie
  // used to be resolved by whichever file was read first - so the same scan could
  // list them differently on consecutive calls. The per-file cache made that
  // visible, but the ordering was never stable to begin with.
  clearScanCache()
  const dir = tempDir()
  const manifest = manifestFor(dir)
  // Same startAt: identical timestamps.
  writeJsonl(path.join(dir, 'z.jsonl'), 3, { sessionId: 'zzz', startAt: 5000 })
  writeJsonl(path.join(dir, 'a.jsonl'), 3, { sessionId: 'aaa', startAt: 5000 })

  const first = readSessions(manifest, { env: { ...process.env } }).map((s) => s.id)
  const second = readSessions(manifest, { env: { ...process.env } }).map((s) => s.id)
  clearScanCache()
  const third = readSessions(manifest, { env: { ...process.env } }).map((s) => s.id)

  assert.deepEqual(second, first, 'a cache hit must not reorder the list')
  assert.deepEqual(third, first, 'nor must a cold read')
})
