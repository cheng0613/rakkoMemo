// spawnBin decides whether a shell is needed, and a caller must not be able to undo it.
//
// The pi injector passed `shell: false` after spawnBin's own choice. On Windows a .cmd
// launcher cannot start without a shell, so spawn reported ENOENT for a file that
// existed, and every pi handoff fell through to the file tier without anyone noticing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnBin } from '../src/inject.js'

function run(child) {
  return new Promise((resolve) => {
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.on('error', (err) => resolve({ error: err.code ?? err.message, out }))
    child.on('close', (code) => resolve({ code, out }))
  })
}

test('a .cmd launcher still runs when the caller passes shell: false', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawnbin-'))
  const bin = path.join(dir, 'hello.cmd')
  fs.writeFileSync(bin, '@echo off\r\necho hello-from-cmd\r\n')
  try {
    const result = await run(spawnBin(bin, [], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] }))
    assert.equal(result.error, undefined, `spawn failed: ${result.error}`)
    assert.equal(result.code, 0)
    assert.match(result.out, /hello-from-cmd/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the pi injector does not pass the nonexistent --agent-dir flag', () => {
  // pi reads its config directory from PI_CODING_AGENT_DIR; the flag made pi refuse to start.
  const source = fs.readFileSync(new URL('../src/inject.js', import.meta.url), 'utf8')
  assert.ok(!source.includes("'--agent-dir'"))
  assert.ok(source.includes('PI_CODING_AGENT_DIR: agentDir'))
})
