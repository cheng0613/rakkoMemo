// Archive tests.
//
// The archive is the only place the original transcript exists: source harness
// databases are read-only and the wiki stores a compressed packet. These tests
// pin the properties that make it trustworthy - nothing truncated, nothing
// leaking, blobs deduplicated, and soft limits that warn instead of deleting.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  archiveRoot,
  transcriptPath,
  writeArchive,
  readArchive,
  archiveSize,
  blobPath,
} from '../src/archive.js'

function tmpConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-archive-'))
  return { dir, config: { archive: { dir, softLimitMb: 200, blobLimitMb: 2048, ...overrides } } }
}

const SESSION = { harness: 'pi', id: 'sess-1' }

const INLINE_IMAGE = {
  kind: 'attachment',
  attachment: {
    name: 'shot.jpg',
    mime: 'image/jpeg',
    source: 'inline',
    data: Buffer.alloc(1000, 7).toString('base64'),
  },
}

const PATH_AND_TEXT = {
  kind: 'attachment',
  attachment: {
    name: 'plan.md',
    source: 'path+content',
    path: 'C:\\Users\\Cheng\\Desktop\\plan.md',
    text: '# Plan\nbody',
  },
}

const PATH_ONLY = {
  kind: 'attachment',
  attachment: { name: 'big.bin', source: 'path', path: 'C:\\project\\big.bin' },
}

