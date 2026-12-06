// Attachment parsing tests.
//
// Before this existed, `blockToParts` had no `image` / `file` case, so uploads
// fell through to `default` and returned null. They were dropped silently - not
// only at handoff, but in the session panel too. These tests pin the shapes
// verified against real session files on this machine.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { partsFromContent, renderTurn, describeAttachment, formatBytes, mimeExt } from '../src/schema.js'

// Declared in manifests/pi.json
const PI = { types: { image: { source: 'inline', dataPath: 'data', mimePath: 'mimeType' } } }
// Declared in manifests/claude.json
const CLAUDE = {
  types: {
    file: { source: 'path+content', namePath: 'filename', pathPath: 'content.file.filePath', textPath: 'content.file.content' },
  },
}

const JPEG_B64 = Buffer.alloc(1000, 7).toString('base64')

test('an inline base64 image becomes an attachment part', () => {
  const [part] = partsFromContent([{ type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }], 'user', PI)
  assert.equal(part.kind, 'attachment')
  assert.equal(part.attachment.source, 'inline')
  assert.equal(part.attachment.mime, 'image/jpeg')
  assert.equal(part.attachment.size, 1000)
  assert.equal(part.attachment.data, JPEG_B64)
  assert.match(part.attachment.sha256, /^[0-9a-f]{64}$/)
})

test('base64 never lands in part.text', () => {
  // This is the whole point of a separate part kind. A 170 KB screenshot in
  // `text` would blow the transcript budget, poison the LLM input and make the
  // handoff packet unreadable.
  const [part] = partsFromContent([{ type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }], 'user', PI)
  assert.equal(part.text, undefined)
  const rendered = renderTurn({ parts: [part] })
  assert.ok(!rendered.includes(JPEG_B64.slice(0, 40)), 'rendered turn must not contain payload bytes')
  assert.ok(rendered.length < 200, `rendered line should stay short, got ${rendered.length}`)
})

test('a file block with a path and inline text keeps both', () => {
  const block = {
    type: 'file',
    filename: 'C:\\Users\\Cheng\\Desktop\\plan.md',
    content: { type: 'text', file: { filePath: 'C:\\Users\\Cheng\\Desktop\\plan.md', content: '# Plan\nbody' } },
  }
  const [part] = partsFromContent([block], 'user', CLAUDE)
  assert.equal(part.kind, 'attachment')
  assert.equal(part.attachment.source, 'path+content')
  assert.equal(part.attachment.name, 'C:\\Users\\Cheng\\Desktop\\plan.md')
  assert.equal(part.attachment.path, 'C:\\Users\\Cheng\\Desktop\\plan.md')
  assert.equal(part.attachment.text, '# Plan\nbody')
  assert.equal(part.attachment.size, Buffer.byteLength('# Plan\nbody', 'utf8'))
})

test('the inline text is a real snapshot, not a placeholder', () => {
  // Verified on disk: for a Claude file block, sha256 of the inline text
  // matched sha256 of the file on disk exactly. The inline copy is preferred
  // over re-reading the path, which may have changed since.
  const text = '# Plan\nbody'
  const [part] = partsFromContent(
    [{ type: 'file', filename: 'a.md', content: { type: 'text', file: { filePath: 'a.md', content: text } } }],
    'user',
    CLAUDE,
  )
  assert.equal(part.attachment.text, text)
  assert.match(part.attachment.sha256, /^[0-9a-f]{64}$/)
})

test('an undeclared block type is still dropped', () => {
  // Attachments are declared per manifest, not hardcoded. A block type nobody
  // declared must not be guessed at - but it also must not crash.
  const parts = partsFromContent([{ type: 'image', data: JPEG_B64 }], 'user', {})
  assert.equal(parts.length, 0)
  const noDecl = partsFromContent([{ type: 'image', data: JPEG_B64 }], 'user')
  assert.equal(noDecl.length, 0)
})

test('a declared type whose fields are missing does not vanish', () => {
  // The declaration promises a field the block does not have. Returning null
  // would silently drop the resource again, which is the exact bug this change
  // exists to fix, so it is kept as an unclassified attachment.
  const [part] = partsFromContent([{ type: 'file', filename: 'x.md' }], 'user', CLAUDE)
  assert.equal(part.kind, 'attachment')
  assert.equal(part.attachment.source, 'unknown')
  assert.equal(part.attachment.name, 'x.md')
})

test('an inline image without a filename gets a usable name', () => {
  // pi records no filename at all, so "(unnamed)" would be all the user sees.
  const [jpeg] = partsFromContent([{ type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }], 'user', PI)
  assert.equal(jpeg.attachment.name, 'image.jpg')
  const [png] = partsFromContent([{ type: 'image', data: JPEG_B64, mimeType: 'image/png' }], 'user', PI)
  assert.equal(png.attachment.name, 'image.png')
})

test('attachments sit alongside text in the same turn', () => {
  const parts = partsFromContent(
    [{ type: 'text', text: '看看这张图' }, { type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }],
    'user',
    PI,
  )
  assert.deepEqual(parts.map((p) => p.kind), ['user', 'attachment'])
  // The text part must stay clean.
  assert.equal(parts[0].text, '看看这张图')
})

test('the same payload hashes the same across turns', () => {
  // Two sessions on this machine share a JPEG with an identical sha256, which
  // is why blobs are content-addressed. Hashing must be stable.
  const make = () => partsFromContent([{ type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }], 'user', PI)[0]
  assert.equal(make().attachment.sha256, make().attachment.sha256)
})

test('size is the decoded length, not the base64 length', () => {
  const [part] = partsFromContent([{ type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }], 'user', PI)
  assert.equal(part.attachment.size, 1000)
  assert.ok(part.attachment.data.length > part.attachment.size, 'base64 is larger than the bytes it encodes')
})

/* ------------------------------------------------------------ rendering */

test('describeAttachment shows origin so a reader can tell what survives', () => {
  // An inline payload exists only in the transcript; a path-only reference
  // points at a file that may have changed or been deleted. The rendering has
  // to make that difference visible.
  assert.match(describeAttachment({ name: 'a.jpg', source: 'inline' }), /\[inline\]/)
  assert.match(describeAttachment({ name: 'a.md', source: 'path', path: 'C:\\a.md' }), /path: C:\\a\.md/)
  assert.equal(describeAttachment(null), '[attachment]')
})

test('formatBytes stays human-readable across magnitudes', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(174054), '170.0 KB')
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB')
  assert.equal(formatBytes(0), '')
  assert.equal(formatBytes(-1), '')
})

test('mimeExt falls back to the subtype for unknown types', () => {
  assert.equal(mimeExt('image/jpeg'), 'jpg')
  assert.equal(mimeExt('image/png'), 'png')
  assert.equal(mimeExt('application/pdf'), 'pdf')
  assert.equal(mimeExt('application/vnd.openxmlformats-officedocument.presentationml.presentation'), 'vndopenx')
  assert.equal(mimeExt('image/jpeg; charset=binary'), 'jpg')
  assert.equal(mimeExt('weird'), 'bin')
})
