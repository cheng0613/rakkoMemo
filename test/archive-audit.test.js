// Regression tests for two defects found by auditing the implementation against
// docs/ARCHIVE-QUERY-PLAN.md.
//
// 1. The archive claimed "no truncation" but was fed `store.turnsFor(key)`,
//    which defaults to maxTurns = 400. A 432-message session was silently
//    archived as 400 turns, and another was not archived at all.
// 2. relay_search's `project` filter matched turn *text* because the archive
//    stored no cwd. It returned confidently wrong results instead of an error.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeArchive, readArchive, transcriptPath, archiveFiles } from '../src/archive.js'
import { searchArchive, readArchivedTurns } from '../src/search.js'

const SESSION = { harness: 'pi', id: 'long' }

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-audit-'))
  return { dir, config: { archive: { dir } } }
}

function manyTurns(n) {
  return Array.from({ length: n }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    at: 1000 + i,
    parts: [{ kind: i % 2 ? 'assistant' : 'user', text: `turn ${i}` }],
  }))
}

/* ------------------------------------------------- 1. archive completeness */

test('an archive longer than the store default limit keeps every turn', () => {
  // 400 is store.turnsFor's default. Anything at or below it would have passed
  // even with the bug, so this must exceed it.
  const { dir, config } = tmpConfig()
  const turns = manyTurns(432)
  const result = writeArchive({ session: SESSION, turns, config })
  assert.equal(result.turns, 432)

  const back = readArchive(config, SESSION)
  assert.equal(back.total, 432, 'no turn may be dropped')
  assert.equal(back.turns[0].parts[0].text, 'turn 0', 'the opening must survive')
  assert.equal(back.turns[431].parts[0].text, 'turn 431', 'the ending must survive')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the store no longer serves a truncated cache to a full read', async () => {
  // turnsFor cached on session id and updatedAt only. A bounded read followed by
  // an unbounded one returned the bounded cache, which is how the archive lost
  // turns without anything noticing.
  const { Store } = await import('../src/store.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-store-'))
  const manifestDir = path.join(dir, 'manifests')
  fs.mkdirSync(manifestDir, { recursive: true })

  const file = path.join(dir, 's.jsonl')
  const rows = manyTurns(500).map((t, i) =>
    JSON.stringify({
      type: 'user',
      sessionId: 'x',
      timestamp: `2026-12-06T10:00:${String(i % 60).padStart(2, '0')}.000Z`,
      message: { role: 'user', content: t.parts[0].text },
    }),
  )
  fs.writeFileSync(file, rows.join('\n') + '\n', 'utf8')

  fs.writeFileSync(
    path.join(manifestDir, 'fixture.json'),
    JSON.stringify({
      id: 'fixture',
      name: 'fixture',
      storage: { type: 'jsonl', path: file },
      sessions: { scan: { include: ['user'], idPath: 'sessionId', titlePath: 'message.content' } },
      messages: { rolePath: 'message.role', contentPath: 'message.content', atPath: 'timestamp' },
    }),
    'utf8',
  )

  // Bounded first, then unbounded - the order the handoff command uses.
  const store = new Store({ config: { archive: { dir } }, manifestDir })
  store.init()
  const bounded = store.turnsFor('fixture:x')
  const full = store.turnsFor('fixture:x', { maxTurns: Infinity })
  // The bounded read keeps 400 real turns plus one explicit gap marker, so it is
  // a little over the limit by design - what matters is that it is not 500.
  assert.ok(bounded.length < 500, 'the bounded read stays bounded')
  assert.ok(
    bounded.some((t) => t.parts?.some((p) => /省略/.test(p.text ?? ''))),
    'the bounded read says out loud that it dropped turns',
  )
  assert.equal(full.length, 500, 'the full read must not be served the bounded cache')
  assert.ok(
    !full.some((t) => t.parts?.some((p) => /省略/.test(p.text ?? ''))),
    'the archive must contain no truncation marker',
  )

  // And the reverse order.
  const store2 = new Store({ config: { archive: { dir } }, manifestDir })
  store2.init()
  store2.turnsFor('fixture:x', { maxTurns: Infinity })
  assert.equal(store2.turnsFor('fixture:x', { maxTurns: Infinity }).length, 500)

  fs.rmSync(dir, { recursive: true, force: true })
})

