// A page per session: the compression, rendered as Markdown a human and an agent
// can both read.
//
// Why this is separate from the project page. A project page answers "what is
// this project", accumulated across every session that touched it. A session page
// answers "what happened in this one conversation", and the two cannot be the
// same document: the project page is a summary of summaries, so it necessarily
// drops the turn-level detail a session page is for. Keeping only the project
// page meant a project with five sessions had one page, and four of them could
// not be read at all unless the reader went to the raw archive.
//
// The source is the compression cache, not a fresh summary. `compress.js` already
// produces `overview` plus `parts`, each covering a contiguous turn range - so
// every claim on the page can name the turns it rests on, and the reader can go
// to the archive and check it. Rendering an existing result is also why writing
// these pages costs no model calls.
//
// Deliberately not written on every read: these are files, written when a
// session is compressed or handed off, and read by any agent that knows the path.

import fs from 'node:fs'
import path from 'node:path'
import { wikiRoot } from './wiki.js'
import { redact } from './redact.js'

/**
 * Push every heading in embedded model output two levels down.
 *
 * The page owns `#` and `##`; anything inside a section must sit below them. A
 * summary that writes `## 目标` at page level makes its own structure look like the
 * page's, and a reader cannot tell which headings describe the conversation and
 * which describe this document.
 *
 * Only line-leading `#` runs are touched, and never inside a fenced block: a
 * pasted shell comment starting with `#` is content, not a heading. An opening
 * fence is tracked so the demotion stops until it closes.
 */
export function demoteHeadings(text) {
  const source = String(text ?? '')
  const out = []
  let inFence = false
  let fenceMarker = null
  for (const line of source.split('\n')) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (!inFence) {
        inFence = true
        fenceMarker = fence[1][0]
      } else if (fence[1][0] === fenceMarker) {
        inFence = false
        fenceMarker = null
      }
      out.push(line)
      continue
    }
    if (inFence) {
      out.push(line)
      continue
    }
    const heading = /^(#{1,4})(\s+.*)$/.exec(line)
    // Past level 6 there is no heading left to write, so a deep one becomes bold
    // text rather than being silently dropped.
    if (heading) {
      const level = heading[1].length + 2
      out.push(level <= 6 ? `${'#'.repeat(level)}${heading[2]}` : `**${heading[2].trim()}**`)
      continue
    }
    out.push(line)
  }
  return out.join('\n').trim()
}

/** Where session pages live, beside the project pages. */
export function sessionPageDir(config) {
  // Under `sessions/` but not in it: that directory already holds archived
  // handoff packets, which are raw copies of a different thing. Mixing two kinds
  // of file in one directory makes "is this the packet or the page" a question
  // the reader has to answer from the filename.
  return path.join(wikiRoot(config), 'sessions', 'pages')
}

/** Filesystem-safe segment. Session ids and harness names can contain anything. */
function safe(value) {
  return String(value ?? 'unknown').replace(/[^\w.-]/g, '_').slice(0, 96) || 'unknown'
}

/**
 * The filename for one session.
 *
 * Harness is part of the name because the same id can exist in two harnesses, and
 * an agent reading a link needs to know which archive to look in.
 */
export function sessionPageName(session) {
  return `${safe(session.harness)}_${safe(session.id)}.md`
}

export function sessionPagePath(config, session) {
  return path.join(sessionPageDir(config), sessionPageName(session))
}

/**
 * Render one session page.
 *
 * Returns null when there is no compression to render. An empty page would be
 * worse than none: it would claim the session was processed and had nothing in
 * it, when the truth is that it was never compressed.
 */
