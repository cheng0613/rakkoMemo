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
  const panels = ['library', 'batch', 'tray', 'sources']
  for (const id of panels) {
    const tag = html.match(new RegExp(`<[^>]+id="${id}"[^>]*>`, 's'))?.[0] ?? ''
    assert.match(tag, /\bhidden\b/, `#${id} must start hidden rather than be hidden after paint`)
  }
})

test('the sources panel has a toggle, so hiding it does not hide a failure', () => {
  // The rows were moved behind a button. A harness that cannot be parsed is
  // reported there, so the button has to exist and carry the count.
  assert.match(html, /id="sources-toggle"/, 'the toggle must exist')
  const app = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')
  assert.match(app, /sources-toggle'\)\.onclick/, 'the toggle must be wired')
  assert.match(app, /bad > 0 \?/, 'the toggle must report unreadable sources')
})

// `span(class)` and `div(class)` take a class name, not content. Calling them with
// a second argument silently drops it - no error, no warning, just a blank
// element. Every detail line on the settings screen came out empty this way, and
// the only reason it was caught is that a screenshot was taken.
test('no helper is called with more arguments than it accepts', () => {
  const app = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')
  // One-argument helpers, defined in app.js. If one gains a second parameter, the
  // definition check below fails and this list has to be updated deliberately.
  const helpers = ['span', 'div']
  for (const name of helpers) {
    const definition = app.match(new RegExp(`function ${name}\\(([^)]*)\\)`))
    assert.ok(definition, `${name} must still exist`)
    assert.equal(
      definition[1].trim().split(',').filter(Boolean).length,
      1,
      `${name} is expected to take exactly one argument (a class name)`,
    )
    // Any call with a comma before the closing paren is passing content.
    const misused = [...app.matchAll(new RegExp(`\\b${name}\\(\\s*[^)]*,`, 'g'))]
    assert.deepEqual(
      misused.map((m) => m[0]),
      [],
      `${name}() takes only a class name; set textContent on the result instead`,
    )

  }
})

test('the settings screen shows a reason for every target that cannot act on its own', () => {
  // Five identical "需粘贴" rows, with no explanation, is what the first run looked
  // like. The capability check already knows the reason; the screen must show it.
  const app = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')
  assert.match(app, /cap\.reason/, 'a manual target must show why')
  assert.match(app, /还没有目标能自动接手/, 'the all-manual case must be named, not inferred')
})
