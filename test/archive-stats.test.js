// What the archive actually contains.
//
// The figure that needs proving is the orphan count. Blobs are content-addressed
// and shared between sessions, so "unreferenced" cannot be decided from one
// archive - it requires scanning every one. Getting it wrong in the other
// direction (calling a shared blob an orphan) would invite a user to delete the
// only copy of an attachment, so the tests check both directions:
//
//   - a blob one session references is not an orphan
//   - a blob two sessions reference is not an orphan
//   - a blob nothing references is an orphan
//
// The rest is about the report being honest: an absent archive reports absent,
// sub-megabyte sizes are readable, and nothing here deletes anything.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { archiveReport, renderArchiveReport } from '../src/archive-stats.js'

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-stats-'))
  return {
    dir,
    config: { relay: { dir }, archive: { dir: path.join(dir, 'archive') }, wiki: { dir: path.join(dir, 'wiki') } },
  }
}

/** Write one archive whose turns reference the given blobs. */
function writeSession(dir, { harness = 'pi', id, turns = 2, title = 'a session', blobs = [] }) {
  const root = path.join(dir, 'archive')
  const file = path.join(root, harness, `${id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lines = [JSON.stringify({ type: 'header', harness, id, title, turns, cwd: '/proj' })]
  lines.push(JSON.stringify({ type: 'turn', index: 0, role: 'user', parts: [{ kind: 'user', text: 'hello' }] }))
  for (const blob of blobs) {
    lines.push(JSON.stringify({ type: 'turn', index: 1, role: 'user', parts: [{ kind: 'attachment', blob, name: blob }] }))
  }
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

function writeBlob(dir, name, bytes) {
  const blobDir = path.join(dir, 'archive', 'blobs')
  fs.mkdirSync(blobDir, { recursive: true })
  fs.writeFileSync(path.join(blobDir, name), Buffer.alloc(bytes))
}

test('an absent archive reports absent rather than an empty archive', () => {
  const { config } = tempConfig()
  const report = archiveReport(config)
  assert.equal(report.exists, false)
  assert.equal(report.totals.sessions, 0)
  assert.match(renderArchiveReport(report), /归档目录不存在/)
})

test('a blob that nothing references is reported as an orphan', () => {
  const { dir, config } = tempConfig()
  writeSession(dir, { id: 's1', blobs: ['aaa.png'] })
  writeBlob(dir, 'aaa.png', 100)
  writeBlob(dir, 'bbb.png', 200)

  const report = archiveReport(config)
  assert.equal(report.totals.blobCount, 2)
  assert.equal(report.totals.orphanCount, 1)
  assert.deepEqual(report.orphans.map((o) => o.name), ['bbb.png'])
  assert.equal(report.totals.orphanBytes, 200)
})

test('a blob shared by two sessions is not an orphan', () => {
  // Content addressing means the same screenshot can be referenced twice. Calling
  // it an orphan would invite deleting the only copy both sessions point at.
  const { dir, config } = tempConfig()
  writeSession(dir, { harness: 'pi', id: 's1', blobs: ['shared.png'] })
  writeSession(dir, { harness: 'cindy', id: 's2', blobs: ['shared.png'] })
  writeBlob(dir, 'shared.png', 300)

  const report = archiveReport(config)
  assert.equal(report.totals.sessions, 2)
  assert.equal(report.totals.orphanCount, 0)
  assert.deepEqual(report.orphans, [])
})

test('sessions are listed largest first, so the biggest cost is named', () => {
  const { dir, config } = tempConfig()
  writeSession(dir, { id: 'small', turns: 2 })
  writeSession(dir, { id: 'big', turns: 400, title: 'a much longer conversation '.repeat(200) })

  const report = archiveReport(config)
  assert.equal(report.sessions[0].id, 'big')
  assert.equal(report.sessions[0].turns, 400)
})

test('turn counts come from the header, and totals add them up', () => {
  const { dir, config } = tempConfig()
  writeSession(dir, { id: 'a', turns: 7 })
  writeSession(dir, { id: 'b', turns: 3 })

  const report = archiveReport(config)
  assert.equal(report.totals.turns, 10)
})

test('an archive with a malformed header still appears, with an unknown turn count', () => {
  // The session exists and costs space; hiding it because one line is bad would
  // make the report understate the archive.
  const { dir, config } = tempConfig()
  const root = path.join(dir, 'archive')
  fs.mkdirSync(path.join(root, 'pi'), { recursive: true })
  fs.writeFileSync(path.join(root, 'pi', 'bad.jsonl'), 'not json\n', 'utf8')

  const report = archiveReport(config)
  assert.equal(report.totals.sessions, 1)
  assert.equal(report.sessions[0].turns, null)
})

test('the blob directory is not counted as a harness', () => {
  const { dir, config } = tempConfig()
  writeSession(dir, { id: 's1' })
  writeBlob(dir, 'x.png', 10)

  const report = archiveReport(config)
  assert.equal(report.totals.sessions, 1)
  assert.ok(!report.sessions.some((s) => s.harness === 'blobs'))
})

test('a sub-megabyte size is printed readably, not as 0.0 MB', () => {
  const { dir, config } = tempConfig()
  writeSession(dir, { id: 's1', blobs: ['one.png'] })
  writeBlob(dir, 'one.png', 2048)

  const text = renderArchiveReport(archiveReport(config))
  assert.ok(!text.includes('0.0 MB'), `a small archive must not read as 0.0 MB:\n${text}`)
  assert.match(text, /2 KB|KB/)
})

test('orphans are reported with a warning that says nothing is removed', () => {
  const { dir, config } = tempConfig()
  writeSession(dir, { id: 's1' })
  writeBlob(dir, 'lost.png', 100)

  const report = archiveReport(config)
  assert.ok(report.warnings.some((w) => w.includes('没有任何归档引用')))
  // The wording matters: a report that reads as "3 orphans, run this to clean"
  // would get exactly that run, on data nobody can undelete.
  assert.ok(report.warnings.some((w) => w.includes('不删除')))
})

test('reporting writes nothing and deletes nothing', () => {
  const { dir, config } = tempConfig()
  writeSession(dir, { id: 's1', blobs: ['keep.png'] })
  writeBlob(dir, 'keep.png', 100)
  writeBlob(dir, 'stray.png', 100)

  const before = fs.readdirSync(dir, { recursive: true }).sort()
  archiveReport(config)
  renderArchiveReport(archiveReport(config))
  const after = fs.readdirSync(dir, { recursive: true }).sort()

  assert.deepEqual(after, before)
  assert.ok(fs.existsSync(path.join(dir, 'archive', 'blobs', 'stray.png')), 'an orphan is reported, never removed')
})
