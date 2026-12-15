import { randomUUID } from 'node:crypto'
// Wiki: a cross-session, cross-harness index that agents can read by path.
//
// The problem this solves: most harnesses have no programmatic way to create a
// session, so a handoff cannot be injected. But every coding agent reads the
// filesystem. A wiki is therefore the one delivery channel that works for all
// of them - the packet no longer has to be pushed, it can be pulled.
//
// Shape, and why:
//
//   INDEX.md              one line per project. This is the only file an agent
//                         needs up front; it must stay small enough to read in
//                         full, so it carries no transcript text.
//   projects/<slug>.md    per-project page: goal, decisions, state, next steps.
//   sessions/<key>.md     archived handoff packets. Never indexed, never read
//                         automatically; they exist so a claim can be traced
//                         back to what was actually said.
//
// Everything written here is redacted first (see redact.js). A wiki is read by
// every agent and outlives every session, so an unredacted credential in it
// becomes a plaintext file on disk.

import { lastingFailures } from './failures.js'
import { dataDir, wikiRoot } from './paths.js'
// Re-exported so every existing `from '../src/wiki.js'` caller keeps working.
// `paths.js` is where it belongs: it is the one module that resolves the data
// directory. Keeping it here instead made `session-page.js` import `wiki.js`
// while `wiki.js` imported `session-page.js` - a cycle with nothing to gain.
export { wikiRoot }

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redact, redactDeep, hitCount, isMojibake } from './redact.js'
import { projectKey } from './project.js'
import { cleanRelatedTitle } from './packet.js'
import { writeSessionPage, sessionPageDir, demoteHeadings } from './session-page.js'
import { isAddressPath, projectName } from './projects.js'

/**
 * A filesystem-safe, stable slug for a project directory.
 *
 * The slug has to be stable across runs or pages accumulate duplicates, and it
 * has to survive Windows, so the path is normalized before hashing.
 */
