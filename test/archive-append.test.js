// The archive appends instead of rewriting, and that changes what a crash costs.
//
// Before this, every `writeArchive` replaced the whole file. A 4000-turn session
// meant rewriting five megabytes each time, and a process killed halfway left a
// truncated transcript that read as a conversation which simply ended early -
// silent data loss behind a file that looks fine.
//
// The rules these tests pin, in order of how much damage getting them wrong does:
//
//   1. the same session archived twice must not contain its turns twice
//   2. a crash mid-append must leave everything already written intact
//   3. a session that got SHORTER was compacted, and must be rewritten rather
//      than spliced - appending it would produce a conversation that never
//      existed anywhere
//   4. no archives from before this change are disturbed

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { writeArchive, readArchive, transcriptPath, archiveStatePath } from '../src/archive.js'

const SESSION = { harness: 'pi', id: 'ses-1', title: 'a session', cwd: '/proj', model: 'm', engine: 'e' }

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-append-'))
  return { dir, config: { relay: { dir }, archive: { dir: path.join(dir, 'archive') }, wiki: { dir: path.join(dir, 'wiki') } } }
}

/** n turns, each identifiable by its text. */
const talk = (n, prefix = 'turn') =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    at: 1000 + i,
    parts: [{ kind: i % 2 === 0 ? 'user' : 'assistant', text: `${prefix}-${i}` }],
  }))

const turnTexts = (result) => result.turns.map((t) => t.parts?.[0]?.text ?? null)

test('archiving the same length twice does not duplicate turns', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(5), config })
  const second = writeArchive({ session: SESSION, turns: talk(5), config })

  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(back.total, 5, 'five turns, not ten')
  assert.deepEqual(turnTexts(back), ['turn-0', 'turn-1', 'turn-2', 'turn-3', 'turn-4'])
  assert.equal(second.appended, 0)
  assert.equal(second.rewritten, false, 'nothing to add: keep the file as it is')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a grown session appends only the new turns', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(5), config })
  const before = fs.statSync(transcriptPath(config, SESSION)).size

  const second = writeArchive({ session: SESSION, turns: talk(8), config })
  assert.equal(second.appended, 3, 'only turns 5..7 are written')
  assert.equal(second.rewritten, false)

  const after = fs.statSync(transcriptPath(config, SESSION)).size
  assert.ok(after > before, 'the file grew')

  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(back.total, 8)
  assert.deepEqual(turnTexts(back), ['turn-0', 'turn-1', 'turn-2', 'turn-3', 'turn-4', 'turn-5', 'turn-6', 'turn-7'])
  // Appending must not add a second header: every reader that counts lines would
  // otherwise be off by one per append.
  assert.equal(back.header.turns, 5, 'the header keeps the count from the first write')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('appending preserves the bytes already on disk', () => {
  // The strongest guarantee of append-only: everything before the new turns is
  // byte-identical afterwards, so a crash can only ever cost the tail.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(4), config })
  const file = transcriptPath(config, SESSION)
  const before = fs.readFileSync(file, 'utf8')

  writeArchive({ session: SESSION, turns: talk(6), config })
  const after = fs.readFileSync(file, 'utf8')

  assert.ok(after.startsWith(before), 'the earlier bytes are untouched')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a crash between the write and the state file loses nothing', () => {
  // Simulate the state file being behind the transcript, which is what a kill
  // between `appendFileSync` and the state rename leaves behind.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(5), config })

  // Roll the recorded count back: the file still holds 5 turns.
  const stateFile = archiveStatePath(config, SESSION)
  fs.writeFileSync(stateFile, JSON.stringify({ turns: 2 }), 'utf8')

  const result = writeArchive({ session: SESSION, turns: talk(5), config })
  // It re-writes from turn 2. A duplicate is recoverable; a skipped turn is not.
  assert.equal(result.appended, 3)
  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.deepEqual(turnTexts(back), ['turn-0', 'turn-1', 'turn-2', 'turn-3', 'turn-4', 'turn-2', 'turn-3', 'turn-4'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a session that got shorter was compacted, so the archive is rewritten not spliced', () => {
  // This is the rule that matters most. If a harness compacts a session, its
  // turn count drops. Appending would stitch the compacted tail onto the old
  // head and produce a conversation that never happened.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(10), config })

  const result = writeArchive({ session: SESSION, turns: talk(3, 'after-compact'), config })
  assert.equal(result.truncated, true)
  assert.equal(result.rewritten, true)

  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(back.total, 3, 'the compacted conversation replaces the old one')
  assert.deepEqual(turnTexts(back), ['after-compact-0', 'after-compact-1', 'after-compact-2'])
  assert.equal(back.header.truncated, true, 'the header records that it replaced a longer archive')
  assert.equal(back.header.replacedTurns, 10)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an archive written before this change is counted from disk, not treated as empty', () => {
  // Existing installs have transcripts and no state file. Treating those as empty
  // would rewrite every one of them on the next handoff.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(6), config })
  fs.rmSync(archiveStatePath(config, SESSION))

  const result = writeArchive({ session: SESSION, turns: talk(8), config })
  assert.equal(result.appended, 2, 'it found the six turns already on disk')
  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(back.total, 8)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an empty session still writes a header, so it is distinguishable from never archived', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: [], config })
  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(back.total, 0)
  assert.equal(back.header.id, 'ses-1', 'the header is what says "archived and empty"')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the state file records what was written, after the bytes', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(4), config })
  const state = JSON.parse(fs.readFileSync(archiveStatePath(config, SESSION), 'utf8'))
  assert.equal(state.turns, 4)
  assert.equal(state.truncated, false)
  assert.ok(state.updatedAt)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('appended turns are redacted too, not only the first write', () => {
  // Redaction happens per write. An append that skipped it would leave a
  // credential on disk that the first pass had removed everywhere else.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(2), config })
  const leaky = [
    ...talk(2),
    { role: 'user', at: 9, parts: [{ kind: 'user', text: 'token: sk-ant-api03-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' }] },
  ]
  writeArchive({ session: SESSION, turns: leaky, config })

  const raw = fs.readFileSync(transcriptPath(config, SESSION), 'utf8')
  assert.ok(!raw.includes('sk-ant-api03-DDDD'), 'the appended line must be redacted as well')
  fs.rmSync(dir, { recursive: true, force: true })
})
