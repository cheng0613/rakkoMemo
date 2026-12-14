// Searching the memory layer, not just the transcript archive.
//
// `searchArchive` reads the archived original turns, and on this machine three sessions
// are archived. The wiki holds 129 compressions and six project pages carrying 356
// decisions. So an agent that remembered a decision could find it, and an agent that
// remembered a phrase could not: the memory was a set of pages you had to already know
// the address of.
//
// This searches everything the layer knows, cheapest layer first, and marks what each
// hit actually is. The layers are not equivalent and the caller must be able to tell:
//
//   wiki     a project page - decisions already merged across sessions
//   session  one session's compression - detail for one conversation
//   archive  the original turns - the only layer that is the words people typed
//
// A hit in a project page is a conclusion. A hit in an archive turn is evidence for it.
// Returning them unlabelled would let a caller quote a summary as if it were a quote.

import fs from 'node:fs'
import path from 'node:path'

import { searchArchive } from './search.js'
import { wikiRoot } from './wiki.js'
import { compressCacheDir } from './compress.js'

/** Split a query the same way archive search does, so the two agree on AND semantics. */
function tokenize(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

/**
 * The line holding the first term, trimmed around the match.
 *
 * A whole page is not an answer. What a caller needs is the sentence, plus enough
 * context to know it is the right one.
 */
function bestLine(text, terms, { width = 200 } = {}) {
  const lines = String(text ?? '').split('\n')
  let best = null
  let bestScore = 0
  for (const line of lines) {
    const lower = line.toLowerCase()
    let score = 0
    for (const term of terms) if (lower.includes(term)) score += 1
    // A line with every term beats one with some.
    if (score > bestScore) {
      bestScore = score
      best = line
    }
  }
  if (!best) return null
  const trimmed = best.trim().replace(/\s+/g, ' ')
  if (trimmed.length <= width) return trimmed
  // Centre the window on the first matching term rather than always showing the start.
  const at = Math.max(0, trimmed.toLowerCase().indexOf(terms.find((t) => trimmed.toLowerCase().includes(t)) ?? ''))
  const start = Math.max(0, Math.min(at - Math.floor(width / 3), trimmed.length - width))
  return `${start > 0 ? '…' : ''}${trimmed.slice(start, start + width)}${start + width < trimmed.length ? '…' : ''}`
}

/** Distance from the match to a heading, so a hit can say which section it is in. */
function sectionOf(text, terms) {
  const lines = String(text ?? '').split('\n')
  let section = null
  for (const line of lines) {
    const h = /^#{2,6}\s+(.+?)\s*$/.exec(line)
    if (h) section = h[1]
    else if (terms.every((t) => line.toLowerCase().includes(t))) return section
    else if (terms.some((t) => line.toLowerCase().includes(t)) && section) return section
  }
  return section
}

/** Front matter, without a YAML parser: these pages write flat `key: value`. */
function frontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(String(text ?? ''))
  if (!m) return {}
  const out = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line)
    if (kv) out[kv[1]] = kv[2].replace(/^"|"$/g, '')
  }
  return out
}

/** Every file under a directory at any depth, filtered by extension. */
function walk(dir, ext, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, ext, out)
    else if (entry.name.endsWith(ext)) out.push(full)
  }
  return out
}

/**
 * Search every layer of the memory.
 *
 * `layers` narrows which are read; it defaults to all of them. The archive layer is the
 * expensive one - it parses transcripts - so it runs last and only if the cheaper layers
 * did not already fill the limit.
 */