export function projectSlug(cwd) {
  // A storage address is not a project, so it must not become a page named after a
  // UUID. Cindy keeps one conversation per directory under
  // `.../dialogues/2026-12-11/<uuid>`, and `path.basename` turned each into its own
  // page - 47 "projects" of one or two sessions, with names nobody can read or
  // remember. They belong to the single group that has no project, the same way the
  // session list groups them.
  if (!cwd || isAddressPath(cwd)) return 'unknown'

  // Keyed on the resolved project, not the literal directory. A linked worktree
  // would otherwise become its own page - the same defect Cindy records in its
  // memory scope resolver, where a worktree shard held no records while the main
  // repository shard held eighty.
  const normalized = projectKey(cwd)
  const base = path.basename(normalized) || 'root'
  // `\w` is ASCII-only, so replacing everything else turned a Chinese directory
  // name into a row of underscores - every such project got the same `safe`, and
  // only the hash told them apart. Human-readable names are the point of the
  // slug, so unicode letters and digits are kept and only path-hostile
  // characters are replaced.
  const safe =
    base
      .replace(/[^\p{L}\p{N}._-]+/gu, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'project'
  // Short hash of the full key keeps two projects with the same basename apart
  // without putting the whole path in the filename.
  let hash = 2166136261
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${safe}-${(hash >>> 0).toString(36)}`
}

/**
 * Render a project page from a session's turns.
 *
 * Deliberately not a transcript dump: a page that grows without bound stops
 * being readable, and the agent that needs raw history can read the archived
 * session file. What goes in is what the next agent needs to continue work.
 */
export function renderProjectPage({ session, turns, summary, packet, previous, sessionPages = [] }) {
  const body = []
  const slug = projectSlug(session.cwd)
  // `previous` may be a plain string (a direct call with an existing page) or
  // the {text, adoptedFrom} record returned by readPreviousPage.
  const priorText = (typeof previous === 'string' ? previous : previous?.text) ?? ''
  const priorSummary = readProseSection(priorText, '摘要')
  // Decisions live in two places on a page, and only one of them was being read.
  //
  // The page's own `## 已定决策` section holds the bullets this function wrote. The
  // summary, which is a model's overview, brings its own `###### 已定决策` list - demoted
  // heading, but a decision list all the same. It was left in the prose and never became
  // a decision, so nothing checked it.
  //
  // Measured on `loop`: the section held 12 bullets with no concrete values; the
  // summary's list held the `--accent-text` colours that an agent later quoted back as
  // current. The page carried the claim, the rule that flags such claims never saw it.
  const priorDecisions = readDecisionBullets(priorText)

  body.push('---')
  body.push(`project: ${session.cwd || 'unknown'}`)
  body.push(`slug: ${slug}`)
  body.push(`updated: ${new Date().toISOString()}`)
  body.push(`source_harness: ${session.harness}`)
  body.push(`source_session: ${session.id}`)
  if (priorText) {
    // The page outlives its writer, so record who else is in it. Without this an
    // accumulated page looks like the work of one session.
    const others = [...String(priorText).matchAll(/source_session:\s*(\S+)/g)]
      .map((m) => m[1])
      .filter((id) => id !== session.id)
    for (const id of new Set(others)) body.push(`earlier_session: ${id}`)
    body.push(`sessions_merged: ${countSessions(priorText, session.id)}`)
  }
  // The page's own title is cleaned like every other surface. Left raw, a session
  // whose title is its first line shows `… (+8760 chars)` as part of the name - in
  // the front matter, the H1, and every link to this page.
  // The page's title survives a smaller session, on the same grounds as the summary:
  // `rakko-agent` was titled `只说两个字：你好` because that session was written last.
  const incomingTitle = cleanRelatedTitle(session.title)
  const priorTitle = /^title:\s*(.+)$/m.exec(priorText)?.[1]?.trim()?.replace(/^"|"$/g, '') ?? null
  // The session's REAL size, not the number of turns this call happened to read.
  //
  // `turns` is capped at `maxTurns` (400 by default), so a 13,135-turn session and a
  // 400-turn one both arrive as 400. The page then could not tell them apart, the tie
  // went to whichever wrote last, and `rakko-agent` - 48 sessions, 58,866 turns - was
  // summarised by the smallest 400-turn session in the batch.
  const body_turns = Number(session.turnCount) || (turns ?? []).length
  // Declared here, not in the summary section, because the title is decided above and
  // both need it. Using it before its `const` was a temporal-dead-zone error that made
  // seventeen of seventeen pages fail - caught by running, not by a test.
  const incoming = summary ? String(summary).trim() : ''
  const priorTurns = Number(/^page_turns:\s*(\d+)$/m.exec(priorText)?.[1]) || 0
  // One rule for the title and the summary, decided here.
  //
  // They were separate and disagreed: the title used ">=", the summary ">", and
  // `page_turns` was written from whichever branch ran. The result was a page whose
  // `page_turns` said 13,135 while its title said `UI` - the fields described
  // different sessions, and neither the reader nor the next write could tell which
  // was current.
  const ours = body_turns > priorTurns
  // The project's name is its directory name.
  //
  // Two attempts before this one, both wrong in the same way - they described a session
  // rather than a project:
  //
  //   a session's title          `UI`, `添加配置提交成功需添加toast提示`, a dialogue UUID
  //   the summary's first sentence  `让 Cindy（代号 Rakko）Electron 桌面客户端连接自建的本…`
  //
  // A summary opens with what the session was about, which is a task. The project is the
  // directory the work happened in, and `projectName` already returns it for the session
  // list - `rakko-agent`, `css-pilot-course-review`, `loop`. That is what a reader
  // recognises, and it is what INDEX.md has to be scannable by.
  //
  // A session title is kept only when there is no cwd at all, where there is nothing
  // better to offer.
  const fromPath = session.cwd && !isAddressPath(session.cwd) ? projectName(projectKey(session.cwd)) : null
  const sessionTitle = ours ? incomingTitle || priorTitle : priorTitle || incomingTitle
  const pageTitle = fromPath || sessionTitle
  if (pageTitle) body.push(`title: ${JSON.stringify(pageTitle)}`)
  // The size of the session the page's title and summary came from - NOT the session
  // writing this version.
  //
  // Recording the writer's own size made the field useless immediately: a one-turn
  // session wrote `page_turns: 1` while keeping the 400-turn title, so the next write
  // compared against 1 and any session would win. The field has to describe the
  // description, not the writer.
  body.push(`page_turns: ${ours ? body_turns : priorTurns}`)
  // Which sessions the tool table already includes, so a re-run does not add them
  // again. In the front matter, not the body: the body is what a reader reads.
  {
    const counted = new Set(
      [...priorText.matchAll(/^tool_counted:\s*(\S+)\s*$/gm)].map((m) => m[1]),
    )
    const fresh = projectToolUse(priorText, turns, session.id)
    if (!fresh.alreadyCounted) counted.add(session.id)
    for (const id of [...counted].slice(0, 500)) body.push(`tool_counted: ${id}`)
  }
  body.push('---', '')

  body.push(`# ${pageTitle || path.basename(session.cwd || 'unknown')}`, '')

  // A wiki page outlives the session that wrote it. Without this marker, a
  // stale page is indistinguishable from a current one and every new agent is
  // misled by it.
  // What this page is, said in the terms a reader will act on.
  //
  // "内容可能已过期，动手前请核对代码现状" was true and too weak: an agent answered a
  // question about the `--accent-text` token from this page with `#2f5bbd`, because that
  // is what a session decided to use - and the code holds `#1d5fb0`. The page recorded
  // a plan; the question was about a fact.
  //
  // So the warning says which questions this page answers. It is a map of decisions and
  // their reasoning, not a mirror of the code. Anything with a concrete value - a colour,
  // a version, a path - is what it was WHEN THE SESSION RAN, which may be a proposal.
  body.push(
    '> **来源**：本页由 rakko-memo 从历史会话压缩生成，与该项目所在 Harness 的原生记忆（`MEMORY.md`）无关。',
    '> ',
    '> 本页记的是**会话里讨论过、定过的**，不是代码现状。',
    '> 适合回答：这个项目在做什么、当时为什么这么定、卡在哪。',
    '> 不适合直接回答：某个值现在是多少（颜色、版本号、路径）——这类一律以代码为准，',
    '> 因为这里记的可能是"打算改成"，而代码里未必改了。',
    '> 每条决策标了原始轮次，可用 relay_archive 核对原话。',
    '',
  )
  if (priorText) {
    body.push(
      `> 摘要与未完成以最近的会话为准；「已定决策」跨会话累积，本页共合并 ${countSessions(priorText, session.id)} 个会话。`,
      '',
    )
  }

  if (session.cwd && !fs.existsSync(session.cwd)) {
    body.push('## ⚠ 工作目录已不存在', '')
    body.push(`\`${session.cwd}\` 当前不存在，页内描述的代码改动可能已丢失。`, '')
  }

  // The summary does not follow "most recent" - it follows "most substantial".
  //
  // Every other section is a merge: decisions accumulate, unfinished items are taken
  // from the newest. The summary cannot accumulate, but taking the newest one is
  // wrong in a way that is easy to miss. Measured on `rakko-agent`: 49 sessions, and
  // the one written last happened to be a session where the user typed
  // `只说两个字：你好`. The project page for a 49-session codebase ended up titled
  // after that, with a summary saying the instruction was unrelated to the project -
  // while the decisions beneath it were the real content.
  //
  // So a shorter summary does not replace a longer one. It describes less of the same
  // project, and there is no reading of "newer" that makes it the better description.
  // The summary comes from the largest session the page has seen, full stop.
  //
  // Length was the previous rule and it is not the same thing: a one-turn session
  // whose model output was a paragraph about that single instruction can be longer
  // than the compressed overview of a 400-turn one that landed as `parts`. Measured
  // on `rakko-agent`, that is exactly what happened - the page for 48 sessions was
  // summarised as "用户只发来一条指令：只回复两个字：你好".
  //
  // Turn count is the honest measure of "which session has more to say about this
  // project". It is not perfect - a long session can be off-topic too - but it cannot
  // be beaten by a greeting.
  // Same rule as the title, from the same decision. Equality keeps what is there: a
  // page that has been read should not change because an equal-sized session was
  // digested again.
  // An empty prior summary is not a decision to keep - it is a page written before
  // this rule existed, or by a path that could not fill it. Keeping it would make the
  // emptiness permanent: `page_turns` already equals the biggest session, so every
  // later write takes the `priorSummary` branch and finds nothing.
  //
  // Measured: rakko-agent's page held a 5,050-character summary, then a second pass
  // over the same project replaced it with 4 characters and could never recover.
  // A larger session decides. But when it does not - the page is already at that size
  // - the longer text wins regardless of who wrote it.
  //
  // Without the second rule, one short summary became permanent: `page_turns` already
  // equalled the biggest session, so every later write took the "keep what is there"
  // branch and found a 3-character summary it could never replace. Measured on
  // rakko-agent: a 5,050-character summary was replaced by 3 characters and stayed
  // that way through four re-runs.
  //
  // Length is not a measure of quality, but three characters is not a summary and
  // nine thousand is at least an attempt. The rule only moves the page toward more
  // text, never toward less.
  const kept = ours ? incoming || priorSummary : pickLonger(priorSummary, incoming)
  if (kept) {
    // Demoted, so the overview's own `## 目标` does not become a page section.
    //
    // This looked like an empty summary for a long time. The text was there - 9,032
    // characters - but it began with its own heading, so `## 摘要` was immediately
    // followed by `## 目标` and every reader, including me and every check I ran,
    // concluded the summary was blank. The overview IS the summary; its headings just
    // need to sit below the page's.
    body.push('## 摘要', '', demoteHeadings(kept), '')
  } else {
    body.push('## 目标', '', firstUserGoal(turns) || '（未识别）', '')
  }
  // Each decision carries its provenance, and a disagreement is shown rather than
  // resolved. The reader is an agent that will act on this; a page that picks one side
  // of a contradiction without saying so is a page that produces confident mistakes.
  const decisions = mergeDecisions(priorDecisions, extractDecisions(turns), {
    session: session.id,
    at: session.updatedAt ?? null,
  })
  if (decisions.length) {
    body.push('## 已定决策', '')
    if (decisions.some((d) => d.conflictsWith?.length)) {
      body.push('> 带 ⚠ 的条目与后来的会话不一致。两条都保留——哪条有效取决于现在的代码，', '> 用下面的轮次和会话号核对原文。', '')
    }
    for (const d of decisions) body.push(renderDecision(d))
    body.push('')
  }

  // Failures the session never recovered from.
  //
  // This used to be the first line of any error any tool returned, which produced a
  // section whose only entry on a 1,426-turn project was a raw JSON envelope:
  // `{"status":"error","success":false,"result":{"type":"execute_command_result",…`.
  // A reader cannot act on that, and it occupied the place where an answer should be.
  //
  // It is still here, but only for failures that say something: measured across every
  // session on this machine, 448 errors reduce to 23 that were never followed by the
  // same tool working, and most of those are permission prompts and harness transport
  // errors that occur in every project equally. Those are filtered, because a
  // "known problem of this project" that appears in every project's page is not one.
  const failures = lastingFailures(turns)
  if (failures.length) {
    body.push('## 已知问题', '')
    body.push('> 会话结束时仍未恢复的失败。不是模型对项目的判断——只在工具确实报了错、', '> 且同一工具之后再没成功过时记录。', '')
    for (const f of failures) body.push(`- ${f}`)
    body.push('')
  }

  const pending = extractPending(turns)
  if (pending.length) {
    body.push('## 未完成', '')
    for (const p of pending) body.push(`- ${p}`)
    body.push('')
  }

  // What this project was actually operated with.
  //
  // Every decision above is text the model wrote. This section is not text at all: it
  // is counted from the transcript, so it cannot be wrong in the way a summary can.
  // For `rakko-agent` it says `bash` 125 times, `edit` 10, `write` 2, `read` 1 - which
  // is the shape of the work, and nowhere else on the page says it.
  //
  // Measured across the project's sessions rather than the one being written, because
  // "which tools does this project use" is a question about the project. A session that
  // ran one `read` would otherwise speak for all 48.
  const toolUse = projectToolUse(priorText, turns, session.id)
  if (toolUse.total > 0) {
    body.push('## 用过的工具', '')
    body.push('从本项目的会话里数出来的，不是模型写的。', '')
    body.push('| 工具 | 次数 |', '| --- | --- |')
    // The key is normalised for counting; the label is for reading. `askuserquestion`
    // is how three spellings were folded together, and it is not how anyone writes the
    // tool's name.
    for (const [name, count] of toolUse.counts.slice(0, 12)) body.push(`| \`${toolLabel(name)}\` | ${count} |`)
    body.push('')
    // Counted from the page plus this session, like the table. Reporting only this
    // session's failures next to a table of the whole project's calls would read as a
    // rate, and would be the wrong one.
    if (toolUse.failures > 0) {
      body.push(`工具调用里失败 ${toolUse.failures} 次（累计 ${toolUse.results} 次结果）。`, '')
    }
  }

  body.push('## 最近对话', '')
  for (const line of recentDialogue(turns, 6)) body.push(`- **${line.role}**: ${line.text}`)
  body.push('')

  if (packet?.file) {
    body.push('## 存档', '', `完整交接包: \`${packet.file}\``, '')
  }

  // The project page is a summary of summaries, so it necessarily drops the
  // turn-level detail that made each session worth reading. Pointing at the
  // session pages is what makes that loss recoverable: without this list the
  // reader has no way to know the other sessions exist.
  if (sessionPages.length) {
    body.push('## 会话页', '')
    // Bounded, because 47 links is a second page of contents for a page that is
    // already long. The rest are named by count so nothing looks missing.
    const shownPages = sessionPages.slice(0, 12)
    body.push(
      `每个会话的压缩详情（总览 + 分段摘要，每段标注原始轮次）单独成页。` +
        `共 ${sessionPages.length} 个，下面按轮数列出前 ${shownPages.length} 个：`,
      '',
    )
    for (const page of shownPages) {
      const label = page.title ? `${page.key} — ${String(page.title).replace(/\s+/g, ' ').trim()}` : page.key
      body.push(`- [${label}](pages/${page.file}) · ${page.turns} 轮`)
    }
    if (sessionPages.length > shownPages.length) {
      // No path here: `renderProjectPage` does not know the config, and a wrong path
      // would send a reader somewhere that does not exist. The count is the useful part
      // - it says the list above is incomplete, which is the thing a reader must not be
      // misled about.
      body.push(`- 其余 ${sessionPages.length - shownPages.length} 个会话页没有列出（每个会话一个文件，按会话号命名）`)
    }
    body.push('')
  }

  const out = body.join('\n')
  return out
}

/**
 * Load the page this session should extend.
 *
 * Normally that is the file under the current slug. But the slug is derived from
 * the resolved project key, and the key changed when linked worktrees started
 * being normalised to their main repository. Pages written under the old scheme
 * would otherwise be orphaned: the project keeps its accumulated decisions in a
 * file nothing reads any more, and the next session starts an empty page beside
 * it.
 *
 * So when the current slug has no page, the project directory is scanned for one
 * whose `project:` field resolves to the same key. Adoption is decided from the
 * stored path rather than from the filename, because the filename is exactly
 * what changed.
 */
function readPreviousPage(projectsDir, projectFile, cwd) {
  try {
    return { text: fs.readFileSync(projectFile, 'utf8'), adoptedFrom: null }
  } catch {
    /* no page under the current slug; look for an older one */
  }

  const key = projectKey(cwd)
  if (!key || key === 'unknown') return { text: null, adoptedFrom: null }

  let entries = []
  try {
    entries = fs.readdirSync(projectsDir).filter((f) => f.endsWith('.md'))
  } catch {
    return { text: null, adoptedFrom: null }
  }

  for (const entry of entries) {
    const file = path.join(projectsDir, entry)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const stored = /^project:\s*(.+)$/m.exec(text)?.[1]?.trim()
    if (!stored || stored === 'unknown') continue
    // Compare through the same resolver, so a path that has since been moved
    // into a worktree still matches its old page.
    if (projectKey(stored) !== key) continue
    return { text, adoptedFrom: file, entry }
  }
  return { text: null, adoptedFrom: null }
}

/** Write the page, retiring an older file it was adopted from. */
function writePage(projectFile, page, previous) {
  fs.writeFileSync(projectFile, page, 'utf8')
  if (previous?.adoptedFrom && previous.adoptedFrom !== projectFile) {
    try {
      fs.rmSync(previous.adoptedFrom)
    } catch {
      /* leaving the old file is harmless: the new one wins on the next read */
    }
  }
}

/**
 * Merge decisions from a new session into the ones already on the page.
 *
 * Accumulation is the point. A project built across many sessions kept
 * forgetting: every handoff overwrote the whole page, so a decision made three
 * sessions ago vanished the moment another session touched the same directory.
 *
 * Incoming entries go first because they are the most recent statement, and a
 * later wording of the same decision replaces the earlier one. Deduplication
 * ignores whitespace and punctuation, so a comma difference does not create two
 * entries for one decision.
 */
/**
 * Merge the decisions this write found into the ones the page already carried.
 *
 * Two things changed here, and both are about the difference between a memory and a
 * transcript.
 *
 * First, every entry keeps where it came from: the session, the turn, and the time
 * the turn was written. A decision with no provenance is a claim the reader has to
 * accept on trust, and this page is read by agents that will act on it.
 *
 * Second, a contradiction across sessions is KEPT, both sides, marked. Within one
 * session the newer statement simply wins - that is a revision, and the older text is
 * noise. Across sessions it is not a revision but a disagreement, and silently
 * choosing one is how a page ends up confidently wrong. Measured on `rakko-agent`,
 * the accumulated decisions contradict each other in places; nothing on the page said
 * so.
 *
 * The mark is a warning line, not a deletion. A reader decides which side is current,
 * and a model that could decide became optional rather than load-bearing.
 */
function mergeDecisions(prior, incoming, source = {}) {
  const entries = []
  const add = (item, from) => {
    const text = typeof item === 'string' ? item : String(item?.text ?? '')
    const trimmed = text.trim()
    if (!trimmed) return
    entries.push({
      text: trimmed,
      key: decisionKey(trimmed),
      session: from?.session ?? null,
      turn: Number.isInteger(item?.turn) ? item.turn : null,
      at: from?.at ?? item?.at ?? null,
    })
  }

  // Prior entries first: they carry their own provenance in the page's markdown.
  for (const item of prior ?? []) add(item)
  for (const item of incoming ?? []) add(item, source)

  // Group by subject. Two entries on one subject with different text is a
  // disagreement; identical text is the same decision seen twice.
  const byKey = new Map()
  for (const entry of entries) {
    if (!byKey.has(entry.key)) byKey.set(entry.key, [])
    byKey.get(entry.key).push(entry)
  }

  const out = []
  for (const group of byKey.values()) {
    // Newest first, so the entry a reader should act on is at the top of the group.
    group.sort((a, b) => (timestampOf(b) ?? 0) - (timestampOf(a) ?? 0))
    const [lead, ...rest] = group
    const distinct = rest.filter((e) => e.text !== lead.text)
    if (distinct.length === 0) {
      out.push(lead)
      continue
    }
    // Keep both. `conflictsWith` names what disagrees so the page can say so.
    out.push({ ...lead, conflictsWith: distinct.map((e) => e.text) })
  }
  return out
}

/** Milliseconds for an entry's time, whichever shape it arrived in. */
function timestampOf(entry) {
  const at = entry?.at
  if (at === null || at === undefined) return null
  const n = typeof at === 'number' ? at : Date.parse(String(at))
  return Number.isFinite(n) ? n : null
}

/**
 * Does this decision name a value that can drift from the code?
 *
 * A colour, a version, a file path, a line count - finite things that a session can
 * propose and the code can ignore. "抽契约不抽代码" is a decision that stays true; "emoji
 * 色改成 #536dfe" is only true if someone changed it.
 *
 * Measured on `loop`: five decisions carry a hex colour, and the `--accent-text` one
 * says 亮 `#2f5bbd` / 暗 `#5b8cff` while the code has `#1d5fb0` / `#9cc4fa`. An agent read
 * the page and answered `#2f5bbd`, which is what somebody decided, not what is there.
 */
const CONCRETE_VALUE = [
  /#[0-9a-f]{3,8}\b/i,
  /\bv?\d+\.\d+(?:\.\d+)?\b/,
  /[A-Za-z]:\\|[A-Za-z]:\//,
  /\b\d[\d,]*\s*(?:处|条|轮|行|个|次)\b/,
]

function namesConcreteValue(text) {
  return CONCRETE_VALUE.some((re) => re.test(String(text ?? '')))
}

/** Render one decision with the provenance and any disagreement it carries. */
function renderDecision(entry) {
  const bits = []
  if (Number.isInteger(entry.turn)) bits.push(`第 ${entry.turn + 1} 轮`)
  if (entry.session) bits.push(`\`${String(entry.session).slice(0, 8)}\``)
  if (entry.at !== null && entry.at !== undefined) {
    const d = new Date(entry.at)
    if (!Number.isNaN(d.getTime())) bits.push(d.toISOString().slice(0, 10))
  }
  // A concrete value is marked as recorded, not as current. The distinction is the one
  // that produced a wrong answer: a reader has no way to tell "the session decided this"
  // from "the code does this" unless the page says which.
  const recorded = namesConcreteValue(entry.text) ? '记录值，非代码现状' : ''
  if (recorded) bits.push(recorded)
  const claim = `${entry.text}${bits.length ? `（${bits.join(' · ')}）` : ''}`
  if (!entry.conflictsWith?.length) return `- ${claim}`
  // The disagreement is rendered as its own indented line rather than folded into the
  // sentence: a reader skimming bullets must still see that this one is contested.
  const lines = [`- ${claim}`, `  ⚠ 与后来的一条冲突：${entry.conflictsWith[0].slice(0, 120)}`]
  for (const other of entry.conflictsWith.slice(1)) lines.push(`  ⚠ 另有冲突：${other.slice(0, 120)}`)
  return lines.join('\n')
}



/**
 * A one-line project name taken from the summary's opening sentence.
 *
 * The summary is markdown with its own headings; the useful part is the sentence after
 * the first "目标"/"Goal" heading, or the first real sentence when there is no heading.
 * Kept short: this is a table cell in INDEX.md and an H1 on the page, not a description.
 */
function projectNameFromSummary(summary) {
  const text = String(summary ?? '')
  if (!text.trim()) return null
  // Drop heading lines, then take the first substantial sentence.
  const body = text
    .split('\n')
    .filter((line) => !/^\s*#{1,6}\s/.test(line))
    .join('\n')
  const sentences = body
    .replace(/\s+/g, ' ')
    .split(/[。.!?！？]\s*/)
    .map((x) => x.trim())
    .filter(Boolean)
  const first = sentences.find((x) => x.length >= 8)
  if (!first) return null
  // A name, not a paragraph: the INDEX table has one column and the page has one line.
  return first.length > 42 ? `${first.slice(0, 42)}…` : first
}

/**
 * Which summary a project page should carry.
 *
 * Longer wins, because both describe the same project and the longer one speaks for
 * more of it. A tie goes to the incoming text, so a page being written for the first
 * time at that length still updates.
 */
function pickSummary(prior, incoming) {
  const a = String(prior ?? '').trim()
  const b = String(incoming ?? '').trim()
  if (!a) return b
  if (!b) return a
  return b.length >= a.length ? b : a
}

/**
 * Is this summary a stitched chunk list rather than a whole-session overview?
 *
 * `compressSession` writes two different things. An overview is the model's join of
 * every part: `## 目标 / ## 脉络 / ## 已定决策 / ## 未完成 / ## 应忽略的内容`. When the
 * overview step is skipped or fails, `flattenOverview` falls back to the parts, and a
 * part is `## 本段内容 / ## 决策 / ## 失误与返工 / ## 离题内容 / ## 产物` - repeated once
 * per chunk.
 *
 * The two are not interchangeable. Only the overview has `## 未完成`, which is one of
 * the four things this memory layer exists to answer. And a chunk list is always the
 * longer of the two - eleven parts of five sections beat one joined overview every
 * time - so any rule that compares length alone will keep the chunk list forever.
 */
function isChunkList(summary) {
  const text = String(summary ?? '')
  if (!text) return false
  const hasOverviewOnly = /^#{2,6}\s*(?:未完成|脉络)\s*$/m.test(text)
  const chunkSections = (text.match(/^#{2,6}\s*本段内容\s*$/gm) || []).length
  return !hasOverviewOnly && chunkSections > 0
}

/**
 * Which of two summaries a page should keep.
 *
 * A whole-session overview beats a chunk list regardless of length. This was measured
 * on `css-pilot-course-review`: three sessions had been digested, the page held 11,717
 * characters of stitched parts, and the incoming overview was 11,177 - so the longer
 * chunk list won, and the page's visible summary had no `## 未完成` section even though
 * the compression on disk had one, and the overview had one.
 *
 * Chunk lists also carry a specific defect the overview does not: the same five
 * headings appear ten or forty times in one page, so the section is unreadable as
 * prose and no heading in it is the page's answer to the question.
 *
 * Within the same kind, the longer wins, and a tie keeps the prior one so a page does
 * not churn when it is re-rendered from the same compression.
 */
function pickLonger(prior, incoming) {
  const a = String(prior ?? '').trim()
  const b = String(incoming ?? '').trim()
  if (!a) return b
  if (!b) return a
  const aChunks = isChunkList(a)
  const bChunks = isChunkList(b)
  if (aChunks !== bChunks) return aChunks ? b : a
  return b.length > a.length ? b : a
}



/**
 * A tool's name, spelled the way people write it.
 *
 * The counts are keyed on a normalised name so that `AskUserQuestion`, `ask_user_question`
 * and `askuserquestion` are one row. That normalisation is a counting device, not a
 * display name - `askuserquestion` is unreadable.
 */
const TOOL_LABELS = {
  askuserquestion: 'ask_user_question',
  toolsearch: 'tool_search',
}

function toolLabel(key) {
  return TOOL_LABELS[key] ?? key
}

/**
 * Tool use across everything this page knows: the counts already on the page, plus
 * this session.
 *
 * The table is re-derived from the page each time rather than stored as a running
 * total, so it cannot drift from what is displayed. The page is the record - the same
 * rule the decisions follow.
 */
function projectToolUse(priorText, turns, sessionId = null) {
  const counts = new Map()
  let results = 0
  let failures = 0
  const prior = String(priorText ?? '')
  // Tools are counted once per session.
  //
  // Without this the counts double on every run: the page already holds the table, the
  // session is read again, and both are added. Measured - a second `digest` turned
  // `bash` 1,292 into 2,584. The page records which sessions it has already counted, in
  // the front matter, because the page is the record.
  const counted = new Set(
    [...prior.matchAll(/^tool_counted:\s*(\S+)\s*$/gm)].map((m) => m[1]),
  )
  // Already counted: report the table as the page has it, and add nothing.
  if (sessionId && counted.has(sessionId)) {
    const counted2 = new Map()
    for (const line of prior.split('\n')) {
      const row = /^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|\s*$/.exec(line)
      if (row) {
        const name = row[1].toLowerCase().replace(/[_-]+/g, '')
        counted2.set(name, (counted2.get(name) || 0) + Number(row[2]))
      }
    }
    const fail = /工具调用里失败\s*(\d+)\s*次（累计\s*(\d+)\s*次结果）/.exec(prior)
    return {
      counts: [...counted2.entries()].sort((a, b) => b[1] - a[1]),
      total: [...counted2.values()].reduce((a, b) => a + b, 0),
      results: fail ? Number(fail[2]) : 0,
      failures: fail ? Number(fail[1]) : 0,
      alreadyCounted: true,
    }
  }
  // Prior counts come back out of the table the page already carries.
  for (const line of prior.split('\n')) {
    const row = /^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|\s*$/.exec(line)
    if (row) {
      const name = row[1].toLowerCase().replace(/[_-]+/g, '')
      counts.set(name, (counts.get(name) || 0) + Number(row[2]))
    }
  }
  // And the failure line, which is prose rather than a table row.
  const priorFail = /工具调用里失败\s*(\d+)\s*次（累计\s*(\d+)\s*次结果）/.exec(prior)
  if (priorFail) {
    failures += Number(priorFail[1])
    results += Number(priorFail[2])
  }
  for (const turn of turns ?? []) {
    for (const part of turn.parts ?? []) {
      if (part.kind === 'tool_call' && part.tool) {
        // Keyed by lower-case name, because the harnesses disagree about spelling the
        // same tool. Measured on `rakko-agent`: `bash` 1214 and `Bash` 78 were two rows,
        // as were `edit`/`Edit`, `write`/`Write` and `ask_user_question`/
        // `AskUserQuestion`. A table of twelve rows where eight are the same four tools
        // is not a description of how the project was worked on.
        // Case and separators both. `AskUserQuestion`, `ask_user_question` and
        // `askuserquestion` are one tool; a table that lists them separately says the
        // project used three things where it used one.
        const name = String(part.tool)
          .toLowerCase()
          .replace(/[_-]+/g, '')
        counts.set(name, (counts.get(name) || 0) + 1)
      }
      if (part.kind === 'tool_result') {
        results += 1
        if (part.error) failures += 1
      }
    }
  }
  return {
    counts: [...counts.entries()].sort((a, b) => b[1] - a[1]),
    total: [...counts.values()].reduce((a, b) => a + b, 0),
    results,
    failures,
  }
}

/** The prose of a `## title` section: everything until the next `##`. */
function readProseSection(markdown, title) {
  const lines = String(markdown ?? '').split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start === -1) return null
  const body = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break
    body.push(lines[i])
  }
  const text = body.join('\n').trim()
  return text || null
}

/** Pull the bullets of one `## title` section out of an existing page. */
/**
 * Every decision bullet on a page, wherever it sits.
 *
 * Two sources, deliberately in this order: the page's own section first, then the
 * summary's embedded list. Both are read by heading text rather than by level - the
 * summary's copy is a demoted heading and would otherwise be invisible to a rule about
 * decisions.
 */
function readDecisionBullets(markdown) {
  const own = readSection(markdown, '已定决策')
  const inSummary = readSectionAtAnyLevel(markdown, '已定决策').filter(
    (d) => !own.some((o) => o.text === d.text),
  )
  return [...own, ...inSummary]
}

/** Like readSection, but a heading of any level counts. */
function readSectionAtAnyLevel(markdown, title) {
  const lines = String(markdown ?? '').split('\n')
  const headings = []
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{2,6})\s+(.*)$/.exec(lines[i].trim())
    if (m) headings.push({ level: m[1].length, title: m[2].trim(), line: i })
  }
  const start = headings.findIndex((h) => h.title === title)
  if (start === -1) return []
  const { level, line } = headings[start]
  const out = []
  for (let i = line + 1; i < lines.length; i += 1) {
    const m = /^(#{2,6})\s+/.exec(lines[i].trim())
    if (m && m[1].length <= level) break
    const bullet = /^\s*[-*]\s+(.*)$/.exec(lines[i])
    if (!bullet) continue
    const raw = bullet[1].trim()
    // Strip a trailing provenance parenthetical only when it looks like one - a decision
    // may legitimately end in a note, and dropping it loses the claim.
    const meta = /（([^）]*(?:第\s*\d+\s*轮|\d{4}-\d{2}-\d{2})[^）]*)）\s*$/.exec(raw)
    const text = meta ? raw.slice(0, meta.index).trim() : raw
    const parts = meta ? meta[1].split('·').map((x) => x.trim()) : []
    const turnMatch = parts.map((x) => /^第\s*(\d+)\s*轮$/.exec(x)).find(Boolean)
    const sessionMatch = parts.map((x) => /^`([^`]+)`$/.exec(x)).find(Boolean)
    const dateMatch = parts.map((x) => /^\d{4}-\d{2}-\d{2}$/.exec(x)).find(Boolean)
    out.push({
      text,
      turn: turnMatch ? Number(turnMatch[1]) - 1 : null,
      session: sessionMatch ? sessionMatch[1] : null,
      at: dateMatch ? Date.parse(dateMatch[0]) : null,
    })
  }
  return out
}

function readSection(markdown, title) {
  const lines = String(markdown ?? '').split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start === -1) return []
  const out = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) break
    const bullet = /^\s*[-*]\s+(.*)$/.exec(lines[i])
    if (!bullet) continue
    // The provenance is written into the line as `（第 N 轮 · <session> · <date>）`.
    // It is parsed back out rather than re-derived: the page is the record, and a
    // second source for "where did this come from" would let the two disagree.
    const raw = bullet[1].trim()
    const meta = /（([^）]*)）\s*$/.exec(raw)
    const text = meta ? raw.slice(0, meta.index).trim() : raw
    const parts = meta ? meta[1].split('·').map((x) => x.trim()) : []
    const turnMatch = parts.map((x) => /^第\s*(\d+)\s*轮$/.exec(x)).find(Boolean)
    const sessionMatch = parts.map((x) => /^`([^`]+)`$/.exec(x)).find(Boolean)
    const dateMatch = parts.map((x) => /^\d{4}-\d{2}-\d{2}$/.exec(x)).find(Boolean)
    out.push({
      text,
      turn: turnMatch ? Number(turnMatch[1]) - 1 : null,
      session: sessionMatch ? sessionMatch[1] : null,
      at: dateMatch ? Date.parse(dateMatch[0]) : null,
    })
  }
  return out
}

/** How many distinct sessions a page represents. */
function countSessions(markdown, sessionId) {
  const ids = new Set()
  for (const line of String(markdown ?? '').split('\n')) {
    const m = /^source_session:\s*(\S+)/.exec(line)
    if (m) ids.add(m[1])
    const e = /^earlier_session:\s*(\S+)/.exec(line)
    if (e) ids.add(e[1])
  }
  if (sessionId) ids.add(sessionId)
  return ids.size
}

function firstUserGoal(turns) {
  for (const turn of turns) {
    if (turn.role !== 'user') continue
    const text = turn.parts.filter((p) => p.kind === 'user').map((p) => p.text).join(' ').trim()
    // A pasted-in mangled packet is not a goal. Recording it as one would put
    // mojibake at the top of the page, where it is most visible.
    if (!text || isMojibake(text)) continue
    return truncate(text, 400)
  }
  return null
}

/**
 * Pull out statements that look like decisions.
 *
 * Real agent output records its choices as structure, not as sentences: a
 * "## 技术选型" section, or a bold label followed by its value. Those are
 * reliable signals. Sentence patterns like "I will use X" are not - they match
 * scratchpad narration constantly.
 *
 * A page full of false "decisions" is worse than a page with none, because the
 * next agent stops trusting the whole page. So this reads structure first and
 * accepts almost nothing else.
 */
function extractDecisions(turns, limit = 10) {
  // Newest first, so that when a plan is revised the surviving choice is the
  // last one stated. Walking backwards and stopping at the first hit keeps a
  // superseded "NativeWind v5" out of a page whose plan was rewritten to v4.
  const out = []
  const seen = new Set()
  for (let i = turns.length - 1; i >= 0 && out.length < limit; i--) {
    // Reasoning is a scratchpad: it says "let me try X" far more often than it
    // records a choice that survived.
    for (const part of turns[i].parts) {
      if (part.kind !== 'assistant') continue
      const text = part.text || ''
      const candidates = [...fromPlanSections(text), ...fromBoldLabels(text)]
      for (const item of candidates) {
        if (!item || seen.has(item)) continue
        const key = decisionKey(item)
        // A revised decision contradicts an earlier one on the same subject.
        // The newer statement wins outright, rather than both being listed.
        const clash = out.findIndex((existing) => decisionKey(existing.text) === key)
        if (clash !== -1) continue
        seen.add(item)
        // The turn and time travel with the text, because a claim without them
        // cannot be checked. `#216 said this` is verifiable; the sentence alone is
        // something a reader has to take on trust.
        out.push({ text: item, turn: i, at: turns[i]?.at ?? null })
        if (out.length >= limit) return out
      }
    }
  }
  return out
}

/**
 * Group decisions by what they are about, so a revision replaces its earlier
 * version instead of sitting next to it.
 *
 * "NativeWind v4" and "NativeWind v5" share the subject "nativewind", so the
 * second one to appear is recognised as a revision of the first.
 */
function decisionKey(text) {
  const lowered = text.toLowerCase()
  // The subject is the labelled field when there is one. Two bullets under
  // "技术选型" that name different fields ("UI 库" and "打包") are different
  // decisions even when both mention the same technology, so the label has to
  // be considered before the technology name.
  const label = text.match(/^([^:：]{2,30})[:：]/)
  const field = label ? label[1].trim().toLowerCase() : null

  const named = lowered.match(
    /\b(expo(?:-router|-sdk)?|nativewind|tailwind|electron-builder|electron|react-native|react|next\.?js|vite|webpack|rollup|esbuild|typescript|sqlite|zustand|redux|redux-toolkit|tamagui|gluestack|paper|unistyles)\b/,
  )
  const tech = named ? named[1].replace(/[.-]/g, '') : null

  // The label alone identifies the subject.
  //
  // `数据库|sqlite` and `field:数据库` used to be different keys, because `sqlite` is
  // in the technology list and `postgres` is not. The result: "数据库：用 SQLite" and
  // "数据库：改用 Postgres" were filed as two unrelated decisions instead of one
  // decision that changed - which is exactly the disagreement a memory layer has to
  // surface. Adding every technology to the list would not fix it; the next one would
  // be missing too.
  if (field) return `field:${field}`
  if (tech) return `tech:${tech}`
  return text.toLowerCase().slice(0, 24)
}

/** Headings whose sections are choices by construction. */
const DECISION_HEADINGS =
  /技术选型|选型|方案|决定|决策|计划|architecture|tech stack|choices|decisions|approach|design|plan/i

/**
 * Bullets under a decision-ish heading, e.g.
 *   ## 技术选型
 *   - **UI 库**: NativeWind v4
 */
function fromPlanSections(text) {
  const out = []
  const lines = text.split('\n')
  let inSection = false
  for (const line of lines) {
    const heading = line.match(/^#{1,6}\s+(.+)$/)
    if (heading) {
      inSection = DECISION_HEADINGS.test(heading[1])
      continue
    }
    if (!inSection) continue
    const bullet = line.match(/^\s*[-*]\s+(.+)$/)
    if (!bullet) continue
    const item = cleanFragment(bullet[1].replace(/\*\*/g, ''))
    if (item) out.push(item)
  }
  return out
}

/**
 * Bold label followed by a value: "- **UI 库**: NativeWind v4".
 *
 * Only accepts a label that names a choice. A bold label alone is not enough,
 * because agents bold whatever they feel like.
 */
function fromBoldLabels(text) {
  const out = []
  const re = /^\s*[-*]?\s*\*\*([^*]{2,30})\*\*\s*[:：]\s*(.{4,})$/gm
  for (const m of text.matchAll(re)) {
    const label = m[1].trim()
    if (!/(?:库|框架|版本|工具|方案|语言|打包|构建|平台|目标|渲染|路由|状态|样式|UI|lib|library|framework|version|tool|bundler|platform|target|router|styling|state)/i.test(label)) continue
    const item = cleanFragment(`${label}: ${m[2].replace(/\*\*/g, '')}`)
    if (item) out.push(item)
  }
  return out
}

/**
 * Reject text that is a fragment of a larger sentence rather than a statement.
 *
 * The failure mode this guards against is visible in a real session: matching
 * "the full paths. Let me run create-expo-app" or "s first" as a decision.
 */
function cleanFragment(raw) {
  let text = String(raw ?? '').trim()
  text = text.replace(/^[-*>\s]+/, '').replace(/[。.;,，、]+\s*$/, '').trim()
  if (text.length < 8) return null

  // The length gate exists to reject fragments like "s first". It has to work
  // for languages that do not put spaces between words: counting whitespace
  // tokens rejected almost every Chinese decision ("桌面壳使用 Electron" is two
  // tokens and was dropped), which silently emptied the section for exactly the
  // sessions that need it.
  const labelled = text.match(/^([^:：]{2,30})[:：]\s*(.+)$/)
  const subject = labelled ? labelled[2].trim() : text
  if (!hasEnoughSubstance(subject, { strict: !labelled })) return null

  // A fragment usually starts lowercase or with a dangling word.
  if (/^[a-z]/.test(text) && !/^(?:expo|react|nativewind|node|sqlite|electron|typescript|next|vite|tailwind)\b/i.test(text)) return null
  if (/\b(?:let me|let'?s|i need to|i should|i'?ll try|trying to|maybe|probably)\b/i.test(text)) return null
  if (/\b(?:the|a|an|to|of|and|or|for|with|in|on|that|which|this)\s*$/i.test(text)) return null
  return truncate(text, 200)
}

/**
 * Does a fragment carry enough content to be a decision?
 *
 * Counts Latin words and CJK characters separately, because one Chinese
 * character carries roughly a word's worth of meaning. The thresholds are set
 * so real statements pass and dangling fragments ("s first", "好的") do not.
 */
function hasEnoughSubstance(subject, { strict }) {
  const cjk = (subject.match(/[\u4e00-\u9fff]/gu) || []).length
  const words = subject
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]{2,}/u.test(w) && !/[\u4e00-\u9fff]/u.test(w)).length

  // Four Chinese characters is a complete short decision ("数据库使用 SQLite"
  // is five); two is filler like "好的". Six Latin letters is not a decision, so
  // the two counts cannot share one threshold.
  const cjkMinimum = strict ? 4 : 2
  const wordMinimum = strict ? 3 : 1
  return cjk >= cjkMinimum || words >= wordMinimum
}


