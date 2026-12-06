// Tests for the `jsondir` storage type and the Windows path-root bug it exposed.
//
// CodeBuddy keeps one JSON file per message under a directory tree. Neither
// `sqlite` nor `jsonl` fits: both assume one file holds a table or a stream of
// rows. These tests build a synthetic tree so they do not depend on CodeBuddy
// being installed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadManifest, loadManifests, readSessions, readTurns } from '../src/manifest.js'
import { resolveGlob } from '../src/glob.js'

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-jsondir-'))
  const wsHash = 'ws1'
  const convId = 'conv1'
  const convDir = path.join(root, 'history', wsHash, convId)
  fs.mkdirSync(path.join(convDir, 'messages'), { recursive: true })

  fs.writeFileSync(
    path.join(root, 'history', wsHash, 'index.json'),
    JSON.stringify({
      conversations: [
        {
          id: convId,
          name: 'test conversation',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastMessageAt: '2026-01-01T00:03:00.000Z',
          selectedModelId: 'test-model',
        },
      ],
      current: convId,
    }),
  )

  // Message order must come from createdAt, not from the uuid filenames, so
  // write them out of order on purpose.
  const messages = [
    {
      file: 'zzz.json',
      row: {
        role: 'user',
        id: 'm1',
        createdAt: '2026-01-01T00:01:00.000Z',
        message: JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'hello' }] }),
        extra: JSON.stringify({}),
      },
    },
    {
      file: 'aaa.json',
      row: {
        role: 'assistant',
        id: 'm2',
        createdAt: '2026-01-01T00:02:00.000Z',
        message: JSON.stringify({
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'thinking about it' },
            { type: 'tool-call', toolCallId: 'c1', toolName: 'read_file', args: { path: '/tmp/x' } },
          ],
        }),
        extra: JSON.stringify({}),
      },
    },
    {
      file: 'mmm.json',
      row: {
        role: 'tool',
        id: 'm3',
        createdAt: '2026-01-01T00:03:00.000Z',
        message: JSON.stringify({
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'read_file',
              result: { status: 'success' },
              isError: false,
            },
          ],
        }),
        extra: JSON.stringify({}),
      },
    },
  ]
  for (const { file, row } of messages) {
    fs.writeFileSync(path.join(convDir, 'messages', file), JSON.stringify(row))
  }

  const manifest = {
    id: 'fake',
    name: 'Fake',
    storage: { type: 'jsondir', path: path.join(root, 'history', '*') },
    sessions: {
      indexFile: 'index.json',
      listPath: 'conversations',
      idPath: 'id',
      messagesDir: 'messages',
      map: { title: 'name', model: 'selectedModelId', createdAt: 'createdAt', updatedAt: 'lastMessageAt' },
    },
    messages: {
      envelope: 'openai',
      rolePath: 'role',
      contentPath: 'message',
      atPath: 'createdAt',
    },
  }
  return { root, manifest, convId }
}

test('jsondir reads sessions from an index file', () => {
  const { manifest, convId } = makeTree()
  const sessions = readSessions(manifest)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].id, convId)
  assert.equal(sessions[0].title, 'test conversation')
  assert.equal(sessions[0].model, 'test-model')
  assert.equal(sessions[0].harness, 'fake')
})

test('jsondir orders messages by timestamp, not by filename', () => {
  // Files are named by uuid, so directory order is arbitrary. Relying on it
  // would silently scramble every transcript.
  const { manifest } = makeTree()
  const session = readSessions(manifest)[0]
  const turns = readTurns(manifest, session, { maxTurns: 50 })
  assert.equal(turns.length, 3)
  assert.deepEqual(
    turns.map((t) => t.role),
    ['user', 'assistant', 'tool'],
  )
  assert.ok(turns[0].at < turns[1].at && turns[1].at < turns[2].at)
})

test('the openai envelope unwraps a JSON-encoded message payload', () => {
  // Without this the whole `{role, content}` envelope is treated as one block
  // and every part inside it is lost.
  const { manifest } = makeTree()
  const session = readSessions(manifest)[0]
  const turns = readTurns(manifest, session, { maxTurns: 50 })

  const assistant = turns.find((t) => t.role === 'assistant')
  const kinds = assistant.parts.map((p) => p.kind)
  assert.ok(kinds.includes('reasoning'), `expected reasoning in ${kinds}`)
  assert.ok(kinds.includes('tool_call'), `expected tool_call in ${kinds}`)

  const call = assistant.parts.find((p) => p.kind === 'tool_call')
  assert.equal(call.tool, 'read_file')
  assert.deepEqual(call.input, { path: '/tmp/x' })
})

