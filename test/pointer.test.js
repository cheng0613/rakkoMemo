// Tests for the "read the wiki first" pointer.
//
// This is the last mile of a handoff: an agent cannot read the wiki unless
// something tells it the wiki exists. A pointer that names a file which is not
// there, or that omits the staleness warning, makes the next session worse
// than one with no pointer at all.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { wikiPointer } from '../src/pointer.js'
import { writeWiki } from '../src/wiki.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionbus-pointer-'))
  return { dir, config: { wiki: { dir }, packet: { dir: '.relay/handoffs' } } }
}

function seedWiki(config, dir, { cwd, title = 'T', id = 's1' } = {}) {
  return writeWiki({
    session: { id, harness: 'opencode', cwd: cwd || path.join(dir, 'proj'), title },
    turns: [{ role: 'user', at: Date.now(), parts: [{ kind: 'user', text: 'do the thing' }] }],
    summary: null,
    packet: null,
    config,
  })
}

test('the pointer names the index file that actually exists', () => {
  const { dir, config } = tempConfig()
  const wiki = seedWiki(config, dir)
  const pointer = wikiPointer(config)

  assert.equal(pointer.exists, true)
  assert.ok(pointer.text.includes(pointer.indexFile), 'must name the index')
  assert.ok(fs.existsSync(pointer.indexFile), 'the named file must exist')
  assert.equal(pointer.indexFile, wiki.indexFile)
})

test('the pointer warns that the wiki may be stale', () => {
  // A wiki outlives the session that wrote it. An agent that trusts it blindly
  // will act on a page describing code that no longer exists.
  const { dir, config } = tempConfig()
  seedWiki(config, dir)
  const { text } = wikiPointer(config)

  assert.match(text, /过期/)
  assert.match(text, /核对/)
})

test('an absent wiki is reported, not pointed at', () => {
  const { config } = tempConfig()
  const pointer = wikiPointer(config)

  assert.equal(pointer.exists, false)
  assert.equal(pointer.projects, 0)
  // It must not tell the agent to read a file that is not there.
  assert.ok(!pointer.text.includes('请先读取'), 'must not instruct a read of a missing file')
  assert.match(text(pointer), /还没有 wiki/)
})

function text(pointer) {
  return pointer.text
}

test('a named project page is included when it exists', () => {
  const { dir, config } = tempConfig()
  const wiki = seedWiki(config, dir)
  const slug = path.basename(wiki.projectFile, '.md')

  const pointer = wikiPointer(config, { project: slug })
  assert.ok(pointer.text.includes(wiki.projectFile), 'must name the project page')
})

test('a project page that does not exist is not named', () => {
  const { dir, config } = tempConfig()
  seedWiki(config, dir)
  const pointer = wikiPointer(config, { project: 'no-such-project' })

  assert.ok(!pointer.text.includes('no-such-project'), 'must not name a page that is absent')
  // The index pointer still works.
  assert.ok(pointer.text.includes(pointer.indexFile))
})

test('the project count reflects the wiki', () => {
  const { dir, config } = tempConfig()
  seedWiki(config, dir, { cwd: path.join(dir, 'one'), id: 'a' })
  seedWiki(config, dir, { cwd: path.join(dir, 'two'), id: 'b' })
  assert.equal(wikiPointer(config).projects, 2)
})

test('the pointer stays short enough to paste', () => {
  // The whole point is that this replaces pasting a 13KB packet. If it grows to
  // rival the packet, it has failed.
  const { dir, config } = tempConfig()
  seedWiki(config, dir)
  const { text } = wikiPointer(config)
  assert.ok(text.length < 800, `pointer is ${text.length} chars`)
})

test('the desktop tray offers the pointer and wires it to the clipboard', () => {
  // main.js cannot be imported without Electron, so assert on its source. This
  // guards the wiring, which is easy to break silently.
  const source = fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'main.js'), 'utf8')

  assert.match(source, /复制「先读 Wiki」指路句/, 'the tray item must exist')
  assert.match(source, /wikiPointer/, 'must use the shared pointer logic')
  assert.match(source, /clipboard\.writeText/, 'must actually copy')
  // An invisible copy is indistinguishable from a click that did nothing.
  assert.match(source, /Notification/, 'must confirm the copy')
})

test('the pointer import resolves from the desktop shell', () => {
  const source = fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'main.js'), 'utf8')
  const spec = source.match(/from '(\.\.[^']*pointer\.js)'/)
  assert.ok(spec, 'main.js must import pointer.js')
  const resolved = path.resolve(ROOT, 'apps', 'desktop', spec[1])
  assert.ok(fs.existsSync(resolved), `${spec[1]} -> ${resolved} does not exist`)
})
