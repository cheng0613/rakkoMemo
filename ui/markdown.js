// Rendering the markdown subsets a session page uses.
//
// A separate module rather than a function inside app.js, for two reasons that
// both showed up while building it:
//
//   - it can be tested directly. The first version lived in app.js and the test
//     had to extract the function out of the source with a regular expression,
//     which failed three times in a row - first on a comment that also mentioned
//     the name, then on a closing brace, then by slicing past the end. A module
//     with an export needs no extraction.
//   - it has nothing to do with the panel. It takes a string and returns a DOM
//     tree; that is a small, self-contained job.
//
// The grammar is small and known, because `session-page.js` writes the pages:
// front matter, `#`..`######` headings, `-`/`*` bullets, `1.` ordered items, `>`
// quotes, fenced code, and inline `code` / **bold**. A general CommonMark
// implementation would be more code than the thing it renders, and would happily
// pass through raw HTML - which is a surface this does not need, since the pages
// contain whatever the user typed, including host preambles full of angle
// brackets.

/**
 * Build a DOM tree for `source`.
 *
 * Every value goes in through `textContent`, never `innerHTML`: the pages contain
 * `<cindy-extra-writable-directories>` from the session's own title, and
 * assembling that as HTML would execute it.
 *
 * Headings are one level deeper than their markdown: the page's `#` is its title,
 * already shown above in the detail header, so rendering it as `h1` would put two
 * equally loud titles on one screen.
 */
export function renderMarkdown(source, document = globalThis.document) {
  const make = (tag) => document.createElement(tag)
  const root = make('div')
  root.className = 'md'

  const lines = String(source ?? '').split('\n')

  // Front matter is metadata, and the header above already shows it. Skipping it
  // keeps the page from opening with a wall of `harness:` / `generated:`.
  let i = 0
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1)
    if (end > 0) i = end + 1
  }

  /** Inline spans: `code` and **bold**. Everything else is literal. */
  const inline = (parent, raw) => {
    const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)/g
    let last = 0
    let match
    while ((match = pattern.exec(raw))) {
      if (match.index > last) parent.append(document.createTextNode(raw.slice(last, match.index)))
      if (match[1]) {
        const code = make('code')
        code.textContent = match[1].slice(1, -1)
        parent.append(code)
      } else {
        const strong = make('strong')
        strong.textContent = match[2].slice(2, -2)
        parent.append(strong)
      }
      last = match.index + match[0].length
    }
    if (last < raw.length) parent.append(document.createTextNode(raw.slice(last)))
  }

  let list = null
  let listTag = null
  const closeList = () => {
    list = null
    listTag = null
  }

  for (; i < lines.length; i += 1) {
    const line = lines[i]

    // A blank line does not necessarily end a list.
    //
    // The generated pages write loose lists - `1.` / blank / `2.` - and closing on
    // the blank line turned every item into its own `<ol>`, so all of them
    // restarted at 1. Look ahead: if the next non-blank line is another item, the
    // list continues; otherwise it really has ended.
    if (line.trim() === '') {
      let next = i + 1
      while (next < lines.length && lines[next].trim() === '') next += 1
      if (!(next < lines.length && /^\s*(?:[-*]|\d+\.)\s+/.test(lines[next]))) closeList()
      continue
    }

    // Fenced code, taken verbatim - including the blank lines inside it.
    if (line.startsWith('```')) {
      closeList()
      const body = []
      for (i += 1; i < lines.length && !lines[i].startsWith('```'); i += 1) body.push(lines[i])
      const pre = make('pre')
      const code = make('code')
      code.textContent = body.join('\n')
      pre.append(code)
      root.append(pre)
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      closeList()
      const level = Math.min(6, heading[1].length + 1)
      const h = make(`h${level}`)
      inline(h, heading[2])
      root.append(h)
      continue
    }

    if (line.startsWith('> ')) {
      closeList()
      const quote = make('blockquote')
      inline(quote, line.slice(2))
      root.append(quote)
      continue
    }

    const bullet = /^\s*[-*]\s+(.*)$/.exec(line)
    const ordered = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (bullet || ordered) {
      const want = bullet ? 'ul' : 'ol'
      if (!list || listTag !== want) {
        closeList()
        listTag = want
        list = make(want)
        root.append(list)
      }
      const li = make('li')
      // The marker belongs to the list, not the item: an `<ol>` numbers itself, and
      // keeping the literal "1." would print it twice.
      inline(li, (bullet || ordered)[1])
      list.append(li)
      continue
    }

    closeList()
    const p = make('p')
    inline(p, line)
    root.append(p)
  }

  return root
}