export function renderSessionPage({ session, compressed, archive, related = [] }) {
  if (!compressed) return null
  const parts = Array.isArray(compressed.parts) ? compressed.parts.filter((p) => p.text) : []
  const overview = compressed.overview ?? null
  if (!overview && parts.length === 0) return null

  const body = []
  body.push('---')
  body.push(`harness: ${session.harness}`)
  body.push(`session: ${session.id}`)
  if (session.cwd) body.push(`project: ${session.cwd}`)
  if (session.title) body.push(`title: ${JSON.stringify(session.title)}`)
  if (archive?.turns != null) body.push(`turns: ${archive.turns}`)
  else if (compressed.totalTurns != null) body.push(`turns: ${compressed.totalTurns}`)
  body.push(`compressed_at: ${compressed.compressedAt ?? 'unknown'}`)
  body.push(`generated: ${new Date().toISOString()}`)
  body.push('---', '')

  const title = session.title || `${session.harness}/${session.id}`
  body.push(`# ${String(title).replace(/\s+/g, ' ').trim()}`, '')

  // The same warning the project page carries, for the same reason: this page
  // describes a conversation that has ended, not the current state of the code.
  body.push('> 本页由 rakko-memo 从该会话的压缩结果生成，描述的是**会话当时**的情况，不是代码现状。')
  body.push('> 每一节标注了对应的原始轮次，可用 `relay_archive` 核对原文。', '')

  const coverage = [
    archive?.turns != null ? `${archive.turns} 轮` : null,
    compressed.covered != null ? `已概括 ${compressed.covered} 轮` : null,
    compressed.originalChars ? `原文 ${compressed.originalChars} 字符` : null,
    compressed.compressedChars ? `压缩后 ${compressed.compressedChars} 字符` : null,
  ].filter(Boolean)
  if (coverage.length) body.push(`**覆盖**：${coverage.join(' · ')}`, '')

  if (overview) {
    // Demoted: the compression's overview carries its own markdown headings
    // (`## 目标`, `## 已定决策`), and printed at the same level they become page
    // sections rather than content. That is what made the first real page show an
    // empty `## 总览` followed by a `## 目标` that was actually the overview's body.
    body.push('## 总览', '', demoteHeadings(overview), '')
  }

  // The parts are listed, not printed.
  //
  // A page that inlines every part is 100–136 KB on this machine - larger than a
  // context window, and nobody reads it. What a reader wants from a page is the
  // overview; what an agent wants next is one specific stretch, which
  // `relay_archive(around=…)` already answers from the verbatim transcript.
  //
  // So the page keeps the structure - which stretches exist, how long each is - and
  // leaves the text where it can be fetched on demand. Nothing is lost: the parts are
  // in the compression cache, and the archive is the original.
  //
  // A page with a single part has nothing to list, and its overview IS the part - so
  // printing it there is not duplication, it is the whole content.
  const single = parts.length === 1 && !overview
  if (single) {
    body.push('## 全文摘要', '', demoteHeadings(parts[0].text), '')
  } else if (parts.length > 0) {
    body.push('## 分段目录', '')
    body.push('原文按段概括。每段的内容不在这里，用下面的方式按需读：', '')
    body.push('| 段 | 轮次 | 长度 |', '| --- | --- | --- |')
    for (const part of parts) {
      const range =
        Number.isInteger(part.startTurn) && Number.isInteger(part.endTurn)
          ? `第 ${part.startTurn + 1}–${part.endTurn + 1} 轮`
          : '轮次未知'
      const size = part.text ? `${Math.round(part.text.length / 100) / 10}k 字符` : '未概括'
      body.push(`| ${Number.isInteger(part.index) ? part.index + 1 : '-'} | ${range} | ${size} |`)
    }
    body.push('')
  }

  // A failure in one part is reported on the page rather than hidden. A page that
  // silently omits the parts the model failed on reads as complete coverage,
  // which is the one thing a reader must not be misled about.
  const failed = Array.isArray(compressed.parts) ? compressed.parts.filter((p) => !p.text) : []
  if (failed.length) {
    body.push('## ⚠ 未概括的片段', '')
    for (const p of failed) {
      const range = Number.isInteger(p.startTurn) ? `第 ${p.startTurn + 1} 轮起` : '轮次未知'
      body.push(`- ${range}：${p.error ?? '压缩失败'}`)
    }
    body.push('')
  }

  body.push('## 如何深入', '')
  body.push('```')
  body.push(`relay_archive(harness="${session.harness}", session="${session.id}", around=<轮次>, before=2, after=2)`)
  body.push(`relay_search(query="关键词", harness="${session.harness}")`)
  body.push('```', '')
  if (related.length) {
    body.push(`同一项目的其他会话：${related.map((r) => `\`${r}\``).join('、')}`, '')
  }

  // Redact at the single point where bytes reach the disk, as the wiki does.
  return redact(body.join('\n')).text
}

/**
 * Write one session page and return where it went.
 *
 * Returns null when there was nothing to render, so a caller can tell "nothing to
 * write" apart from "wrote an empty file".
 */
export function writeSessionPage(config, { session, compressed, archive, related = [] }) {
  const text = renderSessionPage({ session, compressed, archive, related })
  if (!text) return null
  const dir = sessionPageDir(config)
  fs.mkdirSync(dir, { recursive: true })
  const file = sessionPagePath(config, session)
  fs.writeFileSync(file, text, 'utf8')
  return { file, bytes: Buffer.byteLength(text, 'utf8') }
}

/**
 * Session pages that already exist, as `harness:id` keys.
 *
 * Read from the directory rather than a side index, following the rule the wiki
 * already follows: the files are the record, and a page deleted by hand must
 * disappear from any listing.
 */
export function listSessionPages(config) {
  const dir = sessionPageDir(config)
  let entries = []
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }
  return entries.map((f) => f.replace(/\.md$/, ''))
}

/**
 * The page for one session, or null.
 *
 * Returns the text and the path together: an agent asking for a page needs the
 * path to know where it is reading from, and a caller that only got the text
 * would have to reconstruct a filename it should not know how to build.
 */
export function readSessionPage(config, session) {
  const file = sessionPagePath(config, session)
  try {
    return { file, text: fs.readFileSync(file, 'utf8') }
  } catch {
    return null
  }
}
