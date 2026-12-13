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

import { writeArchive, readArchive, transcriptPath, archiveFiles, legacyTranscriptPath, archiveStatePath } from '../src/archive.js'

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
  const before = archiveFiles(config, SESSION).length

  const second = writeArchive({ session: SESSION, turns: talk(8), config })
  assert.equal(second.appended, 3, 'only turns 5..7 are written')
  assert.equal(second.rewritten, false)

  // The archive grows by a version file, not by bytes in one file. Each write lands
  // in its own file so that two writers cannot contend over the same one.
  const after = archiveFiles(config, SESSION).length
  assert.equal(after, before + 1, 'one new version file, holding only the new turns')

  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(back.total, 8)
  assert.deepEqual(turnTexts(back), ['turn-0', 'turn-1', 'turn-2', 'turn-3', 'turn-4', 'turn-5', 'turn-6', 'turn-7'])
  // Appending must not add a second header: every reader that counts lines would
  // otherwise be off by one per append. Only the first version file carries one, and
  // it records what that write saw - which is why it still says 5.
  //
  // That is not a stale answer: `readArchive().total` is counted from the turns, and
  // `session-view` counts them too. A header is a label for the file it opens, not a
  // running total that every writer would have to update.
  assert.equal(back.header.turns, 5, 'the first write\'s header is preserved')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('appending preserves the bytes already on disk', () => {
  // The strongest guarantee of append-only: everything before the new turns is
  // byte-identical afterwards, so a crash can only ever cost the tail.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(4), config })
  const [first] = archiveFiles(config, SESSION)
  const before = fs.readFileSync(first, 'utf8')

  writeArchive({ session: SESSION, turns: talk(6), config })
  // The earlier file is not opened for writing at all - it is read again and must
  // come back byte for byte, which is the guarantee that a crash costs only the tail.
  const after = fs.readFileSync(first, 'utf8')

  assert.equal(after, before, 'the earlier file is untouched')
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

test('an archive from the old single-file layout is read, then superseded', () => {
  // Installs from before this change have `<id>.jsonl` and nothing else. Treating
  // those as empty would rewrite every one of them on the next handoff.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(6), config })
  // Recreate the old layout: move the only version file out as `<id>.jsonl`.
  const [only] = archiveFiles(config, SESSION)
  const legacy = legacyTranscriptPath(config, SESSION)
  fs.writeFileSync(legacy, fs.readFileSync(only, 'utf8'), 'utf8')
  fs.rmSync(transcriptPath(config, SESSION), { recursive: true, force: true })

  const before = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(before.total, 6, 'the old layout is still readable')

  const result = writeArchive({ session: SESSION, turns: talk(8), config })
  // A full write, not an append: the new version file has to hold the whole
  // conversation, because once the directory exists the legacy file stops being
  // read. `appended` is therefore 8 - everything - and `rewritten` is true.
  assert.equal(result.rewritten, true, 'the legacy archive is rebuilt rather than extended')
  assert.equal(result.legacyMoved, true, 'the old file is dropped once the new one exists')
  assert.equal(fs.existsSync(legacy), false, 'the old file is gone')

  const back = readArchive(config, { harness: 'pi', id: 'ses-1' })
  assert.equal(back.total, 8, 'the conversation continues rather than restarting')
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

test('what was written is counted from the files, so there is no second copy to fall behind', () => {
  // The progress sidecar is gone, and its absence is the fix: it was the file two
  // writers raced over, and the loser's rename threw `EPERM` on Windows. How far the
  // archive got is now derived from the archive itself, which cannot disagree with
  // it by construction.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: talk(4), config })

  assert.equal(fs.existsSync(archiveStatePath(config, SESSION)), false, 'no sidecar is written')

  // Simulate the old failure - a sidecar left behind claiming less than the archive
  // holds. It must be ignored rather than believed.
  fs.writeFileSync(archiveStatePath(config, SESSION), JSON.stringify({ turns: 1 }), 'utf8')
  const result = writeArchive({ session: SESSION, turns: talk(4), config })
  assert.equal(result.appended, 0, 'the files are the truth, and they already hold four')
  assert.equal(readArchive(config, { harness: 'pi', id: 'ses-1' }).total, 4)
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

  // Every version file: the leak would be in the appended one, which is a separate
  // file now, so reading only the first would miss exactly the case under test.
  const raw = archiveFiles(config, SESSION).map((f) => fs.readFileSync(f, 'utf8')).join('')
  assert.ok(!raw.includes('sk-ant-api03-DDDD'), 'the appended line must be redacted as well')
  fs.rmSync(dir, { recursive: true, force: true })
})
