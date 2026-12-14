// A project page is built when an agent asks for it, and not before.
//
// The two alternatives were measured and rejected:
//
//   compress everything   485 sessions at 76-278s each, about eight hours and the
//                         matching bill, for 374 sessions of fifty turns or fewer
//   compress nothing      `sessionbus digest` has to be remembered, and it was not -
//                         18 of 580 sessions, four pages
//
// So the cost is paid at the moment a page is worth having: when someone reads it.
// `budget: 0` is the escape hatch for callers that must not spend anything.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { sessionsForSlug, ensureProjectPage, pageFromCache } from '../src/on-demand.js'
import { readCompressed, writeCompressed } from '../src/compress.js'
import { projectSlug } from '../src/wiki.js'

// Slugs carry a hash of the path, so a test cannot invent one.
const PROJ = projectSlug('C:/proj')
const OTHER = projectSlug('C:/other')

/** A store whose sessions and turns are fixed, with no harness reading involved. */
function fakeStore(sessions, turnsByKey = {}) {
  return {
    list: () => sessions,
    turnsFor: (key) => turnsByKey[key] ?? [],
  }
}

function turn(text) {
  return { role: 'user', parts: [{ kind: 'user', text }] }
}

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-od-'))
  return {
    dir,
    config: {
      dataDir: dir,
      archive: { dir: path.join(dir, 'archive'), enabled: true },
      wiki: { dir: path.join(dir, 'wiki') },
      compress: { dir: path.join(dir, 'compressed') },
      summarizer: { providers: [] },
      publish: { dir: path.join(dir, 'published') },
    },
  }
}

test('sessions are picked largest first, and empty ones are dropped', () => {
  // The page is described by its biggest session - the rule renderProjectPage already
  // follows - so a budget of one should spend itself where there is most to say.
  const store = fakeStore([
    { key: 'pi:a', cwd: 'C:/proj', turnCount: 10 },
    { key: 'pi:b', cwd: 'C:/proj', turnCount: 400 },
    { key: 'pi:c', cwd: 'C:/proj', turnCount: 0 },
    { key: 'pi:d', cwd: 'C:/other', turnCount: 999 },
  ])
  const picked = sessionsForSlug(store, PROJ, { limit: 5 }).map((s) => s.key)
  assert.ok(picked.includes('pi:b'), 'the largest session in this project is picked')
  assert.ok(!picked.includes('pi:c'), 'an empty session is not worth a page')
  assert.ok(!picked.includes('pi:d'), 'another project is not this project')
  assert.equal(picked[0], 'pi:b', 'the order is largest first')
})

test('a budget of zero spends nothing and reports what is missing', async () => {
  // The index and the panel call this path. Neither may start a bill.
  const { dir, config } = tempConfig()
  const store = fakeStore([{ key: 'pi:a', cwd: 'C:/proj', turnCount: 40, updatedAt: 1_700_000_000_000 }], {
    'pi:a': [turn('一个决定：用 SQLite')],
  })
  let called = 0
  const summarizer = {
    available: true,
    summarize: async () => {
      called += 1
      return { ok: true, text: 'x' }
    },
  }
  // `compressSession` is only reachable through a summarizer call, so the counter is
  // the direct evidence that nothing was spent.
  const result = await ensureProjectPage(store, config, summarizer, PROJ, { budget: 0 })
  assert.equal(called, 0, 'no model call with a zero budget')
  assert.ok(result.ok === false || result.compressedNow.length === 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a project with no sessions is reported rather than built', async () => {
  const { dir, config } = tempConfig()
  const store = fakeStore([{ key: 'pi:a', cwd: 'C:/elsewhere', turnCount: 40 }])
  const result = await ensureProjectPage(store, config, { available: true }, PROJ, { budget: 1 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no sessions/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a compression written by a previous call is reused, not recomputed', async () => {
  // This is what makes the second question about a project free.
  const { dir, config } = tempConfig()
  const session = { key: 'pi:a', harness: 'pi', id: 'a', cwd: 'C:/proj', turnCount: 40, updatedAt: 1_700_000_000_000 }
  const store = fakeStore([session], { 'pi:a': [turn('一个决定：用 SQLite')] })

  writeCompressed(config, session, { parts: [{ index: 0, text: '## 决策\n- 用 SQLite\n' }] }, null, session.updatedAt)

  assert.ok(readCompressed(config, session, null, session.updatedAt), 'the cache is readable with its anchor')
  const result = await ensureProjectPage(store, config, { available: true }, PROJ, { budget: 1 })
  assert.equal(result.compressedNow.length, 0, 'nothing was compressed')
  assert.ok(result.already.includes('pi:a'), 'the existing compression was used')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an existing compression is rendered for free, and not only from the top session', async () => {
  // Measured on `rakkomemo`: sixteen sessions, the largest four uncompressed, the fifth
  // with a cache. A check that only looked at the head said "no compression on disk" and
  // asked the caller for a budget - while a page was one write away.
  const { dir, config } = tempConfig()
  const big = { key: 'pi:big', harness: 'pi', id: 'big', cwd: 'C:/proj', turnCount: 7393, updatedAt: 1_700_000_004_000 }
  const small = { key: 'pi:small', harness: 'pi', id: 'small', cwd: 'C:/proj', turnCount: 40, updatedAt: 1_700_000_000_000 }
  const store = fakeStore([big, small], {
    'pi:big': [turn('big but uncompressed')],
    'pi:small': [turn('small and compressed')],
  })

  writeCompressed(config, small, { parts: [{ index: 0, text: '## 已定决策\n- 用 SQLite\n' }] }, null, small.updatedAt)

  let called = 0
  const summarizer = { available: true, summarize: async () => ((called += 1), { ok: true, text: 'x' }) }

  const free = await pageFromCache(store, config, PROJ)
  assert.equal(free.ok, true, 'a page was written from the compression that exists')
  assert.equal(called, 0, 'no model call')
  assert.ok(fs.existsSync(path.join(config.wiki.dir, 'projects', `${PROJ}.md`)), 'the page is on disk')

  // And the paid path then also spends nothing: the page already exists and the
  // compression behind it is reused.
  const paid = await ensureProjectPage(store, config, summarizer, PROJ, { budget: 1 })
  assert.equal(paid.compressedNow.length, 0, 'nothing was compressed')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('no compression at all is reported as such, not as a page', async () => {
  const { dir, config } = tempConfig()
  const store = fakeStore([{ key: 'pi:a', harness: 'pi', id: 'a', cwd: 'C:/proj', turnCount: 40, updatedAt: 1 }], {
    'pi:a': [turn('never compressed')],
  })
  const free = await pageFromCache(store, config, PROJ)
  assert.equal(free.ok, false)
  assert.match(free.reason, /no compression/)
  fs.rmSync(dir, { recursive: true, force: true })
})