test('the header is not counted as a turn', () => {
  // It would shift every turn index by one and break the positions search reports.
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: manyTurns(3), config })
  const back = readArchive(config, SESSION)
  assert.equal(back.total, 3)
  assert.ok(back.header, 'the header must be exposed separately')
  assert.equal(back.turns.length, 3)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('turn indices survive the header', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: manyTurns(5), config })
  const back = readArchive(config, SESSION)
  assert.deepEqual(back.turns.map((t) => t.index), [0, 1, 2, 3, 4])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the header carries cwd so a project filter has something to match', () => {
  const { dir, config } = tmpConfig()
  writeArchive({
    session: { harness: 'pi', id: 'h', cwd: 'D:\\codespace\\sessionBus', title: 'relay work' },
    turns: manyTurns(2),
    config,
  })
  const back = readArchive(config, { harness: 'pi', id: 'h' })
  assert.equal(back.header.cwd, 'D:\\codespace\\sessionBus')
  assert.equal(back.header.title, 'relay work')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a cwd in the header is redacted like everything else', () => {
  const { dir, config } = tmpConfig()
  const result = writeArchive({
    session: { harness: 'pi', id: 'r', cwd: 'C:\\x', title: 'token sk-abcdefghijklmnopqrstuvwx' },
    turns: manyTurns(1),
    config,
  })
  const raw = fs.readFileSync(result.file, 'utf8')
  assert.ok(!raw.includes('sk-abcdefghijklmnopqrstuvwx'), 'header text must be redacted too')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a window read is unaffected by the header', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: manyTurns(10), config })
  const w = readArchivedTurns(config, { harness: 'pi', session: 'long', around: 5, before: 1, after: 1 })
  assert.equal(w.total, 10)
  assert.equal(w.start, 4)
  assert.equal(w.end, 7)
  assert.equal(w.turns.length, 3)
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------------ 2. project filter */

test('project filters on the session cwd, not on turn text', () => {
  const { dir, config } = tmpConfig()
  // A session in project A that happens to mention project B's path.
  writeArchive({
    session: { harness: 'pi', id: 'in-a', cwd: 'D:\\codespace\\alpha', title: 'alpha work' },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: '看看 D:\\codespace\\beta 的做法' }] }],
    config,
  })
  writeArchive({
    session: { harness: 'pi', id: 'in-b', cwd: 'D:\\codespace\\beta', title: 'beta work' },
    turns: [{ role: 'user', at: 2, parts: [{ kind: 'user', text: 'beta 的实现' }] }],
    config,
  })

  const r = searchArchive(config, { query: 'beta', project: 'beta' })
  assert.equal(r.matches.length, 1, 'only the session actually in beta')
  assert.equal(r.matches[0].session, 'in-b')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('project matches the directory name as well as the full path', () => {
  const { dir, config } = tmpConfig()
  writeArchive({
    session: { harness: 'pi', id: 's', cwd: 'D:\\codespace\\sessionBus' },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hello' }] }],
    config,
  })
  assert.equal(searchArchive(config, { query: 'hello', project: 'sessionBus' }).matches.length, 1)
  assert.equal(searchArchive(config, { query: 'hello', project: 'codespace' }).matches.length, 1)
  assert.equal(searchArchive(config, { query: 'hello', project: 'nonexistent' }).matches.length, 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a headerless archive is excluded from a project filter, not guessed at', () => {
  // Archives written before headers existed carry no cwd. Matching them by turn
  // text is what produced wrong results before; excluding them is honest.
  const { dir, config } = tmpConfig()
  writeArchive({
    session: { harness: 'pi', id: 'old', cwd: 'D:\\codespace\\beta' },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'beta' }] }],
    config,
  })
  // Strip the header to simulate a pre-header archive. The archive is a directory of
  // version files now, so the header is removed from the file that carries it.
  const [file] = archiveFiles(config, { harness: 'pi', id: 'old' })
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
  fs.writeFileSync(file, lines.slice(1).join('\n') + '\n', 'utf8')

  assert.equal(searchArchive(config, { query: 'beta', project: 'beta' }).matches.length, 0)
  // Without a project filter it is still searchable.
  assert.equal(searchArchive(config, { query: 'beta' }).matches.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an empty project filter does not exclude anything', () => {
  const { dir, config } = tmpConfig()
  writeArchive({
    session: { harness: 'pi', id: 's', cwd: 'D:\\x' },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hello' }] }],
    config,
  })
  assert.equal(searchArchive(config, { query: 'hello', project: '' }).matches.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a session with no cwd is not matched by a project filter', () => {
  const { dir, config } = tmpConfig()
  writeArchive({
    session: { harness: 'pi', id: 's', cwd: null },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hello' }] }],
    config,
  })
  assert.equal(searchArchive(config, { query: 'hello', project: 'anything' }).matches.length, 0)
  assert.equal(searchArchive(config, { query: 'hello' }).matches.length, 1, 'still searchable without a filter')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('search still scans header lines without counting them', () => {
  const { dir, config } = tmpConfig()
  writeArchive({ session: SESSION, turns: manyTurns(4), config })
  const r = searchArchive(config, { query: 'turn' })
  assert.equal(r.scanned, 4, 'the header must not be scanned as a turn')
  assert.equal(r.matches.length, 4)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a header is never returned as a search match', () => {
  const { dir, config } = tmpConfig()
  writeArchive({
    session: { harness: 'pi', id: 's', cwd: 'D:\\codespace\\sessionBus', title: 'Electron 决策' },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hello' }] }],
    config,
  })
  const r = searchArchive(config, { query: 'Electron' })
  assert.equal(r.matches.length, 0, 'matching only the header title is not a turn match')
  fs.rmSync(dir, { recursive: true, force: true })
})