export function searchMemory(config, { query, project, harness, layers, limit = 8 } = {}) {
  const terms = tokenize(query)
  const cap = Math.max(1, Math.min(Number(limit) || 8, 50))
  if (terms.length === 0) {
    return { query: String(query ?? ''), terms, matches: [], byLayer: {}, truncated: false, error: 'empty query' }
  }

  const wanted = new Set(layers?.length ? layers : ['wiki', 'session', 'compressed', 'archive'])
  const matches = []
  const byLayer = {}
  const root = wikiRoot(config)

  const push = (layer, item) => {
    matches.push({ layer, ...item })
    byLayer[layer] = (byLayer[layer] ?? 0) + 1
  }

  // 1. Project pages: conclusions, already merged across sessions.
  if (wanted.has('wiki')) {
    for (const file of walk(path.join(root, 'projects'), '.md')) {
      const slug = path.basename(file, '.md')
      if (project && !slug.includes(project) && !file.toLowerCase().includes(String(project).toLowerCase())) continue
      let text
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      const lower = text.toLowerCase()
      if (!terms.every((t) => lower.includes(t))) continue
      const fm = frontMatter(text)
      push('wiki', {
        slug,
        file,
        title: fm.title ?? slug,
        project: fm.project ?? null,
        section: sectionOf(text, terms),
        snippet: bestLine(text, terms),
        score: terms.length * 4,
      })
    }
  }

  // 2. Session pages: one conversation's compression, with its 未完成.
  if (wanted.has('session')) {
    for (const file of walk(path.join(root, 'sessions'), '.md')) {
      let text
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      const fm = frontMatter(text)
      if (project && fm.project && !String(fm.project).toLowerCase().includes(String(project).toLowerCase())) continue
      const lower = text.toLowerCase()
      if (!terms.every((t) => lower.includes(t))) continue
      push('session', {
        session: fm.source_session ?? path.basename(file, '.md'),
        // Session pages carry `source: cindy/cc`; project pages carry `source_harness`.
        // The two shapes come from different writers and both are on disk.
        harness: fm.source_harness ?? (fm.source ? String(fm.source).split('/')[0] : null),
        file,
        section: sectionOf(text, terms),
        snippet: bestLine(text, terms),
        score: terms.length * 3,
      })
    }
  }

  // 3. Compressions: the layer the wiki pages are built from. A decision can be here and
  //    not on a page yet, because pages are written per project and this is per session.
  if (wanted.has('compressed')) {
    for (const file of walk(compressCacheDir(config), '.json')) {
      let cached
      try {
        cached = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {
        continue
      }
      if (harness && cached.harness !== harness) continue
      // The overview is what a reader would want quoted; the parts are the fallback.
      const text = cached.overview || (cached.parts ?? []).map((p) => p.text).filter(Boolean).join('\n')
      if (!text) continue
      const lower = text.toLowerCase()
      if (!terms.every((t) => lower.includes(t))) continue
      push('compressed', {
        harness: cached.harness ?? null,
        session: cached.id ?? path.basename(file, '.json'),
        file,
        section: sectionOf(text, terms),
        snippet: bestLine(text, terms),
        score: terms.length * 2 + (cached.overview ? 1 : 0),
      })
    }
  }

  matches.sort((a, b) => b.score - a.score)

  // 4. The archive last: it is the only layer that is the original words, and the only
  //    one that costs a transcript parse. Only worth running if there is room left.
  if (wanted.has('archive') && matches.length < cap) {
    const found = searchArchive(config, { query, project, harness, limit: cap - matches.length })
    for (const m of found.matches ?? []) {
      push('archive', {
        harness: m.harness,
        session: m.session,
        turn: m.turn,
        role: m.role,
        snippet: m.snippet,
        score: m.score + 5,
      })
    }
  }

  return {
    query: String(query),
    terms,
    matches: matches.slice(0, cap),
    byLayer,
    truncated: matches.length > cap,
  }
}

/** Render a search result for an agent: labelled by layer, with a path to read more. */
export function renderSearch(result) {
  if (result.error) return `search failed: ${result.error}`
  const { matches } = result
  if (!matches.length) {
    const layers = Object.keys(result.byLayer ?? {})
    return (
      `no match for ${result.terms.map((t) => `"${t}"`).join(' ')}` +
      `${layers.length ? ` in ${layers.join(', ')}` : ''}.\n` +
      'Nothing in this project\'s pages, compressions, or archived turns contains every term.'
    )
  }

  const LABEL = {
    wiki: '项目页 · 跨会话结论',
    session: '会话页 · 单次会话',
    compressed: '压缩 · 未进页面',
    archive: '原文 · 当时的话',
  }
  const out = [`${matches.length} match${matches.length === 1 ? '' : 'es'} for ${result.terms.map((t) => `"${t}"`).join(' ')}`, '']
  for (const m of matches) {
    out.push(`### ${LABEL[m.layer] ?? m.layer}`)
    if (m.layer === 'wiki') out.push(`项目 ${m.slug}${m.section ? ` · 段 ${m.section}` : ''}`)
    else if (m.layer === 'archive') out.push(`${m.harness}:${m.session} · 第 ${m.turn} 轮 · ${m.role}`)
    else out.push(`${m.harness ?? ''}:${m.session}${m.section ? ` · 段 ${m.section}` : ''}`)
    if (m.snippet) out.push(`> ${m.snippet}`)
    if (m.layer === 'wiki' && m.slug) out.push(`读取全部：relay_wiki(project="${m.slug}")`)
    if (m.layer === 'compressed') out.push(`这是压缩层，页面可能还没合并它。核对原文：relay_archive(...)`)
    // The archive layer is the only one that IS the original, so a hit there can be read
    // without a caveat - and a caller that wants more of it needs the way to ask.
    if (m.layer === 'archive') out.push(`读取上下文：relay_archive(harness="${m.harness}", session="${m.session}", around=${m.turn})`)
    out.push('')
  }
  if (result.truncated) out.push('（结果已截断；加 limit 或缩小 query）')
  out.push('页与压缩都记录"会话当时说的"，具体值以代码为准。')
  return out.join('\n')
}
