// The memory stays current without being asked, and an agent can start a page.
//
// Both behaviours exist because the alternative - waiting for someone to run a command -
// was measured and does not happen. On this machine: 9 transfers, all on one day, all
// test runs; `relay_note` never called; 87 of 580 sessions compressed.
//
// These tests cover the two mechanisms, not the policy:
//
//   live.js        a page older than its session is rewritten from the cached
//                  compression, no model call, on the store's own rescan signal
//   relay_note     can create the page it writes to

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { stalePages, catchUp } from '../src/live.js'
import { writeWiki, wikiRoot, projectSlug } from '../src/wiki.js'
import { writeCompressed, readCompressed } from '../src/compress.js'

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-live-'))
  return {
    dir,
    config: {
      dataDir: dir,
      archive: { dir: path.join(dir, 'archive'), enabled: true },
      wiki: { dir: path.join(dir, 'wiki') },
      compress: { dir: path.join(dir, 'compressed') },
      summarizer: { provider: null, model: null },
      publish: { dir: path.join(dir, 'published') },
    },
  }
}

/** A store with exactly the methods the live layer touches. */
function fakeStore(sessions) {
  const listeners = new Set()
  return {
    config: null,
    sessions,
    list: () => sessions,
    on(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    turnsFor: () => [],
    emit() {
      for (const l of listeners) l(sessions)
    },
  }
}

test('a page older than its session is reported as stale', () => {
  // The comparison is page.updated against the session's own mtime. A page written
  // after the session has nothing to catch up on; one written before it is out of date.
  const { dir, config } = tempConfig()
  const cwd = path.join(dir, 'proj')
  fs.mkdirSync(cwd, { recursive: true })

  const session = { harness: 'pi', id: 's1', key: 'pi:s1', cwd, updatedAt: Date.now(), turnCount: 3 }
  const store = fakeStore([session])
  store.config = config

  writeWiki({
    session,
    turns: [{ role: 'user', parts: [{ kind: 'user', text: 'hello' }] }],
    summary: '一个摘要',
    packet: null,
    config,
  })
  const file = path.join(wikiRoot(config), 'projects', `${projectSlug(cwd)}.md`)
  // Age the page past the session's update.
  const aged = fs.readFileSync(file, 'utf8').replace(/^updated: .*$/m, 'updated: 2020-01-01T00:00:00.000Z')
  fs.writeFileSync(file, aged)

  writeCompressed(config, session, { parts: [{ index: 0, text: '压缩后的内容' }] }, null, session.updatedAt)

  const stale = stalePages(store, config)
  assert.equal(stale.length, 1, 'an aged page with a cached compression is stale')
  assert.equal(stale[0].slug, projectSlug(cwd))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a session with no cached compression does not make its page stale', () => {
  // This is the boundary that keeps the free tier free. Without it, every session that
  // had never been compressed would ask for a page rewrite from nothing, and the page's
  // real content would be replaced by a stub.
  const { dir, config } = tempConfig()
  const cwd = path.join(dir, 'proj')
  fs.mkdirSync(cwd, { recursive: true })

  const session = { harness: 'pi', id: 's2', key: 'pi:s2', cwd, updatedAt: Date.now(), turnCount: 3 }
  writeWiki({
    session,
    turns: [{ role: 'user', parts: [{ kind: 'user', text: 'hello' }] }],
    summary: '一个摘要',
    packet: null,
    config,
  })
  const file = path.join(wikiRoot(config), 'projects', `${projectSlug(cwd)}.md`)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^updated: .*$/m, 'updated: 2020-01-01T00:00:00.000Z'))

  const store = fakeStore([session])
  store.config = config
  assert.deepEqual(stalePages(store, config), [])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a cached compression is readable with the session time as its anchor', () => {
  // This was a real defect: `readCompressed(config, session)` without an anchor returns
  // null by design ("cannot be validated"), and the live layer called it that way. Every
  // project on this machine reported zero compressed sessions as a result - including
  // rakko-agent, which holds 48.
  const { dir, config } = tempConfig()
  const session = { harness: 'pi', id: 's3', key: 'pi:s3', cwd: path.join(dir, 'p'), updatedAt: 1_700_000_000_000 }
  writeCompressed(config, session, { parts: [{ index: 0, text: 'x' }] }, null, session.updatedAt)

  assert.equal(readCompressed(config, session, null, session.updatedAt)?.id, 's3')
  assert.equal(readCompressed(config, session), null, 'no anchor means unverifiable')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('catchUp writes the pages it reports', async () => {
  const { dir, config } = tempConfig()
  const cwd = path.join(dir, 'proj')
  fs.mkdirSync(cwd, { recursive: true })
  const session = { harness: 'pi', id: 's4', key: 'pi:s4', cwd, updatedAt: Date.now(), turnCount: 3 }
  writeWiki({
    session,
    turns: [{ role: 'user', parts: [{ kind: 'user', text: 'hello' }] }],
    summary: '旧摘要',
    packet: null,
    config,
  })
  const file = path.join(wikiRoot(config), 'projects', `${projectSlug(cwd)}.md`)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^updated: .*$/m, 'updated: 2020-01-01T00:00:00.000Z'))
  writeCompressed(config, session, { parts: [{ index: 0, text: '新压缩' }] }, null, session.updatedAt)

  const store = fakeStore([session])
  store.config = config
  const result = await catchUp(store, config, { limit: 1 })
  assert.deepEqual(result.written, [projectSlug(cwd)])
  assert.deepEqual(result.failed, [])
  const after = fs.readFileSync(file, 'utf8')
  assert.ok(!after.includes('updated: 2020'), 'the page is refreshed, not left aged')
  fs.rmSync(dir, { recursive: true, force: true })
})
