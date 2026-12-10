// Migrating from ~/.sessionbus to ~/.rakko-memo.
//
// The directory holds the archive - the only complete copies of past sessions -
// so the rules here are about not losing it, not about speed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'migrate-to-rakko-memo.js')

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mig-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  return { root, home, old: path.join(home, '.sessionbus'), modern: path.join(home, '.rakko-memo') }
}

/** Run the script with HOME/USERPROFILE pointed at the sandbox. */
function runMigrate(box, args = []) {
  const env = { ...process.env, HOME: box.home, USERPROFILE: box.home }
  try {
    return { code: 0, out: execFileSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' }) }
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
  }
}

function seed(box) {
  fs.mkdirSync(path.join(box.old, 'archive', 'blobs'), { recursive: true })
  fs.writeFileSync(path.join(box.old, 'archive', 'a.jsonl'), '{"turn":1}\n')
  fs.writeFileSync(path.join(box.old, 'archive', 'blobs', 'x.png'), 'PNGDATA')
  fs.writeFileSync(path.join(box.old, 'transfers.json'), '{"entries":[]}')
}

test('dry run migrates nothing', () => {
  const box = sandbox()
  seed(box)
  const r = runMigrate(box, ['--dry-run'])
  assert.equal(r.code, 0)
  assert.ok(fs.existsSync(box.old), 'the source must still be there')
  assert.ok(!fs.existsSync(box.modern), 'nothing may be created')
  fs.rmSync(box.root, { recursive: true, force: true })
})

test('a real run moves the data and removes the source', () => {
  const box = sandbox()
  seed(box)
  const r = runMigrate(box)
  assert.equal(r.code, 0, r.out)
  assert.equal(fs.readFileSync(path.join(box.modern, 'archive', 'a.jsonl'), 'utf8'), '{"turn":1}\n')
  assert.equal(fs.readFileSync(path.join(box.modern, 'archive', 'blobs', 'x.png'), 'utf8'), 'PNGDATA')
  assert.ok(!fs.existsSync(box.old), 'the old directory is removed only after verification')
  fs.rmSync(box.root, { recursive: true, force: true })
})

test('a non-empty target is refused rather than merged', () => {
  // Merging two archives interleaves two histories with no way afterwards to
  // tell which was which.
  const box = sandbox()
  seed(box)
  fs.mkdirSync(box.modern, { recursive: true })
  fs.writeFileSync(path.join(box.modern, 'other.txt'), 'x')
  const r = runMigrate(box)
  assert.notEqual(r.code, 0)
  assert.match(r.out, /拒绝合并/)
  assert.ok(fs.existsSync(box.old), 'nothing may be moved when the target is occupied')
  fs.rmSync(box.root, { recursive: true, force: true })
})

test('an empty target directory is accepted', () => {
  const box = sandbox()
  seed(box)
  fs.mkdirSync(box.modern, { recursive: true })
  const r = runMigrate(box)
  assert.equal(r.code, 0, r.out)
  assert.ok(fs.existsSync(path.join(box.modern, 'archive', 'a.jsonl')))
  fs.rmSync(box.root, { recursive: true, force: true })
})

test('nothing to migrate is not an error', () => {
  const box = sandbox()
  const r = runMigrate(box)
  assert.equal(r.code, 0)
  fs.rmSync(box.root, { recursive: true, force: true })
})

test('the MCP server entry is renamed, keeping its command', () => {
  const box = sandbox()
  seed(box)
  const cfgDir = path.join(box.home, '.config', 'opencode')
  fs.mkdirSync(cfgDir, { recursive: true })
  const cfg = path.join(cfgDir, 'opencode.json')
  fs.writeFileSync(
    cfg,
    JSON.stringify({ mcpServers: { sessionbus: { command: 'node', args: ['/x/server.mjs'] } } }, null, 2),
  )

  const r = runMigrate(box)
  assert.equal(r.code, 0, r.out)
  const parsed = JSON.parse(fs.readFileSync(cfg, 'utf8'))
  assert.ok(parsed.mcpServers['rakko-memo'], 'the entry must be under the new name')
  assert.equal(parsed.mcpServers.sessionbus, undefined, 'the old key must be gone')
  assert.equal(parsed.mcpServers['rakko-memo'].command, 'node', 'the command must be untouched')
  fs.rmSync(box.root, { recursive: true, force: true })
})

test('an unparseable MCP config is left alone and reported', () => {
  // Rewriting a config from a guess is how someone loses their whole agent setup.
  const box = sandbox()
  seed(box)
  const cfgDir = path.join(box.home, '.config', 'opencode')
  fs.mkdirSync(cfgDir, { recursive: true })
  const cfg = path.join(cfgDir, 'opencode.json')
  fs.writeFileSync(cfg, '{ not json', 'utf8')

  const r = runMigrate(box)
  assert.equal(r.code, 0, r.out)
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{ not json', 'the file must not be rewritten')
  assert.match(r.out, /跳过（无法解析）/)
  fs.rmSync(box.root, { recursive: true, force: true })
})

test('the OpenCode config shape is renamed too', () => {
  // OpenCode keeps its server table directly under `mcp`, not `mcpServers`. The
  // first version of this script only knew the Claude shape, so OpenCode stayed on
  // the old name and its relay tools disappeared with no error to explain why.
  const box = sandbox()
  seed(box)
  const cfgDir = path.join(box.home, '.config', 'opencode')
  fs.mkdirSync(cfgDir, { recursive: true })
  const cfg = path.join(cfgDir, 'opencode.json')
  fs.writeFileSync(
    cfg,
    JSON.stringify({ mcp: { sessionbus: { command: ['node', '/x/server.mjs'], enabled: true } } }, null, 2),
  )

  const r = runMigrate(box)
  assert.equal(r.code, 0, r.out)
  const parsed = JSON.parse(fs.readFileSync(cfg, 'utf8'))
  assert.ok(parsed.mcp['rakko-memo'], 'the entry must be under the new name')
  assert.equal(parsed.mcp.sessionbus, undefined)
  assert.equal(parsed.mcp['rakko-memo'].enabled, true, 'the rest of the entry must survive')
  fs.rmSync(box.root, { recursive: true, force: true })
})
