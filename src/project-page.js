// A project page, parsed for the panel.
//
// The page on disk is the record. This module only reads it - no model, no write, no
// second store that could disagree with the file - and answers the questions the
// project screen asks:
//
//   what is this project trying to do        目标
//   what is still open                       未完成
//   what was decided, and where it came from 已定决策 + 出处
//   what should be ignored                   应忽略的内容
//   which sessions made it                   会话页
//
// It exists because `projectFacts` in `wiki.js` reads only `## ` sections, and on a
// real page the summary's own `###### 未完成` / `###### 已定决策` lists are where the
// content actually is: measured on `rakkomemo`, `projectFacts` reported 0 pending
// items while the page carried seven. Rather than change the merge logic - which the
// writer depends on and 892 tests cover - this reads the same file with the rules the
// panel needs. Both read the file, so they cannot drift about what the file says.
//
// Two rules carried over from the rest of the codebase:
//
//   - an absent page is null, not an empty project. "No page yet" and "a page that
//     says nothing" are different answers and the screen must be able to say which.
//   - nothing is invented. A section the page does not have comes back null or empty
//     and the screen says so; it does not get filled with a plausible sentence.

import fs from 'node:fs'
import path from 'node:path'
import { projectKey } from './project.js'
import { isAddressPath } from './projects.js'
import { projectSlug, wikiRoot } from './wiki.js'

/** Where a bullet came from: `（第 12 轮 · `harness:id` · 2026-12-14）` or `（第 3 段）`. */
function parseProvenance(raw) {
  const meta = /（([^）]*)）\s*$/.exec(raw)
  const text = meta ? raw.slice(0, meta.index).trim() : raw.trim()
  const parts = meta ? meta[1].split('·').map((x) => x.trim()) : []
  const turn = parts.map((x) => /^第\s*(\d+)\s*轮$/.exec(x)).find(Boolean)
  const block = parts.map((x) => /^第\s*([\d、–-]+)\s*段$/.exec(x)).find(Boolean)
  const session = parts.map((x) => /^`([^`]+)`$/.exec(x)).find(Boolean)
  const date = parts.map((x) => /^\d{4}-\d{2}-\d{2}$/.exec(x)).find(Boolean)
  return {
    text,
    // 1-based as written on the page. Null when the page names a 段 instead of a 轮:
    // a segment number is not a turn number and must not be presented as one.
    turn: turn ? Number(turn[1]) : null,
    block: block ? block[1] : null,
    session: session ? session[1] : null,
    at: date ? Date.parse(date[0]) : null,
  }
}

/** Lines of one heading's body, at any level, up to the next heading of that level or above. */
function sectionLines(lines, title) {
  const headings = []
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i].trim())
    if (m) headings.push({ level: m[1].length, title: m[2].trim(), line: i })
  }
  // The outermost heading with this title wins: a real page carries the same name
  // twice - its own `## 已定决策` section and the summary's demoted `###### 已定决策`
  // copy - and only the outer one is the accumulated record. Taking the first match
  // read the summary's copy and reported 20 decisions where the page's own section
  // held 62.
  let start = -1
  for (let i = 0; i < headings.length; i += 1) {
    if (headings[i].title !== title) continue
    if (start === -1 || headings[i].level < headings[start].level) start = i
  }
  if (start === -1) return null
  const { level, line } = headings[start]
  const out = []
  for (let i = line + 1; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+/.exec(lines[i].trim())
    if (m && m[1].length <= level) break
    out.push(lines[i])
  }
  return out
}

/** Bullets (`-` / `*`) of a section, with provenance parsed off the end. */
function bullets(lines) {
  const out = []
  for (const line of lines ?? []) {
    const m = /^\s*[-*]\s+(.*)$/.exec(line)
    if (!m) continue
    const item = parseProvenance(m[1])
    if (item.text) out.push(item)
  }
  return out
}

/** Numbered items (`1.`) of a section - the shape 未完成 is written in. */
function numbered(lines) {
  const out = []
  for (const line of lines ?? []) {
    const m = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (!m) continue
    const item = parseProvenance(m[1])
    if (item.text) out.push(item)
  }
  return out
}

/** Prose of a section: its lines minus bullets, numbered items and blank lines. */
function prose(lines) {
  const body = (lines ?? [])
    .filter((line) => !/^\s*([-*]|\d+\.)\s+/.test(line))
    .map((line) => line.trimEnd())
  const text = body.join('\n').trim()
  return text || null
}

