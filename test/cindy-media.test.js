// Regression tests for Cindy's `cindy_process_media` attachments.
//
// Shape: {"text":"","cindy_process_media":[{"kind":"image","url":"cindy-media://blobs/<sha>.<ext>"}]}
//
// `text` is empty, so partsFromContent('') returned [] and the whole row was
// dropped - 9 messages of a real session vanished, including every image the
// agent had looked at. The payload is not in the transcript at all: Cindy keeps
// it in its own content-addressed store and names it by URL.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { resolveBlobUrl } from '../src/schema.js'
import { readSessions, readTurns } from '../src/manifest.js'
import { writeArchive, readArchive } from '../src/archive.js'

const SHA = '9e009a3989e77b98b993d941fdd0166d291c899e4b7c9952128799ff8f3a5946'
const PNG_SHA = '2cf8509b667153b4abe34c655bf4393de52652eda506bc9efff78c52df2c88f9'

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-media-'))
  return { dir, config: { archive: { dir } } }
}

/** A fake harness blob store laid out the way the manifest declares. */
function tmpBlobStore(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-blobs-'))
  for (const [sha, content] of Object.entries(files)) {
    const shard = path.join(root, sha.slice(0, 2))
    fs.mkdirSync(shard, { recursive: true })
    fs.writeFileSync(path.join(shard, sha + '.png'), content)
  }
  return {
    root,
    store: { dir: root, scheme: 'cindy-media://blobs/', shard: 2 },
  }
}

const DECLARED = {
  envelopeFields: {
    cindy_process_media: { source: 'blobUrl', urlPath: 'url' },
  },
}

function mediaEnvelope(url, text = '') {
  return { text, cindy_process_media: [{ kind: 'image', url }] }
}

/**
 * Read one Cindy envelope through a real manifest, the way the store does.
 *
 * `partsFromContent` is the block-level reader and knows nothing about envelope
 * siblings, so testing through it would exercise the wrong path - the media
 * arrays are only reached by the `envelope: 'cindy'` parser.
 */
function turnsFor(content, { attachments = DECLARED, role = 'tool' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cindy-media-'))
  const file = path.join(dir, 's.jsonl')
  const row = {
    type: 'user',
    sessionId: 'fixture',
    timestamp: '2026-12-06T10:00:00.000Z',
    message: { role, content: JSON.stringify(content) },
  }
  fs.writeFileSync(file, JSON.stringify(row) + '\n', 'utf8')

  const manifest = {
    id: 'cindy-media-fixture',
    storage: { type: 'jsonl', path: file },
    sessions: { scan: { include: ['user'], idPath: 'sessionId', titlePath: 'message.content' } },
    messages: {
      rolePath: 'message.role',
      contentPath: 'message.content',
      atPath: 'timestamp',
      envelope: 'cindy',
      roleMap: { tool_result: 'tool' },
      attachments,
    },
  }
  const sessions = readSessions(manifest, process.cwd())
  const turns = sessions.length ? readTurns(manifest, sessions[0], { maxTurns: 400 }) : []
  fs.rmSync(dir, { recursive: true, force: true })
  return turns
}

/** All parts of the single turn produced by turnsFor(). */
function partsFor(content, options) {
  const turns = turnsFor(content, options)
  return turns[0]?.parts ?? []
}

function attachmentsFor(content, options) {
  return partsFor(content, options).filter((p) => p.kind === 'attachment').map((p) => p.attachment)
}

/* ------------------------------------------------------ reading the shape */

test('an empty-text row carrying media is no longer dropped', () => {
  // The exact shape that used to produce zero parts and lose the row.
  const parts = partsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`))
  assert.ok(parts.length > 0, 'a row with media must not be empty')
  assert.equal(parts[0].kind, 'attachment')
})

test('the media attachment is classified as blobUrl and keeps its URL', () => {
  const att = attachmentsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`))[0]
  assert.equal(att.source, 'blobUrl')
  assert.equal(att.url, `cindy-media://blobs/${SHA}.jpg`)
})

test('no base64 payload enters part.text', () => {
  // The payload is not in this shape at all, but the invariant must hold: an
  // attachment never inflates the transcript.
  for (const p of partsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`))) {
    if (p.kind === 'attachment') continue
    assert.ok(!/data:image|base64/i.test(p.text ?? ''), 'no payload may leak into text')
  }
})

test('text alongside media is still read', () => {
  const parts = partsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`, 'Read image file [image/jpeg]'))
  const text = parts.find((p) => p.kind !== 'attachment')
  assert.ok(text, 'the text part must survive')
  assert.match(text.text, /Read image file/)
  assert.equal(parts.filter((p) => p.kind === 'attachment').length, 1)
})