test('every turn is written, in order, with no truncation', () => {
  const { dir, config } = tmpConfig()
  const turns = Array.from({ length: 50 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    at: 1000 + i,
    parts: [{ kind: i % 2 ? 'assistant' : 'user', text: `turn ${i}` }],
  }))
  const result = writeArchive({ session: SESSION, turns, config })
  assert.equal(result.turns, 50)

  const back = readArchive(config, SESSION)
  assert.equal(back.total, 50, 'nothing may be dropped')
  assert.deepEqual(back.turns.map((t) => t.index), turns.map((_, i) => i))
  assert.equal(back.turns[0].parts[0].text, 'turn 0')
  assert.equal(back.turns[49].parts[0].text, 'turn 49')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('credentials are redacted before anything reaches the disk', () => {
  const { dir, config } = tmpConfig()
  const turns = [
    { role: 'user', at: 1, parts: [{ kind: 'user', text: 'key sk-abcdefghijklmnopqrstuvwx and more' }] },
  ]
  const result = writeArchive({ session: SESSION, turns, config })
  const raw = fs.readFileSync(result.file, 'utf8')
  assert.ok(!raw.includes('sk-abcdefghijklmnopqrstuvwx'), 'plaintext key must not be archived')
  assert.ok(raw.includes('[REDACTED:'), 'a placeholder must be present')
  assert.ok(result.redactions > 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a secret inside an uploaded text snapshot is redacted too', () => {
  // An uploaded document is file content the user happened to attach, and it can
  // hold a key exactly like prose can.
  const { dir, config } = tmpConfig()
  const turns = [
    {
      role: 'user',
      at: 1,
      parts: [
        { kind: 'attachment', attachment: { name: 'notes.md', source: 'path+content', text: 'token: sk-zzzzzzzzzzzzzzzzzzzzzz' } },
      ],
    },
  ]
  const result = writeArchive({ session: SESSION, turns, config })
  const blob = blobPath(config, readArchive(config, SESSION).turns[0].parts[0].blob)
  const blobText = fs.readFileSync(blob, 'utf8')
  assert.ok(!blobText.includes('sk-zzzzzzzzzzzzzzzzzzzzzz'), 'blob must be redacted')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an inline image is written to a blob and not inlined into the transcript', () => {
  const { dir, config } = tmpConfig()
  const result = writeArchive({ session: SESSION, turns: [{ role: 'user', at: 1, parts: [INLINE_IMAGE] }], config })
  const raw = fs.readFileSync(result.file, 'utf8')

  assert.equal(result.blobs.length, 1)
  const record = readArchive(config, SESSION).turns[0].parts[0]
  assert.ok(record.blob, 'the transcript must reference the blob')
  assert.ok(!raw.includes(INLINE_IMAGE.attachment.data.slice(0, 40)), 'payload must not be inlined')

  const full = blobPath(config, record.blob)
  assert.ok(full, 'blob must be retrievable')
  assert.equal(fs.statSync(full).size, 1000, 'decoded size must match')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a path+content attachment archives the snapshot, not the live file', () => {
  // The file at `path` may have changed or been deleted since. The inline text
  // is the snapshot of what the agent actually saw.
  const { dir, config } = tmpConfig()
  const result = writeArchive({ session: SESSION, turns: [{ role: 'user', at: 1, parts: [PATH_AND_TEXT] }], config })
  const record = readArchive(config, SESSION).turns[0].parts[0]
  assert.equal(record.source, 'path+content')
  assert.equal(record.path, 'C:\\Users\\Cheng\\Desktop\\plan.md')
  assert.equal(fs.readFileSync(blobPath(config, record.blob), 'utf8'), '# Plan\nbody')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a path-only attachment is never copied', () => {
  // These are the user's own project files. Copying them would break the rule
  // that sessionbus never writes into a user project, and they can be huge.
  const { dir, config } = tmpConfig()
  const result = writeArchive({ session: SESSION, turns: [{ role: 'user', at: 1, parts: [PATH_ONLY] }], config })
  assert.equal(result.blobs.length, 0, 'no blob for a path-only reference')
  const record = readArchive(config, SESSION).turns[0].parts[0]
  assert.equal(record.blob, undefined)
  assert.equal(record.path, 'C:\\project\\big.bin', 'the path is still recorded')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('identical payloads are stored once', () => {
  // Two sessions on this machine were found carrying the same JPEG with an
  // identical hash, so deduplication is a real saving, not a theoretical one.
  const { dir, config } = tmpConfig()
  const turns = [
    { role: 'user', at: 1, parts: [INLINE_IMAGE] },
    { role: 'user', at: 2, parts: [INLINE_IMAGE] },
  ]
  const result = writeArchive({ session: SESSION, turns, config })
  const blobs = fs.readdirSync(path.join(dir, 'blobs'))
  assert.equal(blobs.length, 1, 'the same bytes must occupy one file')
  assert.equal(result.blobs.length, 2, 'both turns still reference it')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a wrong sha256 from the harness cannot become the blob address', () => {
  // Trusting a supplied hash would let two different payloads collide on one
  // file, silently corrupting whichever was written first.
  const { dir, config } = tmpConfig()
  const bogus = {
    kind: 'attachment',
    attachment: { name: 'a.jpg', mime: 'image/jpeg', source: 'inline', sha256: 'deadbeef', data: Buffer.alloc(10, 1).toString('base64') },
  }
  const result = writeArchive({ session: SESSION, turns: [{ role: 'user', at: 1, parts: [bogus] }], config })
  const record = readArchive(config, SESSION).turns[0].parts[0]
  assert.notEqual(record.blob, 'deadbeef.jpg')
  assert.match(record.blob, /^[0-9a-f]{64}\.jpg$/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('blob extension follows the mime type', () => {
  const cases = [
    { mime: 'image/jpeg', expect: '.jpg' },
    { mime: 'image/png', expect: '.png' },
    { mime: 'application/pdf', expect: '.pdf' },
  ]
  for (const { mime, expect } of cases) {
    // A fresh config per case. Reusing one directory made the second write an
    // append with nothing to add, because the archive already held those turns -
    // which is correct behaviour, but it leaves `blobs` empty and this test is
    // about the extension, not about append semantics.
    const { dir, config } = tmpConfig()
    const part = { kind: 'attachment', attachment: { name: 'x', mime, source: 'inline', data: Buffer.alloc(8, 3).toString('base64') } }
    const result = writeArchive({ session: SESSION, turns: [{ role: 'user', at: 1, parts: [part] }], config })
    assert.ok(result.blobs[0]?.endsWith(expect), `${mime} should give ${expect}, got ${result.blobs[0]}`)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('reading back a slice returns the right window', () => {
  const { dir, config } = tmpConfig()
  const turns = Array.from({ length: 20 }, (_, i) => ({ role: 'user', at: i, parts: [{ kind: 'user', text: `t${i}` }] }))
  writeArchive({ session: SESSION, turns, config })
  const window = readArchive(config, { ...SESSION, offset: 5, limit: 3 })
  assert.equal(window.total, 20)
  assert.equal(window.turns.length, 3)
  assert.deepEqual(window.turns.map((t) => t.parts[0].text), ['t5', 't6', 't7'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('reading a session that was never archived returns null', () => {
  const { dir, config } = tmpConfig()
  assert.equal(readArchive(config, { harness: 'pi', id: 'nope' }), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------------------ soft limits */

test('soft limits warn and stop - they never delete', () => {
  // Auto-deleting would defeat the point of an archive: the user may not know
  // which sessions matter, and removing their data to save space is not a
  // recoverable mistake.
  const { dir, config } = tmpConfig({ softLimitMb: 0.001, blobLimitMb: 0.001 })
  const turns = [
    { role: 'user', at: 1, parts: [{ kind: 'user', text: 'x'.repeat(4000) }, INLINE_IMAGE] },
  ]
  writeArchive({ session: SESSION, turns, config })

  const size = archiveSize(config)
  assert.ok(size.warnings.length >= 1, 'a warning must be raised')
  assert.ok(size.transcriptBytes > 0 && size.blobBytes > 0)

  // Nothing was removed.
  assert.ok(fs.existsSync(transcriptPath(config, SESSION)), 'transcript must survive')
  assert.equal(fs.readdirSync(path.join(dir, 'blobs')).length, 1, 'blob must survive')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('transcripts and blobs are measured separately', () => {
  // A pile of screenshots must not make the transcript warning meaningless.
  const { dir, config } = tmpConfig({ softLimitMb: 200, blobLimitMb: 0.0005 })
  writeArchive({ session: SESSION, turns: [{ role: 'user', at: 1, parts: [INLINE_IMAGE] }], config })
  const size = archiveSize(config)
  assert.equal(size.warnings.length, 1, 'only the blob limit is exceeded')
  assert.match(size.warnings[0], /附件/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a small archive raises no warning', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }], config })
  assert.deepEqual(archiveSize(config).warnings, [])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('measuring a root that does not exist yet is not an error', () => {
  // The archive root is only created on the first handoff, so asking for its
  // size beforehand must not throw.
  const dir = path.join(os.tmpdir(), `sb-archive-missing-${Date.now()}`)
  const size = archiveSize({ archive: { dir } })
  assert.equal(size.exists, false)
  assert.equal(size.totalBytes, 0)
  assert.deepEqual(size.warnings, [])
})

/* ------------------------------------------------------------ path safety */

test('a session id cannot escape the archive directory', () => {
  const { dir, config } = tmpConfig()
  const file = transcriptPath(config, { harness: '../../etc', id: '../../../passwd' })
  assert.ok(file.startsWith(dir + path.sep), `must stay under the root, got ${file}`)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('blobPath refuses traversal and unknown names', () => {
  const { dir, config } = tmpConfig()
  assert.equal(blobPath(config, '../../etc/passwd'), null)
  assert.equal(blobPath(config, '/etc/passwd'), null)
  assert.equal(blobPath(config, null), null)
  assert.equal(blobPath(config, 'does-not-exist.jpg'), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('archiveRoot defaults to the user-level directory', () => {
  // User-level, so no project git can ever commit a transcript.
  const root = archiveRoot({})
  assert.match(root, /\.(rakko-memo|sessionbus)[\\/]archive$/, 'must live in the user data dir')
  assert.ok(path.isAbsolute(root))
})
