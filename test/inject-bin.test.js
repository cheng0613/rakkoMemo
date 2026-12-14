// An injector has to find its binary and be able to stop it.
//
// Two defects, both found by running the real opencode rather than by reading the code:
//
//   1. `resolveBin('opencode')` resolved the bare name against the working directory,
//      found nothing, and the tier-A injection was reported as a failed attempt. The
//      handoff then fell through to tier C - a file and a clipboard copy - with nothing
//      to say the automated path had never run.
//
//   2. Windows refuses to `spawn` a `.CMD` without a shell (`spawn EINVAL`), and the
//      shell adds a process in between: `child.kill()` then signals cmd.exe and leaves
//      the real program running. Measured: the handoff returned ok and opencode.exe was
//      still listening on the handoff port.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveBin, spawnBin } from '../src/inject.js'

test('a bare name is looked up on PATH, not in the working directory', () => {
  // The default is `bin: 'opencode'`, and `path.resolve('opencode')` is `<cwd>/opencode`.
  // A directory the user happens to run from must not decide whether injection works.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-bin-'))
  const previous = process.cwd()
  try {
    process.chdir(dir)
    // node is on PATH by definition, so this is a stable probe on every machine.
    const found = resolveBin('node')
    assert.ok(found, 'a command on PATH resolves')
    assert.notEqual(path.dirname(found), dir, 'it did not come from the working directory')
  } finally {
    process.chdir(previous)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a name that is on no PATH entry resolves to null', () => {
  assert.equal(resolveBin('rakko-memo-no-such-binary'), null)
  assert.equal(resolveBin(''), null)
  assert.equal(resolveBin(null), null)
})

test('a path with a separator is relative to the working directory', () => {
  // "scripts/run.sh" is a path, not a command name, and PATH must not be searched for it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-bin2-'))
  try {
    const file = path.join(dir, 'helper')
    fs.writeFileSync(file, '#!/bin/sh\necho ok\n')
    assert.equal(resolveBin(file), file, 'an absolute path that exists is itself')
    assert.equal(resolveBin(path.join(dir, 'missing')), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('spawnBin runs a bare name found on PATH', async () => {
  // The end-to-end claim of the fix: resolve it, then actually start it.
  const bin = resolveBin('node')
  assert.ok(bin, 'node must be resolvable for this test')
  const child = spawnBin(bin, ['-e', 'process.stdout.write("ran")'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  assert.equal(code, 0)
  assert.equal(out, 'ran')
})