test('a name and mime are derived from the URL when the shape gives none', () => {
  const jpg = attachmentsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`))[0]
  assert.equal(jpg.mime, 'image/jpeg')
  assert.equal(jpg.name, `${SHA}.jpg`)

  const png = attachmentsFor(mediaEnvelope(`cindy-media://blobs/${PNG_SHA}.png`))[0]
  assert.equal(png.mime, 'image/png')
})

test('several media items in one row all survive', () => {
  const atts = attachmentsFor({
    text: '',
    cindy_process_media: [
      { kind: 'image', url: `cindy-media://blobs/${SHA}.jpg` },
      { kind: 'image', url: `cindy-media://blobs/${PNG_SHA}.png` },
    ],
  })
  assert.equal(atts.length, 2)
})

test('a media item with no url is kept as unknown, never dropped', () => {
  const atts = attachmentsFor({ text: '', cindy_process_media: [{ kind: 'image' }] })
  assert.equal(atts.length, 1)
  assert.equal(atts[0].source, 'unknown')
})

test('a row with neither text nor media is still empty', () => {
  // The fix must not turn genuinely empty rows into phantom turns.
  assert.equal(turnsFor({ text: '' }).length, 0)
})

test('a manifest without the declaration is unaffected', () => {
  // `undefined` would fall back to the default, so pass a manifest that simply
  // declares no attachments at all.
  const parts = partsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`), { attachments: {} })
  assert.equal(parts.length, 0, 'undeclared means unread, same as before')
})

/* ------------------------------------------------------ resolving the URL */

test('resolveBlobUrl finds a sharded file', () => {
  const { root, store } = tmpBlobStore({ [SHA]: Buffer.from('fake-png-bytes') })
  const found = resolveBlobUrl(`cindy-media://blobs/${SHA}.png`, store)
  assert.ok(found, 'the blob must be found')
  assert.equal(fs.readFileSync(found, 'utf8'), 'fake-png-bytes')
  fs.rmSync(root, { recursive: true, force: true })
})

test('resolveBlobUrl rejects a different scheme', () => {
  const { root, store } = tmpBlobStore({ [SHA]: Buffer.from('x') })
  assert.equal(resolveBlobUrl(`other-scheme://blobs/${SHA}.png`, store), null)
  fs.rmSync(root, { recursive: true, force: true })
})

test('resolveBlobUrl rejects path traversal in the digest', () => {
  // The URL is manifest-controlled but still reaches the filesystem, so a
  // crafted name must not escape the store.
  const { root, store } = tmpBlobStore({ [SHA]: Buffer.from('x') })
  for (const bad of [
    'cindy-media://blobs/../../../../etc/passwd',
    'cindy-media://blobs/..%2f..%2fsecret',
    'cindy-media://blobs/aaaa/../../../secret.png',
  ]) {
    assert.equal(resolveBlobUrl(bad, store), null, `must reject ${bad}`)
  }
  fs.rmSync(root, { recursive: true, force: true })
})

test('resolveBlobUrl returns null for a missing blob', () => {
  const { root, store } = tmpBlobStore({ [SHA]: Buffer.from('x') })
  assert.equal(resolveBlobUrl(`cindy-media://blobs/${'a'.repeat(64)}.png`, store), null)
  fs.rmSync(root, { recursive: true, force: true })
})

test('resolveBlobUrl returns null when no store is declared', () => {
  assert.equal(resolveBlobUrl(`cindy-media://blobs/${SHA}.png`, null), null)
  assert.equal(resolveBlobUrl(`cindy-media://blobs/${SHA}.png`, { dir: 'x' }), null)
})

/* ---------------------------------------------------------- in the archive */