function frontMatter(text) {
  const match = /^---\n([\s\S]*?)\n---/.exec(text)
  const meta = {}
  if (!match) return meta
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':')
    if (idx === -1) continue
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  return meta
}

/** `- [key — title](pages/file.md) · 396 轮` as a row. */
function sessionLinks(lines) {
  const out = []
  for (const line of lines ?? []) {
    const m = /^\s*[-*]\s+\[([^\]]*)\]\(([^)]+)\)\s*(?:·\s*(\d+)\s*轮)?/.exec(line)
    if (!m) continue
    const [key, title] = m[1].split(' — ')
    out.push({
      key: key.trim(),
      title: (title ?? key).trim(),
      file: m[2],
      turns: m[3] ? Number(m[3]) : null,
    })
  }
  return out
}

/**
 * Parse one project page.
 *
 * @param {string} cwd The project's working directory.
 * @param {object} config Relay config, for the wiki root.
 * @returns {object|null} Null when there is no page for this project.
 */
export function readProjectPage(cwd, config) {
  if (!cwd) return null
  const file = path.join(wikiRoot(config), 'projects', `${projectSlug(cwd)}.md`)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }

  const meta = frontMatter(text)
  const lines = text.split('\n')

  // The summary is a model's overview embedded in the page, so its own lists are
  // demoted headings. Reading by title rather than by level is what makes them visible.
  const summary = sectionLines(lines, '摘要') ?? []
  const goal = prose(sectionLines(summary, '目标'))
  const pending = numbered(sectionLines(summary, '未完成'))
  const ignored = bullets(sectionLines(summary, '应忽略的内容'))

  // Decisions exist twice on a real page: the page's own accumulated list, and the
  // summary's copy. The page's own list is the record - it carries turn-level
  // provenance - so it wins, and the summary's copy only fills in what it lacks.
  const own = bullets(sectionLines(lines, '已定决策'))
  const fromSummary = bullets(sectionLines(summary, '已定决策'))
  const seen = new Set(own.map((d) => d.text))
  const decisions = [...own, ...fromSummary.filter((d) => !seen.has(d.text))]

  return {
    file,
    cwd: meta.project ?? cwd,
    title: meta.title ? meta.title.replace(/^"|"$/g, '') : null,
    updatedAt: meta.updated ?? null,
    sessions: meta.sessions_merged ? Number(meta.sessions_merged) : null,
    pageTurns: meta.page_turns ? Number(meta.page_turns) : null,
    goal,
    pending,
    decisions,
    ignored,
    sessionPages: sessionLinks(sectionLines(lines, '会话页')),
    // The page carries its own warnings; the screen repeats them rather than
    // presenting accumulated decisions as current ones.
    stale: /可能已过期/.test(text),
    cwdMissing: /工作目录已不存在/.test(text),
  }
}

/**
 * One line per project page that exists, for the project list.
 *
 * The list needs counts, not prose: reading eight pages is a few hundred lines of
 * text, and the alternative - a count kept anywhere else - would be a second opinion
 * about what the page says.
 *
 * Keyed by the same project key the session list groups by, so a row cannot fail to
 * find its page because the two disagree about what a project is called.
 */
export function listProjectPages(config) {
  const dir = path.join(wikiRoot(config), 'projects')
  let entries = []
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    const file = path.join(dir, entry)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const meta = frontMatter(text)
    if (!meta.project) continue
    const lines = text.split('\n')
    const summary = sectionLines(lines, '摘要') ?? []
    const pending = numbered(sectionLines(summary, '未完成'))
    const own = bullets(sectionLines(lines, '已定决策'))
    const fromSummary = bullets(sectionLines(summary, '已定决策'))
    const seen = new Set(own.map((d) => d.text))
    out.push({
      key: isAddressPath(meta.project) ? 'unknown' : projectKey(meta.project),
      file,
      title: meta.title ? meta.title.replace(/^"|"$/g, '') : null,
      updatedAt: meta.updated ?? null,
      open: pending.length,
      decisions: own.length + fromSummary.filter((d) => !seen.has(d.text)).length,
      // The first open item is what the row shows as "now": a project row that says
      // only "13 项未完成" makes the reader open it to find out which.
      next: pending[0]?.text ?? null,
      stale: /可能已过期/.test(text),
      cwdMissing: /工作目录已不存在/.test(text),
    })
  }
  return out
}
