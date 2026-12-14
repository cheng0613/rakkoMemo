// Search has to reach the memory, not only the archive.
//
// Before this, relay_search read the archived original turns and nothing else. On this
// machine that was three sessions: three transcripts against 129 compressions and six
// project pages holding 356 decisions. An agent that remembered a decision could find
// it by reading the right page; an agent that remembered a phrase could not, because
// nothing could tell it which page held the phrase.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { searchMemory, renderSearch } from '../src/memory-search.js'

// Written as escapes so this file stays ASCII on a machine whose editor and shell are
// both liable to mangle Chinese.
const SECTION_DECIDED = '\u5df2\u5b9a\u51b3\u7b56' // 已定决策
const SECTION_OPEN = '\u672a\u5b8c\u6210' // 未完成
const REASON = '\u6570\u636e\u5e93\u7528 SQLite\uff0c\u56e0\u4e3a\u5355\u673a\u90e8\u7f72\u4e0d\u9700\u8981\u670d\u52a1\u7aef\u3002' // 数据库用 SQLite，因为单机部署…
const STILL_OPEN = '\u8fd8\u6ca1\u9a8c\u8bc1\u5e76\u53d1\u5199\u3002' // 还没验证并发写。
const LABEL_WIKI = '\u8de8\u4f1a\u8bdd\u7ed3\u8bba' // 跨会话结论

function fixture({ projects = {}, sessions = {}, compressions = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-mems-'))
  const wikiDir = path.join(dir, 'wiki')
  const config = {
    // dataDir() reads config.relay.dir (src/paths.js); a top-level `dataDir` is not a
    // field it looks at, and getting this wrong made the test read the real cache.
    relay: { dir },
    wiki: { dir: wikiDir },
    compress: { dir: path.join(dir, 'compressed') },
    archive: { dir: path.join(dir, 'archive') },
  }
  for (const [slug, body] of Object.entries(projects)) {
    const file = path.join(wikiDir, 'projects', slug + '.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '---\nproject: C:/' + slug + '\nslug: ' + slug + '\ntitle: "' + slug + '"\n---\n\n' + body + '\n', 'utf8')
  }
  for (const [name, body] of Object.entries(sessions)) {
    const file = path.join(wikiDir, 'sessions', name + '.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '---\nsource: cindy/cc\nsource_session: ' + name + '\n---\n\n' + body + '\n', 'utf8')
  }
  for (const [harness, files] of Object.entries(compressions)) {
    const sub = path.join(dir, 'compressed', harness)
    fs.mkdirSync(sub, { recursive: true })
    for (const [id, cached] of Object.entries(files)) {
      fs.writeFileSync(path.join(sub, id + '.json'), JSON.stringify({ harness, id, ...cached }), 'utf8')
    }
  }
  return { dir, config, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

function page() {
  return ['# demo', '', '## ' + SECTION_DECIDED, '- ' + REASON, '', '## ' + SECTION_OPEN, '1. ' + STILL_OPEN, ''].join('\n')
}

test('a decision on a project page is found and called a conclusion', () => {
  const { config, cleanup } = fixture({ projects: { demo: page() } })
  const result = searchMemory(config, { query: 'SQLite' })
  const hit = result.matches.find((m) => m.layer === 'wiki')
  assert.ok(hit, 'the page was searched')
  assert.ok(hit.snippet.includes('SQLite'))
  assert.equal(hit.section, SECTION_DECIDED, 'the section is named, so the caller knows what it is')

  const text = renderSearch(result)
  assert.ok(text.includes(LABEL_WIKI), 'a page hit is labelled as a merged conclusion')
  assert.ok(text.includes('relay_wiki'), 'the way to read the rest is given')
  cleanup()
})

test('each layer says what kind of thing it is', () => {
  // The distinction the caller must be able to make: a page is a conclusion, an
  // archive turn is the words typed. Unlabelled, a summary gets quoted as a quote.
  const { config, cleanup } = fixture({
    projects: { demo: page() },
    sessions: { s1: '## ' + SECTION_OPEN + '\n1. ' + STILL_OPEN },
    compressions: { pi: { abc: { overview: '## ' + SECTION_DECIDED + '\n- SQLite in overview' } } },
  })
  const result = searchMemory(config, { query: 'SQLite' })
  const layers = new Set(result.matches.map((m) => m.layer))
  assert.ok(layers.has('wiki'))
  assert.ok(layers.has('compressed'))
  const text = renderSearch(result)
  assert.ok(text.includes(LABEL_WIKI))
  assert.ok(text.includes('\u538b\u7f29'), 'compression hits are marked as not yet merged')
  cleanup()
})

test('layers narrows the search', () => {
  const { config, cleanup } = fixture({
    projects: { demo: page() },
    compressions: { pi: { abc: { overview: 'SQLite overview' } } },
  })
  const only = searchMemory(config, { query: 'SQLite', layers: ['wiki'] })
  assert.deepEqual([...new Set(only.matches.map((m) => m.layer))], ['wiki'])
  cleanup()
})

test('every term must appear, as in archive search', () => {
  // AND, not OR: an agent asking why Electron was chosen does not want every turn that
  // happens to contain "why".
  const { config, cleanup } = fixture({ projects: { demo: page() } })
  assert.equal(searchMemory(config, { query: 'SQLite Postgres' }).matches.length, 0)
  assert.equal(searchMemory(config, { query: 'SQLite' }).matches.length, 1)
  cleanup()
})

test('an empty query is refused rather than matching everything', () => {
  const { config, cleanup } = fixture({ projects: { demo: page() } })
  const result = searchMemory(config, { query: '   ' })
  assert.ok(result.error)
  assert.equal(result.matches.length, 0)
  assert.match(renderSearch(result), /failed/)
  cleanup()
})

test('a query that matches nothing says so instead of guessing', () => {
  const { config, cleanup } = fixture({ projects: { demo: page() } })
  const text = renderSearch(searchMemory(config, { query: 'kubernetes' }))
  assert.match(text, /no match/)
  cleanup()
})

test('compressions are read from the configured data dir, not the user one', () => {
  // Measured: a fixture with a top-level `dataDir` field searched the real
  // ~/.rakko-memo/compressed and returned two hits from this machine's history. The
  // field dataDir() reads is `relay.dir`, and a test that gets it wrong passes while
  // proving nothing.
  const { config, cleanup } = fixture({ compressions: { pi: { mine: { overview: 'SQLite only here' } } } })
  const result = searchMemory(config, { query: 'SQLite', layers: ['compressed'] })
  assert.equal(result.matches.length, 1)
  assert.equal(result.matches[0].session, 'mine')
  assert.ok(result.matches[0].file.startsWith(config.relay.dir), 'the path is inside the fixture')
  cleanup()
})
