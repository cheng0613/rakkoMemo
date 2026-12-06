// Cindy attachment tests.
//
// Cindy stores uploads differently from both other harnesses: as `images` /
// `files` arrays sitting *beside* `text` in the message envelope, not as content
// blocks. Verified across every message in the database: the only shape present
// is `{name, path}` - a reference to the user's own file with nothing inlined.
//
// The envelope parser used to read only `text`, so every Cindy upload was
// dropped from the transcript.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadManifests, readSessions, readTurns } from '../src/manifest.js'

const CINDY_ATTACHMENTS = {
  envelopeFields: {
    files: { source: 'path', namePath: 'name', pathPath: 'path' },
    images: { source: 'path', namePath: 'name', pathPath: 'path' },
  },
}

/** A Cindy envelope as it actually appears in the `content` column. */
function envelope({ text = '总结这个文档', files = [], images = [] } = {}) {
  return { text, images, files, slashCommandRanges: [] }
}

function turnsFor(content, { attachments = CINDY_ATTACHMENTS, role = 'user', maxTurns = 400 } = {}) {
  // Drive the envelope parser through a real manifest-shaped call.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cindy-'))
  const file = path.join(dir, 's.jsonl')
  const row = {
    type: 'user',
    sessionId: 'fixture',
    timestamp: '2026-12-06T10:00:00.000Z',
    message: { role, content: JSON.stringify(content) },
  }
  fs.writeFileSync(file, JSON.stringify(row) + '\n', 'utf8')

  const manifest = {
    id: 'cindy-fixture',
    storage: { type: 'jsonl', path: file },
    sessions: { scan: { include: ['user'], idPath: 'sessionId', titlePath: 'message.content', cwdPath: 'cwd' } },
    messages: { rolePath: 'message.role', contentPath: 'message.content', atPath: 'timestamp', envelope: 'cindy', attachments },
  }
  const sessions = readSessions(manifest, process.cwd())
  const turns = sessions.length ? readTurns(manifest, sessions[0], { maxTurns }) : []
  fs.rmSync(dir, { recursive: true, force: true })
  return turns
}

test('a file beside text becomes an attachment part', () => {
  const turns = turnsFor(
    envelope({ files: [{ name: 'CSE演示平台.docx', path: 'C:\\Users\\Cheng\\Desktop\\CSE演示平台.docx' }] }),
  )
  const attachments = turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment')
  assert.equal(attachments.length, 1)
  assert.equal(attachments[0].attachment.name, 'CSE演示平台.docx')
  assert.equal(attachments[0].attachment.path, 'C:\\Users\\Cheng\\Desktop\\CSE演示平台.docx')
})

test('the text of the message is still read', () => {
  // Reading only `text` is the bug this fixes; fixing it must not lose the text.
  const turns = turnsFor(envelope({ text: '总结这个文档', files: [{ name: 'a.docx', path: 'C:\\a.docx' }] }))
  const text = turns.flatMap((t) => t.parts).find((p) => p.kind === 'user')
  assert.equal(text.text, '总结这个文档')
})

test('a path-only upload is recorded as path, never as inline data', () => {
  // Cindy inlines nothing, so declaring `inline` would be a lie and would make
  // the archiver write an empty blob.
  const turns = turnsFor(envelope({ files: [{ name: 'a.docx', path: 'C:\\a.docx' }] }))
  const attachment = turns.flatMap((t) => t.parts).find((p) => p.kind === 'attachment').attachment
  assert.equal(attachment.source, 'path')
  assert.equal(attachment.data, undefined)
  assert.equal(attachment.text, undefined)
})

test('both images and files are read', () => {
  const turns = turnsFor(
    envelope({
      images: [{ name: 'shot.png', path: 'C:\\shot.png' }],
      files: [{ name: 'deck.pptx', path: 'C:\\deck.pptx' }],
    }),
  )
  const names = turns
    .flatMap((t) => t.parts)
    .filter((p) => p.kind === 'attachment')
    .map((p) => p.attachment.name)
  assert.deepEqual(names.sort(), ['deck.pptx', 'shot.png'])
})

