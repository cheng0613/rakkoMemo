// The session page renderer.
//
// Two defects came out of building this, both found by taking a screenshot rather
// than by reading the code, and both are recorded here:
//
//   - the parameter was named `text`, shadowing the module's `text()` helper, so
//     every call inside became "text is not a function"
//   - a blank line closed the list, so a loose list (`1.` / blank / `2.`) became one
//     `<ol>` per item and every one of them restarted at 1
//
// These run the real function through a minimal DOM rather than asserting on
// source text. The renderer builds elements, and what went wrong was the shape of
// what it built - a static check cannot see that.

import assert from 'node:assert/strict'
import test from 'node:test'

import { renderMarkdown } from '../ui/markdown.js'

/** A minimal DOM: the renderer only needs createElement, createTextNode, append. */
function shim() {
  const make = (tag) => ({
    tag,
    children: [],
    textContent: '',
    className: '',
    append(...kids) {
      this.children.push(...kids.filter(Boolean))
    },
  })
  return {
    createElement: make,
    createTextNode: (value) => ({ tag: '#text', textContent: String(value), children: [] }),
  }
}

const render = (markdown) => renderMarkdown(markdown, shim())

/** Compact the tree to `tag(child,...)` / text, for readable assertions. */
function serialize(node) {
  if (node.tag === '#text') return node.textContent.replace(/\s+/g, ' ').trim()
  const inner = node.children.map(serialize).filter(Boolean).join(',')
  return `${node.tag}(${inner})`
}

test('a loose ordered list keeps one list, so the numbering runs 1..n', () => {
  // The exact shape session-page.js writes: items separated by blank lines.
  const tree = render('1. 第一项\n\n2. 第二项\n\n3. 第三项\n')
  const lists = tree.children.filter((n) => n.tag === 'ol')
  assert.equal(lists.length, 1, 'a blank line between items must not start a new list')
  assert.equal(lists[0].children.length, 3, 'all three items belong to the one list')
})

test('a blank line after a list does start a new one', () => {
  // Look-ahead must not merge a list with an unrelated list below it.
  const tree = render('1. a\n\n正文\n\n1. b\n')
  const lists = tree.children.filter((n) => n.tag === 'ol')
  assert.equal(lists.length, 2, 'prose between two lists separates them')
})

test('a bullet list and an ordered list are different lists', () => {
  const tree = render('1. a\n\n- b\n')
  const ol = tree.children.filter((n) => n.tag === 'ol')
  const ul = tree.children.filter((n) => n.tag === 'ul')
  assert.equal(ol.length, 1)
  assert.equal(ul.length, 1)
})

test('the list marker text is not duplicated inside the item', () => {
  // An <ol> numbers itself. Keeping the literal "1." would print it twice.
  const tree = render('1. 只读目录勘察\n')
  const list = tree.children.find((n) => n.tag === 'ol')
  const item = serialize(list.children[0])
  assert.ok(!/^li\(1\./.test(item), `the item still contains its own marker: ${item}`)
  assert.match(item, /只读目录勘察/)
})

test('code spans become code elements, not literal backticks', () => {
  const tree = render('读 `group_plan.go` 和 `room.go`。')
  const p = tree.children[0]
  const codes = p.children.filter((n) => n.tag === 'code').map((n) => n.textContent)
  assert.deepEqual(codes, ['group_plan.go', 'room.go'])
  assert.ok(!serialize(tree).includes('`'), 'no backticks survive into the output')
})

test('bold becomes strong, and its markers do not leak', () => {
  const tree = render('**已定决策**：抽契约')
  const strong = tree.children[0].children.find((n) => n.tag === 'strong')
  assert.equal(strong.textContent, '已定决策')
  assert.ok(!serialize(tree).includes('**'))
})

test('front matter is skipped, since the header already shows it', () => {
  const tree = render('---\nharness: pi\nsession: abc\ntitle: x\n---\n\n# 标题\n\n正文\n')
  const out = serialize(tree)
  assert.ok(!out.includes('harness'), 'front matter must not be rendered as content')
  assert.ok(!out.includes('session:'), 'front matter must not be rendered as content')
  assert.match(out, /标题/)
})

test('a quote is a blockquote, and the marker is dropped', () => {
  const tree = render('> 本页可能已过期\n')
  const quote = tree.children.find((n) => n.tag === 'blockquote')
  assert.ok(quote, 'a > line becomes a blockquote')
  assert.ok(!serialize(quote).startsWith('>'), 'the > marker is not part of the text')
})

test('a heading one level below its markdown level, so the page title stays dominant', () => {
  // `#` makes an h2: the detail header already shows the title, and two equal
  // headings on one screen makes it unclear which one the page is about.
  const tree = render('# 页面标题\n')
  assert.equal(tree.children[0].tag, 'h2')
})

test('fenced code is taken verbatim, blank lines included', () => {
  const tree = render('```\nline 1\n\nline 3\n```\n')
  const pre = tree.children.find((n) => n.tag === 'pre')
  assert.ok(pre, 'a fence becomes a pre')
  // The body sits in a nested <code>, which is how a fenced block is marked up and
  // what the stylesheet targets for its own font.
  const code = pre.children.find((n) => n.tag === 'code')
  assert.ok(code, 'the fence body is a code element')
  assert.equal(code.textContent, 'line 1\n\nline 3', 'blank lines survive verbatim')
})

test('angle brackets from a host preamble are text, never markup', () => {
  // The pages contain raw `<cindy-extra-writable-directories>` from the session's
  // own title. Rendering it as HTML would execute whatever is inside.
  const tree = render('# <cindy-extra-writable-directories> The user allowed\n')
  const out = serialize(tree)
  assert.match(out, /cindy-extra-writable-directories/)
  // Serialized as text content, not as a child element named after the tag.
  const heading = tree.children[0]
  assert.ok(
    heading.children.every((c) => c.tag === '#text' || c.tag === 'code' || c.tag === 'strong'),
    'a tag-looking string must not become an element',
  )
})
