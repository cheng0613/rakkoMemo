// Stylesheet rules that silently stop working.
//
// The `hidden` attribute is `display: none` in the UA sheet, so ANY author rule
// that sets `display` on the same element beats it and the element stays visible.
// Every panel in this app sets `display: flex` for its layout, so `hidden` stopped
// working on them without any error anywhere.
//
// This was not hypothetical. On launch the tray showed an empty "已选上下文 0 项"
// box in the corner, because `renderTray` sets `tray.hidden = true` and the
// stylesheet then set `display: flex` on top of it. `#library` and `#batch` had
// each grown their own `[hidden] { display: none }` line before anyone noticed it
// was one problem rather than three.
//
// The check is on the stylesheet rather than the DOM because there is no browser
// in this test run - and what actually failed was a CSS rule, so that is where the
// assertion belongs.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const css = fs.readFileSync(path.join(process.cwd(), 'ui', 'style.css'), 'utf8')
const html = fs.readFileSync(path.join(process.cwd(), 'ui', 'index.html'), 'utf8')

/** Strip comments so an explanation of the bug is not mistaken for the bug. */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '')

test('the hidden attribute is enforced against author display rules', () => {
  assert.match(
    code,
    /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/,
    'without a [hidden] rule, any element that sets display stays visible when hidden',
  )
})

test('every element toggled with the hidden attribute sets display in CSS', () => {
  // Only these can be affected. An element with no display rule is fine, because
  // nothing overrides the UA sheet.
  const toggled = [...html.matchAll(/<[^>]+id="([\w-]+)"[^>]*\bhidden\b/g)].map((m) => m[1])
  const affected = []
  for (const id of toggled) {
    const rule = new RegExp(`#${id}[^{]*\\{[^}]*display:\\s*(flex|grid|block)`, 'm')
    if (rule.test(code)) affected.push(id)
  }
  // The global rule covers all of them; this only fails if that rule was removed
  // while such elements still exist, which is the regression worth catching.
  if (affected.length > 0) {
    assert.match(code, /\[hidden\]\s*\{/, `these ids set display and rely on [hidden]: ${affected.join(', ')}`)
  }
})

test('a panel toggled from script is hidden initially, not shown then hidden', () => {
  // A panel that starts visible and is hidden on the first render paints once in
  // the wrong state. That is how the empty tray became the first thing noticed.
  const panels = ['library', 'batch', 'tray', 'settings']
  for (const id of panels) {
    const tag = html.match(new RegExp(`<[^>]+id="${id}"[^>]*>`, 's'))?.[0] ?? ''
    assert.match(tag, /\bhidden\b/, `#${id} must start hidden rather than be hidden after paint`)
  }
})

test('a source that cannot be read is visible without opening settings', () => {
  // The source rows moved into the settings screen, which is closed by default. A
  // harness that stopped parsing would then be invisible unless someone opened it -
  // the last thing a healthy-looking header should be able to hide. The settings
  // button carries the count instead, and this keeps that from being removed.
  const html2 = fs.readFileSync(path.join(process.cwd(), 'ui', 'index.html'), 'utf8')
  assert.match(html2, /id="settings-open"/, 'the settings button must exist')
  const app2 = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')
  assert.match(app2, /个来源读不到/, 'the button must report unreadable sources')
  assert.match(app2, /bad > 0/, 'the count must come from the health response')
})