/** The last few prose turns, skipping pure tool output and mangled text. */
function recentDialogue(turns, limit = 6) {
  const out = []
  for (let i = turns.length - 1; i >= 0 && out.length < limit; i--) {
    const turn = turns[i]
    const prose = turn.parts
      .filter((p) => p.kind === 'user' || p.kind === 'assistant')
      .map((p) => p.text)
      .join(' ')
      .trim()
    if (!prose) continue
    // A handoff packet pasted after its encoding was mangled lives in the
    // transcript as mojibake. Quoting it here would hand the damage to every
    // agent that reads the page.
    if (isMojibake(prose)) continue
    out.push({ role: turn.role, text: truncate(prose, 240) })
  }
  return out.reverse()
}

/**
 * Things the conversation says are not done yet.
 *
 * Like extractDecisions this is a heuristic. A missed item is a nuisance; a
 * page full of false "TODO"s is worse, because then the whole page is ignored.
 */
function extractPending(turns, limit = 8) {
  const out = []
  const patterns = [
    /(?:TODO|待办|未完成|下一步|还需要|尚未|还没)\s*[:：]\s*(.{6,})/i,
    /(?:still need to|next step is|remaining work|left to do|not yet done)\s*:?\s+(.{6,})/i,
  ]
  for (let i = turns.length - 1; i >= 0 && out.length < limit; i--) {
    for (const part of turns[i].parts) {
      // Reasoning describes intentions that were usually already carried out.
      if (part.kind !== 'assistant') continue
      for (const line of (part.text || '').split('\n')) {
        for (const re of patterns) {
          const m = line.match(re)
          if (!m || !m[1]) continue
          const text = cleanFragment(m[1])
          if (text && !out.includes(text)) out.push(text)
        }
      }
    }
  }
  return out
}

