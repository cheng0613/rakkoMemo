// Attachment row tests: Claude records uploads as their own JSONL lines rather
// than as blocks inside a message. The same row type also carries `environment`
// and `model` bookkeeping, so only the declared payload types may become
// attachments.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadManifests, readSessions, readTurns } from '../src/manifest.js'

const FILE_ROW = {
  type: 'attachment',
  renderedRole: 'user',
  timestamp: '2026-11-18T10:50:57.128Z',
  attachment: {
    type: 'file',
    filename: 'C:\\Users\\Cheng\\Desktop\\plan.md',
    content: { type: 'text', file: { filePath: 'C:\\Users\\Cheng\\Desktop\\plan.md', content: '# Plan\nbody' } },
  },
}

const ENVIRONMENT_ROW = {
  type: 'attachment',
  renderedRole: 'system',
  timestamp: '2026-11-18T10:50:57.000Z',
  attachment: { type: 'environment', snapshot: { workingDirectory: 'C:\\work', platform: 'win32' } },
}

const MODEL_ROW = {
  type: 'attachment',
  renderedRole: 'system',
  timestamp: '2026-11-18T10:50:57.001Z',
  attachment: { type: 'model', identity: { modelId: 'some-model' }, text: 'You are powered by some-model.' },
}

/** Write a throwaway Claude-shaped session and read it back through the manifest. */
function readFixture(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-attach-'))
  const file = path.join(dir, 'session.jsonl')
  // `sessions.scan.include` filters on row.type too, so a fixture made only of
  // attachment rows is not recognised as a session at all. One ordinary user row
  // gives it an id and a title.
  const seed = {
    type: 'user',
    sessionId: 'fixture-session',
    cwd: 'C:\\work',
    timestamp: '2026-11-18T10:49:00.000Z',
    message: { role: 'user', content: 'start' },
  }
  fs.writeFileSync(file, [seed, ...rows].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'manifests/claude.json'), 'utf8'))
  manifest.storage = { type: 'jsonl', path: file }
  const sessions = readSessions(manifest, process.cwd())
  const turns = sessions.length ? readTurns(manifest, sessions[0], 400) : []
  fs.rmSync(dir, { recursive: true, force: true })
  return turns
}

test('a standalone attachment row becomes an attachment turn', () => {
  const turns = readFixture([FILE_ROW])
  const attachments = turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment')
  assert.equal(attachments.length, 1)
  assert.equal(attachments[0].attachment.source, 'path+content')
  assert.equal(attachments[0].attachment.name, 'C:\\Users\\Cheng\\Desktop\\plan.md')
  assert.equal(attachments[0].attachment.text, '# Plan\nbody')
})

test('the row role comes from renderedRole, not from the absent message.role', () => {
  // These rows have no `message` object at all, so `rolePath` resolves to
  // undefined. Without renderedRole the row would be classified as meta and
  // dropped by the keepMeta filter.
  const turns = readFixture([FILE_ROW])
  const attachmentTurn = turns.find((t) => t.parts.some((p) => p.kind === 'attachment'))
  assert.ok(attachmentTurn, 'the attachment row must survive')
  assert.equal(attachmentTurn.role, 'user')
})

test('environment and model rows are not mistaken for uploads', () => {
  // Both use `type: "attachment"` and must not be archived as blobs.
  const turns = readFixture([ENVIRONMENT_ROW, MODEL_ROW])
  const attachments = turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment')
  assert.equal(attachments.length, 0)
})

test('the manifest includes attachment rows in its row filter', () => {
  // `include` filters on row.type. Without "attachment" in that list the rows
  // never reach the parser at all, which is how uploads went missing.
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'manifests/claude.json'), 'utf8'))
  assert.ok(manifest.messages.include.includes('attachment'))
  assert.equal(manifest.messages.attachmentRows.rowType, 'attachment')
  assert.equal(manifest.messages.attachmentRows.payloadPath, 'attachment')
  assert.ok(manifest.messages.attachmentRows.types.file, 'file must be declared as a real upload')
})

test('a mixed session keeps uploads and ordinary turns side by side', () => {
  const rows = [
    { type: 'user', timestamp: '2026-11-18T10:50:00.000Z', message: { role: 'user', content: '读一下这个文件' } },
    FILE_ROW,
    ENVIRONMENT_ROW,
    { type: 'assistant', timestamp: '2026-11-18T10:51:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } },
  ]
  const turns = readFixture(rows)
  const kinds = turns.map((t) => t.role)
  assert.ok(kinds.includes('user') && kinds.includes('assistant'))
  const attachments = turns.flatMap((t) => t.parts).filter((p) => p.kind === 'attachment')
  assert.equal(attachments.length, 1, 'exactly one upload, bookkeeping rows excluded')
})

test('pi declares inline images, claude declares path+content files', () => {
  // The two harnesses store uploads differently, which is why the declaration
  // lives in the manifest rather than in code.
  const pi = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'manifests/pi.json'), 'utf8'))
  const claude = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'manifests/claude.json'), 'utf8'))
  assert.equal(pi.messages.attachments.types.image.source, 'inline')
  assert.equal(claude.messages.attachments.types.file.source, 'path+content')
})