test('several uploads in one message all survive', () => {
  const turns = turnsFor(
    envelope({
      files: [
        { name: 'a.docx', path: 'C:\\a.docx' },
        { name: 'b.pptx', path: 'C:\\b.pptx' },
        { name: 'c.xlsx', path: 'C:\\c.xlsx' },
      ],
    }),
  )
  assert.equal(turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment').length, 3)
})

test('a message with no uploads yields no attachment parts', () => {
  const turns = turnsFor(envelope({ text: 'just talking' }))
  assert.equal(turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment').length, 0)
})

test('a name is derived from the path when the harness omits it', () => {
  const turns = turnsFor(envelope({ files: [{ path: 'C:\\Users\\Cheng\\Desktop\\report.docx' }] }))
  const attachment = turns.flatMap((t) => t.parts).find((p) => p.kind === 'attachment').attachment
  assert.equal(attachment.name, 'report.docx')
})

test('an empty files array is not an attachment', () => {
  const turns = turnsFor(envelope({ files: [], images: [] }))
  assert.equal(turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment').length, 0)
})

test('without a declaration, envelope uploads stay invisible', () => {
  // Attachments are declared per manifest. A harness that declares nothing must
  // not have its uploads guessed at. Pass null rather than undefined, since an
  // undefined value would fall back to this file's default declaration.
  const turns = turnsFor(envelope({ files: [{ name: 'a.docx', path: 'C:\\a.docx' }] }), { attachments: null })
  assert.equal(turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment').length, 0)
})

test('the shipped cindy manifest declares both envelope fields', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'manifests/cindy.json'), 'utf8'))
  const fields = manifest.messages.attachments.envelopeFields
  assert.ok(fields.files, 'files must be declared')
  assert.ok(fields.images, 'images must be declared')
  assert.equal(fields.files.source, 'path', 'Cindy inlines nothing, so path-only is correct')
})

/* --------------------------------------------------------- long sessions */

test('trimming a long session keeps the opening turns', () => {
  // A plain slice(-maxTurns) drops the oldest turns, and that is where uploads
  // live: the user attaches a document in the first message, then talks for
  // hundreds of turns. This was found on a real 432-message Cindy session whose
  // attachment sat in message 1.
  const rows = []
  for (let i = 0; i < 50; i += 1) {
    rows.push(
      i === 0
        ? envelope({ text: 'first', files: [{ name: 'deck.pptx', path: 'C:\\deck.pptx' }] })
        : envelope({ text: `turn ${i}` }),
    )
  }
  const turns = turnsForRows(rows, 10)
  const attachments = turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment')
  assert.equal(attachments.length, 1, 'the upload in the first turn must survive trimming')
  assert.equal(attachments[0].attachment.name, 'deck.pptx')
})

test('the gap left by trimming is recorded, not silently hidden', () => {
  const rows = Array.from({ length: 50 }, (_, i) => envelope({ text: `turn ${i}` }))
  const turns = turnsForRows(rows, 10)
  const marker = turns.flatMap((t) => t.parts).find((p) => p.text && p.text.includes('省略'))
  assert.ok(marker, 'a reader must be told that turns were omitted')
  assert.match(marker.text, /归档/)
})

test('a session shorter than the limit is returned whole', () => {
  const rows = Array.from({ length: 5 }, (_, i) => envelope({ text: `turn ${i}` }))
  const turns = turnsForRows(rows, 400)
  assert.equal(turns.length, 5)
  assert.equal(turns.flatMap((t) => t.parts).find((p) => p.text && p.text.includes('省略')), undefined)
})

function turnsForRows(contents, maxTurns) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cindy-rows-'))
  const file = path.join(dir, 's.jsonl')
  const lines = contents.map((content, i) =>
    JSON.stringify({
      type: 'user',
      sessionId: 'fixture',
      timestamp: `2026-12-06T10:${String(i).padStart(2, '0')}:00.000Z`,
      message: { role: 'user', content: JSON.stringify(content) },
    }),
  )
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')

  const manifest = {
    id: 'cindy-fixture',
    storage: { type: 'jsonl', path: file },
    sessions: { scan: { include: ['user'], idPath: 'sessionId', titlePath: 'message.content' } },
    messages: { rolePath: 'message.role', contentPath: 'message.content', atPath: 'timestamp', envelope: 'cindy', attachments: CINDY_ATTACHMENTS },
  }
  const sessions = readSessions(manifest, process.cwd())
  const turns = sessions.length ? readTurns(manifest, sessions[0], { maxTurns }) : []
  fs.rmSync(dir, { recursive: true, force: true })
  return turns
}