test('tool-result blocks become tool_result parts', () => {
  const { manifest } = makeTree()
  const session = readSessions(manifest)[0]
  const turns = readTurns(manifest, session, { maxTurns: 50 })
  const tool = turns.find((t) => t.role === 'tool')
  assert.equal(tool.parts[0].kind, 'tool_result')
  assert.equal(tool.parts[0].tool, 'read_file')
})

test('a conversation directory that is missing yields no turns, not an error', () => {
  // The index can outlive a session that was deleted.
  const { manifest, convId, root } = makeTree()
  fs.rmSync(path.join(root, 'history', 'ws1', convId), { recursive: true, force: true })
  const sessions = readSessions(manifest)
  assert.equal(sessions.length, 1, 'the session still appears in the index')
  assert.deepEqual(readTurns(manifest, sessions[0], { maxTurns: 50 }), [])
})

test('one unreadable message does not lose the rest of the conversation', () => {
  const { manifest, root, convId } = makeTree()
  fs.writeFileSync(path.join(root, 'history', 'ws1', convId, 'messages', 'broken.json'), '{not json')
  const session = readSessions(manifest)[0]
  assert.equal(readTurns(manifest, session, { maxTurns: 50 }).length, 3)
})

test('a missing index file yields no sessions rather than throwing', () => {
  const { manifest, root } = makeTree()
  fs.rmSync(path.join(root, 'history', 'ws1', 'index.json'))
  assert.deepEqual(readSessions(manifest), [])
})

test('jsondir is a valid storage type', () => {
  // Validation happens when a manifest is loaded from disk.
  const { manifest, root } = makeTree()
  const file = path.join(root, 'manifest.json')
  fs.writeFileSync(file, JSON.stringify(manifest))
  const loaded = loadManifest(file)
  assert.equal(loaded.storage.type, 'jsondir')
})

test('an unknown storage type is rejected', () => {
  const { manifest, root } = makeTree()
  manifest.storage.type = 'nosuchtype'
  const file = path.join(root, 'bad.json')
  fs.writeFileSync(file, JSON.stringify(manifest))
  assert.throws(() => loadManifest(file), /unsupported storage type/)
})

test('resolveGlob can return directories, not only files', () => {
  const { root } = makeTree()
  const pattern = path.join(root, 'history', '*')
  assert.equal(resolveGlob(pattern).length, 0, 'file mode must skip directories')
  assert.equal(resolveGlob(pattern, { directories: true }).length, 1)
})

test('a Windows drive root keeps its separator', () => {
  // path.join('', 'C:') returns 'C:', which is drive-relative and silently
  // loses the root. Every manifest path starts with a drive letter on Windows,
  // so this made the whole scan read the wrong directory.
  if (process.platform !== 'win32') return
  const found = resolveGlob(`${process.env.LOCALAPPDATA}/CodeBuddyExtension/Data/*/CodeBuddyIDE/*/history/*`, {
    directories: true,
  })
  for (const dir of found) {
    assert.ok(/^[a-zA-Z]:[\\/]/.test(dir), `path lost its root separator: ${dir}`)
  }
})

test('the real codebuddy manifest is loaded and its storage is jsondir', () => {
  const manifests = loadManifests(path.join(process.cwd(), 'manifests'))
  const cb = manifests.find((m) => m.id === 'codebuddy')
  assert.ok(cb, 'codebuddy manifest should load')
  assert.equal(cb.storage.type, 'jsondir')
  assert.equal(cb.messages.envelope, 'openai')
  assert.ok(cb.sessions.listPath)
  assert.ok(cb.sessions.idPath)
})

test('reading the real codebuddy manifest never throws', () => {
  // CodeBuddy may or may not be installed on the machine running the tests.
  const manifests = loadManifests(path.join(process.cwd(), 'manifests'))
  const cb = manifests.find((m) => m.id === 'codebuddy')
  const sessions = readSessions(cb)
  assert.ok(Array.isArray(sessions))
  for (const session of sessions) {
    assert.ok(session.id, 'every session needs an id')
    assert.equal(session.harness, 'codebuddy')
    assert.ok(Array.isArray(readTurns(cb, session, { maxTurns: 20 })))
  }
})
