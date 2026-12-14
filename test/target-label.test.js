// Every place that offers a target has to say the same thing about it.
//
// The handoff bar labelled targets "（自动）" / "（需手动粘贴）", but the tray - which
// is the path a picked selection actually takes - listed bare ids. The tray is
// where "无痛迁移" either happens or does not, and its dropdown could not answer
// the only question that decides that: will this send itself or will I be
// pasting. Two lists, two answers to the same question.
//
// The order matters for the same reason. Targets that inject by themselves are
// the reason the button exists; mixing them in scan order made the cheapest path
// the hardest to find.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const app = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')

/** Pull a function's source out of app.js so the DOM is not needed. */
function extract(name) {
  const start = app.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `${name} should exist`)
  // Brace-match from the opening brace of the body.
  const open = app.indexOf('{', start)
  let depth = 0
  for (let i = open; i < app.length; i += 1) {
    if (app[i] === '{') depth += 1
    else if (app[i] === '}') {
      depth -= 1
      if (depth === 0) return app.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced braces in ${name}`)
}

const label = new Function(
  'state',
  `${extract('targetLabel')}; return targetLabel`,
)({ caps: {} })
const rank = new Function(
  'state',
  `${extract('rankTarget')}; return rankTarget`,
)({ caps: {} })

test('an automatic target says it is automatic', () => {
  const state = { caps: { pi: { auto: true, tier: 'A:rpc', reason: null } } }
  const f = new Function('state', `${extract('targetLabel')}; return targetLabel`)(state)
  assert.equal(f('pi'), 'pi（自动）')
})

test('a target that needs a paste says so, and does not say automatic', () => {
  const state = { caps: { cindy: { auto: false, tier: 'C:file', reason: '没有入口' } } }
  const f = new Function('state', `${extract('targetLabel')}; return targetLabel`)(state)
  assert.equal(f('cindy'), 'cindy（需手动粘贴）')
})

test('an unknown capability reads as unknown, never as automatic', () => {
  // codebuddy has no entry in targetCapabilities. Claiming it injects by itself
  // would promise the one thing a user would then expect to just work.
  const state = { caps: {} }
  const f = new Function('state', `${extract('targetLabel')}; return targetLabel`)(state)
  assert.match(f('codebuddy'), /未知/)
  assert.ok(!f('codebuddy').includes('自动）'))
})

test('the tray and the batch bar both use the shared label, not a bare id', () => {
  // The bug was a second, quieter list. Assert the call sites, since that is
  // where the drift happened.
  const tray = app.slice(app.indexOf("const targetSel = $('tray-target')"), app.indexOf('function pickFromSelection'))
  assert.match(tray, /targetLabel\(id\)/, 'tray options should be labelled')
  assert.ok(!/option\.textContent = id\b/.test(tray), 'tray must not fall back to a bare id')
  const batch = app.slice(app.indexOf("const target = $('batch-target')"), app.indexOf('async function runBatch'))
  assert.match(batch, /targetLabel\(h\)/)
})

test('automatic targets sort before manual ones, and unknown ones last', () => {
  const state = {
    caps: {
      opencode: { auto: true },
      pi: { auto: true },
      cindy: { auto: false },
    },
  }
  const f = new Function('state', `${extract('rankTarget')}; return rankTarget`)(state)
  assert.ok(f('pi') < f('cindy'), 'automatic sorts first')
  assert.ok(f('cindy') < f('codebuddy'), 'unknown sorts last')
})

test('the real target list is ordered by rank, not by scan order', () => {
  // Scan order put cindy first because it is the first harness probed. Assigning
  // `state.targets` straight from the scan is what put the paste-only target at
  // the top of the tray.
  assert.match(app, /\.sort\(\(a, b\) => rankTarget\(a\) - rankTarget\(b\)/)
})

// Keep the extracted helpers honest: they must exist and be used, or the tests
// above would be checking a copy of something the app no longer calls.
test('targetLabel and rankTarget are defined once and both used', () => {
  assert.equal((app.match(/function targetLabel\(/g) || []).length, 1)
  assert.equal((app.match(/function rankTarget\(/g) || []).length, 1)
  assert.equal(label('x'), 'x（未知，按粘贴处理）')
  assert.equal(rank('x'), 2)
})