test('a blobUrl attachment is copied into the archive', () => {
  const { dir, config } = tmpConfig()
  const bytes = Buffer.from('89504e47' + 'fake image body', 'binary')
  const { root, store } = tmpBlobStore({ [PNG_SHA]: bytes })

  const result = writeArchive({
    session: { harness: 'cindy', id: 's' },
    turns: [{ role: 'tool', at: 1, parts: partsFor(mediaEnvelope(`cindy-media://blobs/${PNG_SHA}.png`)) }],
    config,
    blobStore: store,
  })

  assert.equal(result.blobs.length, 1, 'the payload must be archived')
  const back = readArchive(config, { harness: 'cindy', id: 's' })
  const att = back.turns[0].parts.find((p) => p.kind === 'attachment')
  assert.ok(att.blob, 'the transcript must reference the blob')
  assert.equal(att.size, bytes.length)

  const stored = fs.readFileSync(path.join(config.archive.dir, 'blobs', att.blob))
  assert.deepEqual(stored, bytes, 'the archived bytes must be the real payload')
  assert.equal(
    crypto.createHash('sha256').update(stored).digest('hex'),
    att.sha256,
    'the recorded hash must be of the bytes actually written',
  )
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

test('the archive hashes the bytes, not the digest in the URL', () => {
  // A store whose file contents disagree with its own filename must not be able
  // to make the archive claim a hash it never verified.
  const { dir, config } = tmpConfig()
  const lying = Buffer.from('not what the name says')
  const { root, store } = tmpBlobStore({ [PNG_SHA]: lying })

  writeArchive({
    session: { harness: 'cindy', id: 's' },
    turns: [{ role: 'tool', at: 1, parts: partsFor(mediaEnvelope(`cindy-media://blobs/${PNG_SHA}.png`)) }],
    config,
    blobStore: store,
  })

  const back = readArchive(config, { harness: 'cindy', id: 's' })
  const att = back.turns[0].parts.find((p) => p.kind === 'attachment')
  const actual = crypto.createHash('sha256').update(lying).digest('hex')
  assert.equal(att.sha256, actual, 'the recorded hash is of the real bytes')
  assert.notEqual(att.sha256, PNG_SHA, 'the URL digest must not be trusted')
  assert.equal(att.urlDigestMismatch, true, 'the disagreement must be recorded')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

test('an unresolvable blobUrl stays visible instead of vanishing', () => {
  const { dir, config } = tmpConfig()
  const { root, store } = tmpBlobStore({})

  writeArchive({
    session: { harness: 'cindy', id: 's' },
    turns: [{ role: 'tool', at: 1, parts: partsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`)) }],
    config,
    blobStore: store,
  })

  const back = readArchive(config, { harness: 'cindy', id: 's' })
  const att = back.turns[0].parts.find((p) => p.kind === 'attachment')
  assert.equal(att.unresolved, true, 'the failure must be recorded')
  assert.equal(att.blob, undefined)
  assert.equal(att.url, `cindy-media://blobs/${SHA}.jpg`, 'the reference must survive')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

test('a blobUrl with no store declared is recorded as unresolved', () => {
  const { dir, config } = tmpConfig()
  writeArchive({
    session: { harness: 'cindy', id: 's' },
    turns: [{ role: 'tool', at: 1, parts: partsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.jpg`)) }],
    config,
    blobStore: null,
  })
  const back = readArchive(config, { harness: 'cindy', id: 's' })
  const att = back.turns[0].parts.find((p) => p.kind === 'attachment')
  assert.equal(att.unresolved, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('identical payloads from the URL store are stored once', () => {
  const { dir, config } = tmpConfig()
  const bytes = Buffer.from('same image twice')
  const { root, store } = tmpBlobStore({ [SHA]: bytes, [PNG_SHA]: bytes })

  const result = writeArchive({
    session: { harness: 'cindy', id: 's' },
    turns: [
      { role: 'tool', at: 1, parts: partsFor(mediaEnvelope(`cindy-media://blobs/${SHA}.png`)) },
      { role: 'tool', at: 2, parts: partsFor(mediaEnvelope(`cindy-media://blobs/${PNG_SHA}.png`)) },
    ],
    config,
    blobStore: store,
  })

  // Two references, one file: deduplication is by content, not by URL.
  assert.equal(new Set(result.blobs).size, 1, 'the same bytes must land in one blob')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

test('path-only attachments are still not copied', () => {
  // The decision that path attachments stay references must not regress when a
  // new source kind is added.
  const { dir, config } = tmpConfig()
  const result = writeArchive({
    session: { harness: 'cindy', id: 's' },
    turns: [
      {
        role: 'user',
        at: 1,
        parts: [
          {
            kind: 'attachment',
            attachment: { name: 'doc.docx', source: 'path', path: 'C:\\Users\\x\\doc.docx' },
          },
        ],
      },
    ],
    config,
  })
  assert.equal(result.blobs.length, 0, 'a path attachment must not be copied')
  fs.rmSync(dir, { recursive: true, force: true })
})
