// The store is where a title is cleaned, once, so that every reader of a session
// gets the same answer.
//
// `/api/sessions`, `/api/transfer-candidates` and the CLI all read sessions from
// here. A cleaner wired into only one of them is how a list and its detail view
// end up showing two different names for one session - which is the bug this
// work exists to fix, so the wiring is worth a test of its own.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { Store } from '../src/store.js'

/**
 * A jsonl manifest whose only title source is the first user message, which is
 * how pi and claude actually behave.
 */
function fixture(titleFor) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-store-'))
  const manifestDir = path.join(dir, 'manifests')
  fs.mkdirSync(manifestDir, { recursive: true })
  const transcripts = path.join(dir, 'transcripts')
  fs.mkdirSync(transcripts, { recursive: true })

  const ids = Object.keys(titleFor)
  for (const [i, id] of ids.entries()) {
    const rows = [
      {
        type: 'user',
        sessionId: id,
        cwd: titleFor[id].cwd ?? path.join(dir, 'proj'),
        timestamp: `2026-12-0${(i % 9) + 1}T10:00:00.000Z`,
        message: { role: 'user', content: titleFor[id].title },
      },
    ]
    fs.writeFileSync(path.join(transcripts, `${id}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  }

  fs.writeFileSync(
    path.join(manifestDir, 'fixture.json'),
    JSON.stringify({
      id: 'fixture',
      name: 'fixture',
      storage: { type: 'jsonl', path: path.join(transcripts, '*.jsonl').replace(/\\/g, '/') },
      sessions: {
        scan: { include: ['user'], idPath: 'sessionId', titlePath: 'message.content', cwdPath: 'cwd', updatedAtPath: 'timestamp' },
      },
      messages: { rolePath: 'message.role', contentPath: 'message.content', atPath: 'timestamp' },
    }),
    'utf8',
  )

  return { dir, manifestDir }
}

test('the store cleans a machine preamble once, for every reader', () => {
  const { dir, manifestDir } = fixture({
    a: { title: '[UI language] System note appended each turn. This is not a user message.' },
    b: { title: '看看这个项目' },
  })
  const store = new Store({ manifestDir, sessionLimit: 100 }).init()
  const [first, second] = store.list().sort((x, y) => x.id.localeCompare(y.id))

  assert.equal(first.title, path.basename(first.cwd), 'a machine title falls back to the project directory')
  assert.equal(first.titleIsFallback, true)
  assert.ok(first.titleRaw.startsWith('[UI language]'), 'the raw title survives on the record')

  assert.equal(second.title, '看看这个项目')
  assert.equal(second.titleIsFallback, false)
  assert.equal(second.titleRaw, '看看这个项目')

  // The same session read through `detail` must agree with the list.
  assert.equal(store.detail('fixture:a').title, first.title)

  fs.rmSync(dir, { recursive: true, force: true })
})

test('the store never leaves an empty title for a session it lists', () => {
  const { dir, manifestDir } = fixture({
    a: { title: '   ' },
    b: { title: '<cindy-extra-writable-directories> The user explicitly allowed…' },
  })
  const store = new Store({ manifestDir, sessionLimit: 100 }).init()
  for (const s of store.list()) {
    assert.ok(String(s.title || '').trim().length > 0, `${s.id} has no title`)
    assert.ok(!/^</.test(s.title), `${s.id} still shows a preamble: ${s.title}`)
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

// The scan caches session objects per file, so a store that cleans a title in
// place edits the cache. That failure is quiet and self-erasing: the second poll
// cleans an already-cleaned title, `titleRaw` becomes the fallback label, and the
// fallback flag clears - so a session with no title of its own starts looking like
// one the user named. It stayed invisible because the label itself reads fine.
test('re-scanning does not clean a title twice', () => {
  const { dir, manifestDir } = fixture({
    a: { title: '[UI language] System note appended each turn. This is not a user message.' },
  })
  const store = new Store({ manifestDir, sessionLimit: 100 }).init()
  const first = store.list()[0]
  assert.equal(first.titleIsFallback, true)
  assert.ok(first.titleRaw.startsWith('[UI language]'), 'the raw title is the harness text')

  // Re-scan the way the poll does, several times.
  store.refresh()
  store.refresh()
  const later = store.list()[0]
  assert.equal(later.title, first.title, 'the shown title must not drift')
  assert.equal(later.titleIsFallback, true, 'the fallback flag must survive a re-scan')
  assert.equal(later.titleRaw, first.titleRaw, 'the raw title must stay the harness text')

  fs.rmSync(dir, { recursive: true, force: true })
})
