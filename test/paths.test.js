// Where the data lives, and which names the tool answers to.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dataDir, preferredDataDir, envValue, APP_DIR_NAME, LEGACY_DIR_NAME } from '../src/paths.js'

function sandbox(files = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-paths-'))
  const orig = os.homedir
  os.homedir = () => home
  for (const f of files) fs.mkdirSync(path.join(home, f), { recursive: true })
  return {
    home,
    restore() {
      os.homedir = orig
      fs.rmSync(home, { recursive: true, force: true })
    },
  }
}

test('an explicit config wins over everything', () => {
  const box = sandbox([APP_DIR_NAME])
  assert.equal(dataDir({ relay: { dir: '/custom' } }), '/custom')
  box.restore()
})

test('an environment variable beats the default location', () => {
  const box = sandbox()
  assert.equal(dataDir({}, { RAKKO_MEMO_DIR: '/env' }), '/env')
  assert.equal(dataDir({}, { SESSIONBUS_DIR: '/old' }), '/old')
  box.restore()
})

test('a fresh install uses the new name', () => {
  const box = sandbox()
  assert.match(dataDir({}, {}), /\.rakko-memo$/)
  box.restore()
})

test('an un-migrated install keeps working from the old directory', () => {
  // A rename that strands existing data on the next run is a rename that loses
  // the archive.
  const box = sandbox([LEGACY_DIR_NAME])
  assert.match(dataDir({}, {}), /\.sessionbus$/)
  box.restore()
})

test('the new directory wins once it exists', () => {
  const box = sandbox([LEGACY_DIR_NAME, APP_DIR_NAME])
  assert.match(dataDir({}, {}), /\.rakko-memo$/)
  box.restore()
})

test('writes always go to the new name', () => {
  const box = sandbox([LEGACY_DIR_NAME])
  assert.match(preferredDataDir({}), /\.rakko-memo$/, 'a write must not resurrect the old directory')
  box.restore()
})

test('environment variables are read under both spellings', () => {
  assert.equal(envValue('PORT', { RAKKO_MEMO_PORT: '5000' }), '5000')
  assert.equal(envValue('PORT', { SESSIONBUS_PORT: '4000' }), '4000')
  assert.equal(envValue('NOPE', {}), null)
})

test('the new spelling wins when both are set', () => {
  assert.equal(envValue('PORT', { RAKKO_MEMO_PORT: '1', SESSIONBUS_PORT: '2' }), '1')
})
