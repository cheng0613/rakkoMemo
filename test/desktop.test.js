// Tests for the desktop shell's pure logic. Electron itself is not imported
// here, so these run under plain `node --test`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveHotkey, DEFAULT_HOTKEY, FALLBACK_HOTKEY } from '../apps/desktop/hotkey.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

test('the hotkey is the one the user asked for', () => {
  assert.equal(DEFAULT_HOTKEY, 'Ctrl+Alt+J')
  assert.equal(resolveHotkey(undefined), 'Ctrl+Alt+J')
  assert.equal(resolveHotkey(''), 'Ctrl+Alt+J')
  assert.equal(resolveHotkey('   '), 'Ctrl+Alt+J')
})

test('an override wins over the default', () => {
  assert.equal(resolveHotkey('Ctrl+Shift+H'), 'Ctrl+Shift+H')
  assert.equal(resolveHotkey(' Ctrl+Alt+K '), 'Ctrl+Alt+K')
})

test('a fallback exists for when the default is taken', () => {
  assert.notEqual(FALLBACK_HOTKEY, DEFAULT_HOTKEY)
})

test('main.js imports the shared sources from the right depth', () => {
  // main.js sits at apps/desktop/, so ../src would resolve to apps/src and
  // fail at startup. This caught a real bug.
  const source = fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'main.js'), 'utf8')
  const imports = [...source.matchAll(/from '(\.\.[^']+)'/g)].map((m) => m[1])
  assert.ok(imports.length > 0)
  for (const spec of imports) {
    if (!spec.includes('/src/')) continue
    const resolved = path.resolve(ROOT, 'apps', 'desktop', spec)
    assert.ok(fs.existsSync(resolved), `${spec} -> ${resolved} does not exist`)
  }
})

test('the preload bridge exposes only the intended surface', () => {
  const source = fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'preload.cjs'), 'utf8')
  const exposed = source.match(/const api = \{([\s\S]*?)\n\}/)
  assert.ok(exposed, 'the bridge object was not found')
  const keys = [...exposed[1].matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1])
  assert.deepEqual(keys.sort(), [
    'handoff',
    'hide',
    'isDesktop',
    'onHotkey',
    'onSelectSession',
    'openExternal',
  ])
  // No Node primitives may leak into the renderer.
  assert.doesNotMatch(source, /require\('fs'\)|require\('child_process'\)/)
})

test('the tray icon exists and is a PNG', () => {
  const file = path.join(ROOT, 'apps', 'desktop', 'icon.png')
  assert.ok(fs.existsSync(file))
  const head = fs.readFileSync(file).subarray(0, 8)
  assert.deepEqual([...head], [137, 80, 78, 71, 13, 10, 26, 10])
})

test('the bridge is exposed under both names, with one surface', () => {
  // The rename must not break a page or extension written against the old name,
  // and two separate objects would drift apart.
  const source = fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'preload.cjs'), 'utf8')
  assert.match(source, /exposeInMainWorld\('rakkoMemo', api\)/)
  assert.match(source, /exposeInMainWorld\('sessionbus', api\)/)
  const definitions = source.match(/const api = \{/g) ?? []
  assert.equal(definitions.length, 1, 'one object, not two')
})
