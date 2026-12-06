// Archive search and turn-reading tests.
//
// Search is keyword-based on purpose: no embedding provider, no index, works
// offline. That matters because the situation this whole feature serves is the
// source agent's quota being dead, when nothing can call an API. The known cost
// is synonyms, and these tests pin that limitation rather than hide it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeArchive } from '../src/archive.js'
import { searchArchive, readArchivedTurns } from '../src/search.js'

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-'))
  const config = { archive: { dir } }

  writeArchive({
    session: { harness: 'pi', id: 's1' },
    config,
    turns: [
      { role: 'user', at: 1, parts: [{ kind: 'user', text: '为什么选 Electron 而不是 Tauri' }] },
      {
        role: 'assistant',
        at: 2,
        parts: [{ kind: 'assistant', text: '本机没有 Rust 和 MSVC 工具链，Electron 可以直接复用 Node 核心。' }],
      },
      {
        role: 'assistant',
        at: 3,
        parts: [
          { kind: 'tool_call', tool: 'bash', input: { command: 'npm run desktop' } },
          { kind: 'tool_result', text: 'started' },
        ],
      },
      { role: 'user', at: 4, parts: [{ kind: 'user', text: '中午吃什么' }] },
      { role: 'assistant', at: 5, parts: [{ kind: 'assistant', text: 'Electron 窗口已隐藏，热键可以唤起。' }] },
    ],
  })

  writeArchive({
    session: { harness: 'claude', id: 's2' },
    config,
    turns: [{ role: 'user', at: 10, parts: [{ kind: 'user', text: 'Electron 托盘图标不显示' }] }],
  })

  return { dir, config }
}

