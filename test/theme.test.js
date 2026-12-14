// The two themes have to be complete, not partial.
//
// The first attempt at light mode added `html[data-theme='light']` overrides for 21
// hand-picked selectors. That looked right in the one screenshot it was checked
// against and was wrong everywhere else: the stylesheet reads the base palette
// variables in 39 places across 171 rules, so the session rows, settings, the memory
// tree, the tray, the library and the map all kept their dark values while the page
// around them turned white. A theme that redefines a subset of rules is a theme that
// is broken in the places nobody looked.
//
// So the property checked here is structural rather than visual: every variable any
// rule reads must resolve to a value in BOTH themes, and the two must differ - except
// for the font stacks, which are not colours and should not move.
//
// The contrast check is the other half. A theme can be complete and still unreadable:
// the sketch's own weakest ink measured 2.56 against a white card, which is below the
// 3:1 that small text needs. That was found by measuring, not by looking.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const css = fs.readFileSync(path.join(process.cwd(), 'ui', 'style.css'), 'utf8')

/** Variables a block defines. */
function defined(selector) {
  const out = {}
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const m of css.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g'))) {
    for (const d of m[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].trim()
  }
  return out
}

const root = defined(':root')
const light = defined("html[data-theme='light']")
// Dark sets the sketch palette on `[data-theme='dark']` and the derived lines on
// `html[data-theme='dark']`. Both apply in dark mode, so both are read.
const dark = { ...defined("[data-theme='dark']"), ...defined("html[data-theme='dark']") }

/** Follow var() chains, so a theme that aliases the other palette resolves. */
function resolve(name, own, seen = []) {
  if (seen.includes(name)) return null
  const value = own[name] ?? root[name]
  if (value === undefined) return undefined
  const ref = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value)
  if (!ref) return value
  return resolve(ref[1], own, [...seen, name])
}

/** Variables the stylesheet actually reads, in rules rather than in definitions. */
const used = [...new Set([...css.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]))]

// Font stacks are not colours and must not change with the theme.
const NOT_A_COLOUR = new Set(['--mono', '--serif'])

test('every variable a rule reads resolves in both themes', () => {
  for (const name of used) {
    for (const [theme, own] of [['light', light], ['dark', dark]]) {
      const value = resolve(name, own)
      assert.notEqual(value, undefined, `${name} is read by a rule but not defined in ${theme}`)
      assert.notEqual(value, null, `${name} resolves circularly in ${theme}`)
    }
  }
})

test('no colour variable has the same value in both themes', () => {
  for (const name of used) {
    if (NOT_A_COLOUR.has(name)) continue
    const l = resolve(name, light)
    const d = resolve(name, dark)
    assert.notEqual(l, d, `${name} is ${l} in both themes, so one of them is not themed`)
  }
})

test('light mode redefines the base palette rather than overriding single rules', () => {
  // The regression this guards: a theme implemented as a list of selector overrides
  // leaves every rule it did not name on the dark values.
  for (const name of ['--bg', '--panel', '--panel-2', '--line', '--text', '--muted', '--accent']) {
    assert.ok(name in light, `light mode must redefine ${name}, the whole stylesheet reads it`)
  }
  // At most a handful of selector overrides may remain, and only for things that are
  // a decision about one control rather than a surface.
  const overrides = [...css.matchAll(/html\[data-theme='light'\]\s+[^{]*\{/g)]
  assert.ok(
    overrides.length <= 4,
    `${overrides.length} light-mode selector overrides: a theme belongs in the variables, not in a list of rules`,
  )
})

/* ------------------------------------------------------------- contrast */

const hex = (h) => {
  const n = parseInt(h.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const luminance = (h) => {
  const [r, g, b] = hex(h).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/** Every colour pair a theme actually draws, with the minimum each one needs. */
function pairs(theme) {
  const v = (name) => resolve(name, theme)
  const bg = v('--bg')
  const sf = v('--panel')
  return [
    ['body text on the page', v('--text'), bg, 4.5],
    ['body text on a card', v('--text'), sf, 4.5],
    ['muted text on the page', v('--muted'), bg, 4.5],
    ['muted text on a card', v('--muted'), sf, 4.5],
    // The provenance coordinate is the smallest text in the app and it is how a
    // claim gets checked, so it has to be readable - 3:1 is the floor for small text.
    ['the weakest ink on a card', v('--p-ink4'), sf, 3],
    ['accent on a card', v('--accent'), sf, 4.5],
    ['warn on its own background', v('--warn'), v('--warn-bg'), 4.5],
    ['bad on its own background', v('--bad'), v('--bad-bg'), 4.5],
    ['ok on a card', v('--ok'), sf, 4.5],
    ['text on the accent', v('--on-accent'), v('--accent'), 4.5],
  ]
}

for (const [name, theme] of [['light', light], ['dark', dark]]) {
  test(`${name} mode: every colour pair meets its contrast minimum`, () => {
    for (const [what, fg, bg, need] of pairs(theme)) {
      assert.ok(
        ratio(fg, bg) >= need,
        `${name}: ${what} is ${fg} on ${bg} = ${ratio(fg, bg).toFixed(2)}, needs ${need}`,
      )
    }
  })
}