function truncate(text, max) {
  const t = String(text ?? '').trim()
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`
}

/**
 * Write the wiki: INDEX.md, a project page, and an archived session file.
 *
 * Returns what was written plus a redaction report, so the caller can tell the
 * user how many secrets were stripped rather than hiding it.
 */
export function writeWiki({ session, turns, summary, packet, config, compression = null }) {
  const root = wikiRoot(config)
  const slug = projectSlug(session.cwd)

  const projectsDir = path.join(root, 'projects')
  const sessionsDir = path.join(root, 'sessions')
  fs.mkdirSync(projectsDir, { recursive: true })
  fs.mkdirSync(sessionsDir, { recursive: true })

  const hits = []

  // Redact everything on the way out. Doing it here, at the single place where
  // bytes reach the disk, is what makes "the wiki never contains a credential"
  // a property of the code rather than a property of the input.
  const safeTurns = turns.map((turn) => ({
    ...turn,
    error: turn.error ? redactDeep(turn.error, hits) : turn.error,
    parts: turn.parts.map((part) => ({
      ...part,
      text: part.text ? redactDeep(part.text, hits) : part.text,
      input: part.input ? redactDeep(part.input, hits) : part.input,
    })),
  }))

  const safeSummary = summary ? redactDeep(summary, hits).valueOf() : null

  // Read the page that is already there. It is the accumulated record, and the
  // only honest source for decisions made by earlier sessions.
  const projectFile = path.join(projectsDir, `${slug}.md`)
  const previous = readPreviousPage(projectsDir, projectFile, session.cwd)

  // Session pages: one per session, rendered from the compression layers.
  //
  // Written here, before the project page, because the project page links to
  // them and a link to a file that is not there is worse than no link.
  let sessionPage = null
  if (compression) {
    sessionPage = writeSessionPage(config, {
      session,
      compressed: compression,
      archive: { turns: turns.length },
    })
  }

  // The project page lists every session page for this project, not only the one
  // being written now. Accumulation is the point: a reader should see the other
  // sessions even though this handoff is about one of them.
  const sessionPages = listSessionPagesForProject(config, session.cwd, session)

  let sessionFile = null
  if (packet?.markdown) {
    const { text } = redact(packet.markdown)
    sessionFile = path.join(sessionsDir, `${slug}_${session.harness}_${safeId(session.id)}.md`)
    fs.writeFileSync(sessionFile, text, 'utf8')
  }

  const page = renderProjectPage({
    session,
    turns: safeTurns,
    summary: safeSummary,
    packet: sessionFile ? { ...packet, file: sessionFile } : packet,
    previous,
    sessionPages,
  })
  // The page is written under the current slug. If an older page was adopted
  // from a previous naming scheme, remove it so the project does not appear
  // twice - once with the history and once empty.
  writePage(projectFile, page, previous)

  const indexFile = writeIndex(root)

  return {
    root,
    projectFile,
    sessionFile,
    sessionPage: sessionPage?.file ?? null,
    indexFile,
    redactions: hitCount(hits),
    redactedKinds: [...new Set(hits.map((h) => h.name))],
  }
}

/**
 * Session pages whose front matter names this project, newest first.
 *
 * Read from the files rather than from a side index for the same reason the rest
 * of the wiki does: a page deleted by hand must disappear from the list, and a
 * list that disagrees with the files is how a reader gets sent to nothing.
 */

/** The grouping key for a path, matching `src/projects.js`. */
function groupKeyOf(cwd) {
  if (!cwd) return 'unknown'
  return isAddressPath(cwd) ? 'unknown' : projectKey(cwd)
}

function listSessionPagesForProject(config, cwd, session) {
  const dir = sessionPageDir(config)
  let entries = []
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }
  // Grouped the same way the session list groups: an address path is not a project,
  // so every session under a dialogue UUID belongs to the one group that has no
  // project.
  //
  // Before this, `projectKey(cwd)` was compared to `projectKey(stored)`, and for an
  // address path both resolved to that session's own directory - so a page listing
  // "this project's sessions" listed exactly one, every time. Measured: five sessions
  // digested into the same group, and the project page reported `sessions_merged: 3`
  // for a run that had written five.
  const wanted = groupKeyOf(cwd)
  const out = []
  for (const entry of entries) {
    const file = path.join(dir, entry)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const stored = /^project:\s*(.+)$/m.exec(text)?.[1]?.trim()
    const harness = /^harness:\s*(.+)$/m.exec(text)?.[1]?.trim()
    const id = /^session:\s*(.+)$/m.exec(text)?.[1]?.trim()
    // Stripped the same way the "related sessions" list does it: a title that is
    // the session's first line carries a "… (+9189 chars)" tail, which reads as
    // part of the name and tells the reader nothing.
    const title = cleanRelatedTitle(/^title:\s*(.+)$/m.exec(text)?.[1]?.trim()?.replace(/^"|"$/g, '') ?? null)
    // A page with no project field cannot be attributed, so it is left out
    // rather than guessed into this project.
    if (!stored || !wanted || groupKeyOf(stored) !== wanted) continue
    out.push({
      file: entry,
      key: `${harness ?? '?'}:${id ?? '?'}`,
      title,
      // How big the session was. A list of 47 links with nothing but titles is not a
      // list a reader can choose from: on `rakko-agent`, the titles include
      // `只说两个字：你好` and `ww` beside sessions that ran 13,135 turns.
      turns: Number(/^turns:\s*(\d+)$/m.exec(text)?.[1]) || 0,
      // The session being written now sorts first: this page is about it.
      current: harness === session.harness && id === session.id,
    })
  }
  // Largest first, and the current one ahead of that. Size is the only thing here
  // that corresponds to "which of these is worth reading", because titles are often
  // the user's first sentence and say nothing about what the session turned out to be.
  out.sort((a, b) => Number(b.current) - Number(a.current) || b.turns - a.turns)
  return out
}

function safeId(id) {
  return String(id).replace(/[^\w.-]/g, '_').slice(0, 48)
}

/**
 * Rebuild INDEX.md from the project pages on disk.
 *
 * Rebuilt rather than appended, so a deleted or renamed page cannot leave a
 * dangling entry behind.
 */
export function writeIndex(root) {
  const projectsDir = path.join(root, 'projects')
  const indexFile = path.join(root, 'INDEX.md')

  const entries = []
  if (fs.existsSync(projectsDir)) {
    for (const name of fs.readdirSync(projectsDir).filter((f) => f.endsWith('.md')).sort()) {
      const file = path.join(projectsDir, name)
      let text = ''
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      const meta = parseFrontMatter(text)
      const title = (text.match(/^# (.+)$/m) || [])[1] || name
      let stat
      try {
        stat = fs.statSync(file)
      } catch {
        continue
      }
      entries.push({
        slug: name.replace(/\.md$/, ''),
        title,
        project: meta.project || 'unknown',
        updated: meta.updated || stat.mtime.toISOString(),
        source: meta.source_harness || 'unknown',
        missing: !meta.project || meta.project === 'unknown' ? false : !fs.existsSync(meta.project),
      })
    }
  }

  entries.sort((a, b) => b.updated.localeCompare(a.updated))

  const body = []
  body.push('---')
  body.push(`generated: ${new Date().toISOString()}`)
  body.push(`projects: ${entries.length}`)
  body.push('---', '')
  body.push('# rakko-memo wiki', '')
  body.push('跨会话、跨 Agent Harness 的项目索引。先读本页，再按需读取具体项目页。', '')
  body.push(
    '> 各项目页记的是会话里讨论过、定过的，不是代码现状。',
    '> 问"这个项目在做什么"看这里；问"某个值现在是多少"要读代码。',
    '',
  )

  if (!entries.length) {
    body.push('（暂无项目页）', '')
  } else {
    body.push('| 项目 | 标题 | 来源 | 更新 | 项目页 |')
    body.push('|---|---|---|---|---|')
    for (const e of entries) {
      const flag = e.missing ? ' ⚠目录不存在' : ''
      body.push(
        `| \`${e.project}\`${flag} | ${e.title.replace(/\|/g, '\\|')} | ${e.source} | ${e.updated.slice(0, 10)} | [${e.slug}](projects/${e.slug}.md) |`,
      )
    }
    body.push('')
  }

  fs.writeFileSync(indexFile, body.join('\n'), 'utf8')
  return indexFile
}

function parseFrontMatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---/)
  const meta = {}
  if (!match) return meta
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':')
    if (idx === -1) continue
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  return meta
}

/** Read the wiki index, for the UI and the CLI. */
export function readWiki(config) {
  const root = wikiRoot(config)
  const indexFile = path.join(root, 'INDEX.md')
  const projectsDir = path.join(root, 'projects')
  let index = null
  if (fs.existsSync(indexFile)) {
    try {
      index = fs.readFileSync(indexFile, 'utf8')
    } catch {
      index = null
    }
  }
  let projects = []
  if (fs.existsSync(projectsDir)) {
    projects = fs
      .readdirSync(projectsDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const file = path.join(projectsDir, f)
        let stat
        try {
          stat = fs.statSync(file)
        } catch {
          return null
        }
        return { slug: f.replace(/\.md$/, ''), file, updatedAt: stat.mtime.toISOString() }
      })
      .filter(Boolean)
  }
  return { root, indexFile, index, projects }
}

/**
 * Project-level facts from a page, in the shape the mind map wants.
 *
 * The page is the record, so this parses the rendered markdown rather than a
 * side store - the same rule the merge logic follows. A page edited by hand
 * therefore reads correctly here too.
 *
 * Returns null when the project has no page: an absent wiki is not an empty
 * wiki, and drawing an empty branch would suggest the project has no history.
 */
export function projectFacts(cwd, config) {
  if (!cwd) return null
  const file = path.join(wikiRoot(config), 'projects', `${projectSlug(cwd)}.md`)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }

  const decisions = readSection(text, '已定决策')
  const pending = readSection(text, '未完成')
  const stored = /^project:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? null
  const merged = /^sessions_merged:\s*(\d+)$/m.exec(text)?.[1]
  const updated = /^updated:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? null

  return {
    file,
    cwd: stored,
    decisions,
    pending,
    sessions: merged ? Number(merged) : 1,
    updatedAt: updated,
    // The page carries its own warning; the map repeats it rather than
    // presenting accumulated facts as current ones.
    stale: /可能已过期/.test(text),
    cwdMissing: /工作目录已不存在/.test(text),
  }
}

// Selections can span sessions and must never replace a whole packet.
export function writeSelection(config, markdown) {
  const dir = path.join(wikiRoot(config), 'selections')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, randomUUID() + '.md')
  fs.writeFileSync(file, redact(markdown).text, 'utf8')
  return file
}