test('a single term finds every turn containing it', () => {
  const { dir, config } = fixture()
  const r = searchArchive(config, { query: 'Electron' })
  assert.equal(r.terms.length, 1)
  assert.ok(r.matches.length >= 3, 'should match pi and claude turns')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('all terms must appear in the same turn', () => {
  // AND, not OR: an agent asking "why Electron" wants turns mentioning both,
  // and a loose OR would bury the answer under every turn containing "为什么".
  const { dir, config } = fixture()
  const r = searchArchive(config, { query: 'Electron Tauri' })
  assert.equal(r.matches.length, 1)
  assert.match(r.matches[0].snippet, /Tauri/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a query whose terms never co-occur returns nothing', () => {
  const { dir, config } = fixture()
  const r = searchArchive(config, { query: 'Electron 吃什么' })
  assert.equal(r.matches.length, 0)
  assert.ok(r.scanned > 0, 'it must still report that it looked')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('search is case-insensitive', () => {
  const { dir, config } = fixture()
  const lower = searchArchive(config, { query: 'electron' })
  const upper = searchArchive(config, { query: 'ELECTRON' })
  assert.equal(lower.matches.length, upper.matches.length)
  assert.ok(lower.matches.length > 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a snippet is a window, not the whole turn', () => {
  // A caller asking a question wants the sentence that answers it, not 40 KB of
  // tool output around it.
  const { dir, config } = fixture()
  const r = searchArchive(config, { query: 'Tauri' })
  assert.ok(r.matches[0].snippet.length < 600, `snippet should stay short, got ${r.matches[0].snippet.length}`)
  assert.match(r.matches[0].snippet, /Tauri/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('every match carries enough to locate the turn', () => {
  const { dir, config } = fixture()
  const [m] = searchArchive(config, { query: 'Tauri' }).matches
  assert.equal(m.harness, 'pi')
  assert.equal(m.session, 's1')
  assert.equal(typeof m.turn, 'number')
  assert.equal(m.role, 'user')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the harness filter restricts the scan', () => {
  const { dir, config } = fixture()
  const r = searchArchive(config, { query: 'Electron', harness: 'claude' })
  assert.equal(r.matches.length, 1)
  assert.equal(r.matches[0].harness, 'claude')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the limit is honoured and truncation is reported', () => {
  const { dir, config } = fixture()
  const r = searchArchive(config, { query: 'Electron', limit: 1 })
  assert.equal(r.matches.length, 1)
  assert.equal(r.truncated, true, 'a caller must know more matches exist')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an empty query is refused rather than returning everything', () => {
  const { dir, config } = fixture()
  for (const q of ['', '   ', null, undefined]) {
    const r = searchArchive(config, { query: q })
    assert.equal(r.matches.length, 0)
    assert.equal(r.error, 'empty query')
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an absent archive root is not an error', () => {
  const dir = path.join(os.tmpdir(), `sb-search-missing-${Date.now()}`)
  const r = searchArchive({ archive: { dir } }, { query: 'anything' })
  assert.deepEqual(r.matches, [])
  assert.equal(r.scanned, 0)
})

test('synonyms are missed, and that is a known limit', () => {
  // Pinning the limitation rather than hiding it. A future vector index could
  // fix this behind the same interface without changing callers.
  const { dir, config } = fixture()
  const r = searchArchive(config, { query: '桌面壳' })
  assert.equal(r.matches.length, 0, 'keyword search cannot equate Electron with 桌面壳')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('attachment names are searchable and reported', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-att-'))
  const config = { archive: { dir } }
  writeArchive({
    session: { harness: 'cindy', id: 's3' },
    config,
    turns: [
      {
        role: 'user',
        at: 1,
        parts: [
          { kind: 'user', text: '总结这个文档' },
          { kind: 'attachment', attachment: { name: 'CSE演示平台.docx', source: 'path', path: 'C:\\x\\CSE演示平台.docx' } },
        ],
      },
    ],
  })
  const r = searchArchive(config, { query: 'CSE演示平台' })
  assert.equal(r.matches.length, 1, 'the upload must be findable by name')
  assert.deepEqual(r.matches[0].attachments, ['CSE演示平台.docx'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a payload never appears in a snippet', () => {
  // Archive records keep blobs out of the transcript, and search must not
  // reintroduce them.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-b64-'))
  const config = { archive: { dir } }
  const b64 = Buffer.alloc(400, 9).toString('base64')
  writeArchive({
    session: { harness: 'pi', id: 's4' },
    config,
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'attachment', attachment: { name: 'a.jpg', mime: 'image/jpeg', source: 'inline', data: b64 } }] }],
  })
  const r = searchArchive(config, { query: 'a.jpg' })
  assert.ok(!r.matches[0].snippet.includes(b64.slice(0, 30)), 'no payload bytes in results')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a corrupt line does not stop the scan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-bad-'))
  const config = { archive: { dir } }
  writeArchive({
    session: { harness: 'pi', id: 's5' },
    config,
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'findme' }] }],
  })
  const file = path.join(dir, 'pi', 's5.jsonl')
  fs.appendFileSync(file, 'this is not json\n', 'utf8')
  const r = searchArchive(config, { query: 'findme' })
  assert.equal(r.matches.length, 1, 'a bad line must not hide the good ones')
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------------------ turn reading */

test('a window around a turn returns exactly that window', () => {
  const { dir, config } = fixture()
  const r = readArchivedTurns(config, { harness: 'pi', session: 's1', around: 2, before: 1, after: 1 })
  assert.equal(r.total, 5)
  assert.equal(r.start, 1)
  assert.equal(r.end, 4)
  assert.equal(r.turns.length, 3)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a window is clamped at the edges', () => {
  const { dir, config } = fixture()
  const head = readArchivedTurns(config, { harness: 'pi', session: 's1', around: 0, before: 5, after: 1 })
  assert.equal(head.start, 0, 'cannot start before the first turn')
  const tail = readArchivedTurns(config, { harness: 'pi', session: 's1', around: 4, before: 1, after: 5 })
  assert.equal(tail.end, 5, 'cannot read past the last turn')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('omitting around reads from the start', () => {
  const { dir, config } = fixture()
  const r = readArchivedTurns(config, { harness: 'pi', session: 's1', limit: 2 })
  assert.equal(r.start, 0)
  assert.equal(r.turns.length, 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('reading an unknown session returns null', () => {
  const { dir, config } = fixture()
  assert.equal(readArchivedTurns(config, { harness: 'pi', session: 'nope' }), null)
  assert.equal(readArchivedTurns(config, { harness: 'nope', session: 's1' }), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a session id cannot escape the archive root', () => {
  const { dir, config } = fixture()
  const r = readArchivedTurns(config, { harness: '../../etc', session: '../../../passwd' })
  assert.equal(r, null, 'traversal must not read an arbitrary file')
  fs.rmSync(dir, { recursive: true, force: true })
})
