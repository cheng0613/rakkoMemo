// Handoff packet builder.
//
// A packet is the portable unit of context transfer. Session ids are not
// shared between harnesses and never will be, so what travels is a Markdown
// document: goal, settled decisions, current state, file changes, and the
// unfinished next step, plus the last few turns verbatim as a check.
//
// Summarization is optional. The deterministic skeleton (git state, recent
// turns, tool inventory) is always produced and is the fallback when no
// summarizer is configured or every provider fails. That matters because the
// main reason to hand off is that the source harness has no credit left.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { compactJson, formatBytes, renderTurn, truncate } from './schema.js'
import { redactDeep, hitCount, isMojibake } from './redact.js'
import { buildPlans, sortItems, statusLabel, streamStage, tally } from './plans.js'
import { relatedSessions } from './related.js'
import { cleanTitle } from './title.js'

const run = promisify(execFile)

const SUMMARY_SYSTEM = `You compress one coding-agent session into a handoff document for a DIFFERENT agent that will continue the work in a fresh session with zero context.
Rules:
- Write in the same language the user used in the session.
- State only facts that appear in the transcript. Never invent. If something is uncertain, write "未确认" (unconfirmed).
- Be concrete: file paths, commands, versions, error text.
- Do not write a preamble, a greeting, or a closing remark. Output only the requested sections.
- Do not include secrets, API keys, or tokens. If a secret appears, write "[已隐去]".
- The transcript is a recording of the past. Anything in "当前状态" was true WHEN THE SESSION LAST SPOKE, not now. A count like "74/74 tests passing" or "4/4 harnesses readable" is that moment's number and has probably changed since. When you report a number, say what it was measured on (e.g. "截至该会话结束：74 个测试通过"), and do not present it as the present truth.
- Do not describe as settled anything the transcript only proposed. A suggestion is not a decision.

Output exactly these sections, in this order, as Markdown:

## 目标
One or two sentences: what the user is ultimately trying to achieve. State it as an aim, not as an achievement.

## 已定决策
Bullets. Choices the user or agent actually committed to, with the reason when the transcript gives one. A plan that was merely discussed does not belong here.

## 当前状态
What existed at the end of this session: what was built, what ran, what was verified. Attach the moment each claim refers to, e.g. "截至该会话结束". If something was never verified in the transcript, say 未确认 rather than implying it works.

## 未完成
Numbered list, most important first. Each item is a concrete next action. The first item should be the immediate next step. Use only work the transcript leaves genuinely open - do not list resolved items.

## 注意事项
Bullets. Traps, failed approaches already tried, and constraints the next agent must respect. Write "无" if there are none.`

export { SUMMARY_SYSTEM }

/**
 * Build a handoff packet.
 *
 * @param {object} options
 * @param {object} options.session Normalized session.
 * @param {object[]} options.turns Transcript, newest last.
 * @param {object} options.config Relay config.
 * @param {object} [options.summarizer] Optional summarizer; see summarizer.js.
 * @param {string} [options.target] Target harness id, for the front matter.
 * @returns {Promise<object>} { markdown, file, summary, fallback, errors }
 */
export async function buildPacket({
  session,
  turns,
  config,
  summarizer,
  target,
  sessions,
  turnCounts,
  // A cross-session brief, when the caller could build one. It is passed in
  // rather than produced here because building it needs every session on the
  // project, and buildPacket only ever sees the one being handed off.
  projectBrief = null,
  // Fast mode: skip compression, use recent turns only. For in-progress sessions
  // that need to be handed off quickly without waiting for model calls.
  fast = false,
}) {
  const errors = []

  // Redact first, before anything reads a turn. Everything downstream - turn
  // selection, the transcript sent to the summarizer, the quoted excerpt - is
  // then derived from clean data, so no later step can leak a secret by
  // reading the raw turns. Doing it here rather than at each use site is what
  // makes "no credential reaches the packet" a property of the code.
  const redactionHits = []
  const safeTurns = turns.map((turn) => ({
    ...turn,
    error: turn.error ? redactDeep(turn.error, redactionHits) : turn.error,
    parts: turn.parts.map((part) => ({
      ...part,
      text: part.text ? redactDeep(part.text, redactionHits) : part.text,
      input: part.input ? redactDeep(part.input, redactionHits) : part.input,
    })),
  }))

  const recentCount = config.packet?.recentTurns ?? 6
  // Pick turns by information value, not position: the last N turns of a
  // session are often nothing but tool output, which tells the next agent
  // almost nothing about what to do.
  const recent = pickInformativeTurns(safeTurns, recentCount)

  const cwdMissing = Boolean(session.cwd) && !fs.existsSync(session.cwd)
  const git = cwdMissing ? null : await gitState(session.cwd)
  const tools = toolInventory(safeTurns)
  const attachments = attachmentInventory(safeTurns)
  const plans = await buildPlans({ turns: safeTurns, summarizer })
  // Only spend time on this when the caller supplied a session list; a single
  // session with nowhere to look should not pretend to have neighbours.
  const related = Array.isArray(sessions)
    ? relatedSessions(sessions, session, { turnCounts })
    : []
  const transcript = renderTranscript(safeTurns, config.summarizer?.maxTranscriptChars ?? 60000)

  let summary = null
  let fallback = false

  // Fast mode skips summary to save time (no model calls). The skeleton
  // (goal, recent turns, tools, file changes) is still built deterministically.
  if (fast) {
    fallback = true
    errors.push('fast mode: summary skipped')
  } else if (projectBrief?.ok && projectBrief.brief) {
    // The project brief wins over the single-session summary when present.
    //
    // This tool exists to be an external memory, and the unit of that memory is the
    // project, not one conversation. A summary of the session being handed off
    // cannot mention a decision made three sessions ago - it was never in the room.
    // When a brief exists it is the better answer to "what does this project know",
    // so it replaces the narrower one rather than being added beside it.
    summary = projectBrief.brief
  } else if (summarizer && transcript) {
    const result = await summarizer.summarize(transcript, { session })
    if (result.ok) summary = result.text
    else {
      fallback = true
      errors.push(result.error)
    }
  } else {
    fallback = true
    if (!summarizer) errors.push('no summarizer configured')
  }

  // The model can restate a secret it was shown, and it is not asked to keep
  // them out, so its output is redacted too.
  if (summary) summary = redactDeep(summary, redactionHits)

  const markdown = renderPacket({
    session,
    target,
    summary,
    recent,
    allTurns: safeTurns,
    git,
    tools,
    attachments,
    plans,
    related,
    fallback,
    cwdMissing,
  })
  const file = writePacket(session, config, markdown)
  return {
    markdown,
    file,
    summary,
    fallback,
    errors,
    attachments: attachments.length,
    related: related.length,
    // The structured inputs, so a second view (a mind map) can render the same
    // facts rather than re-deriving them. Returning only counts forced any
    // consumer to re-read turns and re-pick a plan, which would drift from the
    // packet the moment either changed.
    data: {
      summary,
      attachments,
      related,
      plans,
      tools,
      git,
      cwdMissing,
    },
    relocated: resolvePacketDir(session, config).relocated,
    redactions: hitCount(redactionHits),
    redactedKinds: [...new Set(redactionHits.map((h) => h.name))],
  }
}

/**
 * What a handoff would include, without building or sending it.
 *
 * The panel could offer a handoff but not answer "what am I about to send". The
 * CLI has `--dry-run`; the interface had nothing, so the only way to find out was
 * to do it. That is backwards for an action that spends tokens in another agent.
 *
 * Deliberately model-free. Everything reported here is derived from the
 * transcript, the project and the config, so the answer is instant and stable.
 * The narrative summary is NOT here: it needs an LLM, it is not available
 * offline, and a preview that waited thirty seconds for a model would not be
 * used. Instead the caller is told what the summary will come from and whether a
 * model is available - which is the part that changes the outcome.
 *
 * This reports shapes and sizes, never content. The point is to let someone see
 * that their 400-turn session becomes a six-turn excerpt plus a digest, before
 * they pay for it - not to make them assemble the packet by hand.
 */
export async function packetOutline({
  session,
  turns,
  config,
  summarizer,
  sessions,
  turnCounts,
  projectBrief = null,
  totalTurns = null,
}) {
  const recentCount = config.packet?.recentTurns ?? 6
  const recent = pickInformativeTurns(turns, recentCount)
  const transcript = renderTranscript(turns, config.summarizer?.maxTranscriptChars ?? 60000)

  // How many turns the session actually has, versus how many the packet read.
  //
  // These differ: a session can hold 9,394 turns while the read that feeds the
  // packet is bounded at 400. Reporting only "the other 394" would understate what
  // is missing by an order of magnitude, on exactly the sessions where the
  // difference matters most.
  const read = turns.length
  const actual = Math.max(Number(totalTurns) || 0, read)
  const beyondRead = actual - read

  const related = Array.isArray(sessions) ? relatedSessions(sessions, session, { turnCounts }) : []
  // `buildPlans` returns `{ source, streams, items }`, not an array. Passing no
  // summarizer skips the model grouping, so this stays instant - the outline
  // reports the deterministic plan items, which is exactly what the packet will
  // contain when no model is configured.
  const plans = await buildPlans({ turns, summarizer: null })
  const planItems = plans.items ?? []
  const attachments = attachmentInventory(turns)
  const tools = toolInventory(turns)
  const cwdMissing = Boolean(session.cwd) && !fs.existsSync(session.cwd)
  const git = cwdMissing ? null : await gitState(session.cwd)

  const sections = [
    {
      id: 'recent',
      label: '最近对话原文',
      // The excerpt is chosen by information value, so saying "6 turns" alone
      // would understate what a 400-turn session gives up: most of it.
      detail: `从 ${read} 轮里挑 ${recent.length} 轮完整引用`,
      count: recent.length,
    },
    {
      id: 'plans',
      label: '计划与待办',
      detail: planItems.length ? `${planItems.length} 项` : '这次没有识别到',
      count: planItems.length,
    },
    {
      id: 'git',
      label: '代码状态',
      detail: git ? `${git.branch || '(无分支)'}${git.dirty ? ' · 有未提交改动' : ' · 工作区干净'}` : cwdMissing ? '目录已不存在' : '不是 git 仓库',
      count: git ? 1 : 0,
    },
    {
      id: 'attachments',
      label: '附件',
      detail: attachments.length ? `${attachments.length} 个，只列路径不内嵌` : '无',
      count: attachments.length,
    },
    {
      id: 'related',
      label: '同项目的其他会话',
      detail: related.length ? `${related.length} 个，只有标题和轮数` : '同项目没有其他会话',
      count: related.length,
    },
    {
      id: 'summary',
      label: '摘要',
      detail: projectBrief?.ok
        ? `用项目简报代替（${projectBrief.sessions?.length ?? 0} 个会话）`
        : summarizer
          ? `由模型从 ${transcript.length} 字符转录里写`
          : '没有可用模型，用固定的降级格式',
      count: 1,
      pending: Boolean(summarizer) && !projectBrief?.ok,
    },
  ]

  return {
    turns: actual,
    readTurns: read,
    transcriptChars: transcript.length,
    recentChars: recent.reduce((sum, turn) => sum + (turn.text?.length ?? 0), 0),
    sections,
    // What is deliberately left out, because leaving it out silently is how a
    // reader comes to think they sent more than they did.
    omitted: [
      {
        id: 'excerpt',
        label: `未进包的 ${read - recent.length} 轮`,
        detail: '在交接包读过的范围内，但被挑掉了；原文已存档，接手方可以按需读',
      },
      ...(beyondRead > 0
        ? [
            {
              id: 'beyond',
              label: `没读到 ${beyondRead} 轮`,
              detail: `会话共 ${actual} 轮，交接包只读了最近 ${read} 轮；更早的只在存档里`,
            },
          ]
        : []),
    ],
    needsModel: Boolean(summarizer) && !projectBrief?.ok,
  }
}

/**
 * Choose the turns worth quoting verbatim.
 *
 * A turn that is nothing but tool calls and results carries no intent, and
 * tool output is usually large. So we score turns and keep the best ones,
 * newest first among equals, then return them in chronological order.
 *
 * This is a heuristic. Its job is to avoid filling the packet with install
 * logs when the useful exchange happened twenty turns earlier.
 */
export function pickInformativeTurns(turns, count) {
  if (turns.length <= count) return turns

  const scored = turns.map((turn, index) => ({ turn, index, score: scoreTurn(turn) }))
  const best = scored
    .slice()
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, count)
  return best.sort((a, b) => a.index - b.index).map((entry) => entry.turn)
}

function scoreTurn(turn) {
  let score = 0
  let prose = 0
  let toolChars = 0

  for (const part of turn.parts) {
    const text = part.text || ''
    if (part.kind === 'user') score += 8 + Math.min(text.length, 2000) / 200
    else if (part.kind === 'assistant') {
      score += 4
      prose += text.length
    } else if (part.kind === 'reasoning') {
      prose += text.length
      score += 1
    } else if (part.kind === 'tool_result') {
      toolChars += text.length
    } else if (part.kind === 'tool_call') {
      score += 0.5
    }
  }

  // Prose carries decisions; raw tool output is what we are trying to avoid.
  score += Math.min(prose, 3000) / 300
  if (toolChars > 0 && prose === 0) score -= Math.min(toolChars, 20000) / 2000
  // A failed tool call is worth knowing about.
  if (turn.parts.some((part) => part.kind === 'tool_result' && part.error)) score += 2
  if (typeof turn.error === 'string' && turn.error !== '') score += 3

  return score
}

/* ------------------------------------------------------------- git facts */

async function gitState(cwd) {
  if (!cwd) return null
  const opts = { cwd, timeout: 8000, maxBuffer: 4 * 1024 * 1024 }
  const inside = await git(['rev-parse', '--is-inside-work-tree'], opts)
  if (!inside) return null

  const state = { branch: null, status: [], diffStat: null, recentCommits: [] }
  state.branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], opts)
  const status = await git(['status', '--porcelain'], opts)
  state.status = status ? status.split('\n').slice(0, 40) : []
  state.diffStat = await git(['diff', 'HEAD', '--stat'], opts)
  state.recentCommits = (await git(['log', '-5', '--oneline'], opts))?.split('\n') ?? []
  return state
}

async function git(args, opts) {
  try {
    const { stdout } = await run('git', args, opts)
    return stdout.trim()
  } catch {
    return null
  }
}

/* ---------------------------------------------------------- tool summary */

/**
 * Where each uploaded file stands, grouped by whether it can still be read.
 *
 * The packet used to say nothing at all about attachments, so an agent taking
 * over had no idea the previous session had been given documents and images.
 * That is the worst possible omission: the material existed and was invisible.
 *
 * A path is not treated as durable. The file may have been moved or deleted
 * since, so this reports whether it exists *now* rather than implying it will.
 */
function attachmentInventory(turns) {
  const items = []
  const seen = new Set()
  for (const turn of turns) {
    for (const part of turn.parts) {
      if (part.kind !== 'attachment' || !part.attachment) continue
      const att = part.attachment
      const key = `${att.name}|${att.path || att.url || att.sha256 || ''}`
      if (seen.has(key)) continue
      seen.add(key)
      let exists = null
      if (att.path) {
        try {
          exists = fs.statSync(att.path).isFile()
        } catch {
          exists = false
        }
      }
      items.push({
        name: att.name || '(unnamed)',
        mime: att.mime || null,
        source: att.source || 'unknown',
        path: att.path || null,
        size: att.size ?? null,
        archived: Boolean(att.blob || att.data || att.text),
        exists,
        // A harness that only stores a content hash gives a name no human can
        // read. Falling back to "image #3" keeps the list usable; the hash is
        // still recorded in the archive for anyone who needs it.
        unnamed: !att.name || /^[0-9a-f]{32,}\.\w+$/.test(att.name),
      })
    }
  }
  return items
    .map((item, index) => ({ ...item, number: index + 1 }))
}

/**
 * Describe how durable an attachment is, in one phrase.
 *
 * Deliberately blunt about the weak case. A path attachment is only a
 * reference and may already be gone; saying "referenced" without checking
 * would let the next agent plan around a file that is not there.
 */
function attachmentState(att) {
  if (att.source === 'path' || (att.path && !att.archived)) {
    if (att.exists === false) return '路径已失效 — 原文件已不存在，无法读取'
    return '仅记录路径，未复制到归档 — 文件可能已被修改或删除'
  }
  if (att.source === 'blobUrl') {
    // The archive copies these, but the packet is built from the read path,
    // which only ever sees a URL. Saying "not archived" would be wrong in the
    // one case that matters, so say what is actually known.
    return '存于 Harness blob 库，写归档时复制进归档'
  }
  if (att.archived) return '已归档，可完整读取'
  return '已记录'
}

export function toolInventory(turns) {
  const counts = new Map()
  const failed = []
  for (const turn of turns) {
    for (const part of turn.parts) {
      if (part.kind === 'tool_call' && part.tool) {
        counts.set(part.tool, (counts.get(part.tool) || 0) + 1)
      }
      if (part.kind === 'tool_result' && part.error) {
        failed.push(truncate(part.text || '', 200))
      }
    }
  }
  return {
    counts: [...counts.entries()].sort((a, b) => b[1] - a[1]),
    recentFailures: failed.slice(-3),
  }
}

/* ------------------------------------------------------------ transcript */

function renderTranscript(turns, maxChars) {
  const lines = []
  for (const turn of turns) {
    const body = renderTurn(turn)
    if (!body) continue
    const at = turn.at ? new Date(turn.at).toISOString() : ''
    lines.push(`\n### ${turn.role}${at ? ` @ ${at}` : ''}\n${body}`)
  }
  const full = lines.join('\n')
  if (full.length <= maxChars) return full

  // Keep the head (goal, early decisions) and the tail (current state). The
  // middle is the least informative part of a long session.
  const headChars = Math.floor(maxChars * 0.35)
  const tailChars = maxChars - headChars
  return [
    full.slice(0, headChars),
    `\n\n… [中间 ${full.length - maxChars} 字符已省略] …\n\n`,
    full.slice(-tailChars),
  ].join('')
}

/* --------------------------------------------------------------- render */

function renderPacket({
  session,
  target,
  summary,
  recent,
  allTurns,
  git,
  tools,
  attachments = [],
  plans = null,
  related = [],
  fallback,
  cwdMissing,
}) {
  const now = new Date().toISOString()
  const front = [
    '---',
    `source: ${session.harness}${session.engine ? `/${session.engine}` : ''}`,
    `source_session: ${session.id}`,
    `target: ${target || 'unspecified'}`,
    `cwd: ${session.cwd || ''}`,
    `model: ${session.model || ''}`,
    `created: ${now}`,
  ]
  if (session.contextUsed) {
    front.push(
      `context_at_handoff: ${session.contextUsed}${session.contextLimit ? ` / ${session.contextLimit}` : ''}`,
    )
  }
  if (session.cost) front.push(`cost_at_handoff: ${session.cost}`)
  front.push('---')

  const body = [front.join('\n'), '', `# 交接：${session.title || session.id}`, '']

  if (summary) {
    // The model writes its own `## 目标` / `## 已定决策`, which sit at the same
    // level as this packet's own sections. Left alone they read as packet
    // structure, and a document's headings end up looking like handoff
    // sections. Demoting every heading by one level keeps the summary clearly
    // a block of prose inside the packet rather than part of its skeleton.
    body.push(summaryStamp(session), '')
    body.push(demoteHeadings(summary.trim()), '')
  } else {
    body.push(
      '> 未生成 LLM 摘要。以下为确定性内容（代码状态、最近对话、工具记录）。',
      '',
      '## 目标',
      // The goal is stated at the start of a session, not in its last turns.
      firstUserGoal(allTurns) || '未确认',
      '',
    )
  }

  if (cwdMissing) {
    // The most important thing the next agent can know: there is no code here.
    body.push(
      '## ⚠ 工作目录已不存在',
      '',
      `源会话的工作目录 \`${session.cwd}\` 当前不存在（已被删除或移动）。`,
      '之前产生的代码改动**可能已丢失**。接手前请先与用户确认代码位置，',
      '不要假设之前生成的文件还在。',
      '',
    )
  }

  if (git) {
    body.push('## 代码状态', '')
    if (git.branch) body.push(`- 分支：\`${git.branch}\``)
    if (git.recentCommits.length > 0) {
      body.push('- 最近提交：')
      for (const commit of git.recentCommits) body.push(`  - \`${commit}\``)
    }
    if (git.status.length > 0) {
      body.push('- 未提交改动：')
      for (const line of git.status) body.push(`  - \`${line.trim()}\``)
    } else {
      body.push('- 工作区干净')
    }
    if (git.diffStat) body.push('', '```', git.diffStat, '```')
    body.push('')
  }

  if (attachments.length > 0) {
    body.push('## 上传的文档与图片', '')
    body.push(
      '> 以下文件出现在源会话里。正文没有粘贴进来，它们在归档中，按需查看：',
      '> `relay_archive(harness=..., session=...)` 返回附件引用，`relay_search` 可搜文件名。',
      '',
    )
    for (const att of attachments) {
      const bits = []
      if (att.unnamed) {
        const kind = att.mime === 'image/png' || att.mime === 'image/jpeg' ? '图片' : '文件'
        bits.push(`${kind} #${att.number}`)
        if (att.mime) bits.push(`(${att.mime})`)
      } else {
        bits.push(att.name)
        if (att.mime) bits.push(`(${att.mime})`)
      }
      if (att.size) bits.push(formatBytes(att.size))
      body.push(`- \`${bits.join(' ')}\` — ${attachmentState(att)}`)
    }
    body.push('')
  }

  if (plans && plans.items.length > 0) {
    body.push(...renderPlans(plans))
  }

  if (tools.counts.length > 0) {
    body.push(
      '## 工具使用',
      '',
      tools.counts.map(([name, count]) => `${name}×${count}`).join(' · '),
      '',
    )
  }
  if (tools.recentFailures.length > 0) {
    body.push('### 最近的失败调用', '')
    for (const failure of tools.recentFailures) body.push('```', failure, '```', '')
  }

  body.push(`## 关键 ${recent.length} 轮原文`, '')
  body.push('> 按信息量挑选，非机械取最后几轮。工具输出与思考过程已截断。', '')
  for (const turn of recent) {
    const text = renderTurnCompact(turn)
    if (!text) continue
    body.push(`**${turn.role}**`, '', ...fenced(text), '')
  }

  body.push(...howToGoDeeper(session, related))

  return body.join('\n')
}

/**
 * Point the agent at the archive.
 *
 * The tools exist but an agent that has only been handed a packet does not
 * know that. Without this section the packet pretends to be the whole story,
 * and the agent either asks the user to repeat things or works from
 * incomplete context - when the full transcript is sitting on disk.
 *
 * The signatures here must match the MCP server exactly. An example that does
 * not run is worse than no example: the agent follows it, fails, and stops
 * trying.
 */
/**
 * Render the plan section.
 *
 * Two shapes, and the difference is stated rather than hidden:
 *
 *   workstreams  the agent kept a structured task list and the tasks fall into
 *                independent lines of work at different stages. This is the
 *                most useful form - it says what is in flight and what to pick
 *                up.
 *   flat list    same exact tasks, but a single sequence. Presenting one linear
 *                plan as parallel workstreams would misdescribe the project,
 *                so the order is preserved and the reader is told it is one plan.
 *
 * Either way the tasks are the agent's own, unrewritten. Only status labels and
 * ordering are applied.
 */
function renderPlans(plans) {
  const lines = ['## 计划进展', '']

  if (plans.streams && plans.streams.length > 0) {
    lines.push(
      '> 来自源会话已记录的任务列表（非摘要推断），按其分组展示。每条状态均为原值。',
      '',
    )
    for (const stream of plans.streams) {
      const stage = streamStage(stream.items)
      const counts = tally(stream.items)
      const summary = Object.entries(counts)
        .filter(([, count]) => count > 0)
        .map(([status, count]) => `${statusLabel(status)} ${count}`)
        .join(' · ')
      lines.push(`### ${stream.name} — ${statusLabel(stage)}`)
      lines.push(`> ${summary}`)
      lines.push('')
      for (const item of sortItems(stream.items)) {
        lines.push(`- ${statusMark(item.status)} ${item.text}`)
      }
      lines.push('')
    }
    return lines
  }

  lines.push('> 来自源会话已记录的任务列表（非摘要推断）。这是一个线性计划，按原顺序排列。', '')
  // Order is preserved exactly. Re-sorting by status would scramble a plan
  // whose meaning is its sequence - "verify" belongs last because it runs last.
  for (const item of plans.items) {
    lines.push(`- ${statusMark(item.status)} ${item.text}`)
  }
  lines.push('')
  return lines
}

/** A prefix that reads the same in any monospace font. */
function statusMark(status) {
  if (status === 'done') return '[x]'
  if (status === 'active') return '[>]'
  if (status === 'blocked') return '[!]'
  if (status === 'dropped') return '[-]'
  return '[ ]'
}

/**
 * Push a summary's headings one level down.
 *
 * Nothing is dropped and the prose is untouched; only the heading depth
 * changes, so the result reads as content within a section rather than as new
 * sections of its own.
 */
function demoteHeadings(text) {
  return String(text)
    .split('\n')
    .map((line) => (/^#{1,5}\s/.test(line) ? `#${line}` : line))
    .join('\n')
}

function howToGoDeeper(session, related = []) {
  const lines = [
    '## 如何深入',
    '',
    '上面的内容是提炼过的摘要，不是全貌。**完整原始会话已归档，未压缩。按需查询，不要一次性读取。**',
    '',
    `本会话已归档：\`${session.harness}\` / \`${session.id}\``,
    '',
    '- 找某个决定、某段话的出处：',
    '  `relay_search(query="关键词", harness="' + session.harness + '")`',
    '  所有词必须出现在同一轮；按关键词匹配，同义词搜不到，所以搜当时用的词。',
    '- 看某个具体位置：',
    '  `relay_archive(harness="' + session.harness + '", session="' + session.id + '", around=12, before=2, after=2)`',
    '- 不确定有哪些会话已归档：`relay_archive_list()`',
    '- 读项目级长期结论：`relay_wiki()`',
    '',
    '何时该查：接手后如果发现摘要缺了具体的文件名、报错原文、之前的尝试细节，先查归档，不要猜，也不要让用户重述。',
    '',
  ]

  if (related.length > 0) {
    lines.push(...renderRelated(session, related))
  }

  return lines
}

/**
 * Other sessions on the same working directory.
 *
 * A project is usually spread over several sessions, and this handoff read
 * exactly one. Without this section the packet presents one conversation as the
 * project's whole history, and a plan that lives in another session looks like
 * it does not exist.
 *
 * The list is filtered (see related.js): test probes and relay stubs are gone,
 * because listing them would bury the few that matter and cost the agent real
 * context to dismiss.
 */
function renderRelated(session, related) {
  const lines = [
    '## 相关会话（同一项目）',
    '',
    `本交接只读了一个会话。工作目录 \`${session.cwd}\` 下还有以下会话，` +
      '**其他规划可能在其中**。按需查询，不要全部读完：',
    '',
  ]

  for (const item of related) {
    const bits = []
    if (typeof item.turns === 'number') bits.push(`${item.turns} 轮`)
    if (item.updatedAt) bits.push(new Date(item.updatedAt).toISOString().slice(0, 10))
    const meta = bits.filter(Boolean).join(' · ')
    lines.push(`- \`${item.harness}:${item.id}\`${meta ? `（${meta}）` : ''}`)
    const title = cleanRelatedTitle(item.title)
    if (title) lines.push(`  ${title}`)
  }

  lines.push(
    '',
    '在其中查找另一条规划的进展：',
    '```',
    'relay_search(query="规划名 或 关键决定")        # 不限定 harness，跨所有归档搜索',
    'relay_archive(harness="<上面列出的>", session="<上面列出的>", around=<turn 号>)',
    '```',
    '先 `relay_search` 定位再 `relay_archive` 读那一段，不要整份读过。',
    '',
  )

  return lines
}

/**
 * Trim a session title down to something worth reading.
 *
 * Titles are often the session's first line, already cut by `truncate()` and
 * carrying its "… (+318 chars)" tail. Repeated here, that tail is pure noise:
 * it tells the agent nothing and looks like part of the name. A title that is
 * only a mangled packet or a placeholder is dropped rather than shown.
 *
 * The machine-preamble rules live in `title.js` and are not repeated here: a
 * `[UI language] System note…` title reaching a wiki heading is the same bug as
 * one reaching the session list, and two implementations would fix it in two
 * different ways. This function only adds what is specific to being *inside* a
 * packet - the packet's own front matter is named as such, and the length cap is
 * tighter because the reader is an agent with a budget.
 */
export function cleanRelatedTitle(title) {
  if (typeof title !== 'string') return null
  const { title: cleaned } = cleanTitle(title)
  if (!cleaned) return null
  // A title that is the packet's own front matter is a previous handoff, not a
  // name for the work. `cleanTitle` keeps it (it is someone's text), so it is
  // named here instead of being shown as the subject.
  if (/^---\s*source:/.test(cleaned)) return '[交接包内容，无标题]'
  // Plain cut, not `truncate`: that helper appends its own "(+N chars)" tail,
  // which is exactly the noise being removed here.
  return cleaned.length > 80 ? `${cleaned.slice(0, 80)}…` : cleaned
}

/**
 * Wrap text in a code fence long enough to survive its own contents.
 *
 * A quoted turn can itself contain ``` (a document the user pasted in, a diff,
 * a nested example). Closing the fence early lets the rest of that text - its
 * `##` headings included - escape into the packet's own structure, so a
 * document's section titles start appearing as sections of the handoff.
 * One backtick longer than the longest run inside is the standard rule.
 */
function fenced(text) {
  const longest = (String(text).match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return [fence, text, fence]
}

/**
 * Say what the summary below actually describes, and when.
 *
 * Written by this code, not the model, so it cannot be omitted. Observed
 * failure: a model took an old packet's "74/74 tests passing, 4/4 harnesses
 * readable" as the present truth, and the receiving agent repeated it as fact
 * months after those numbers stopped being true.
 *
 * A summary is a recording of one session, and the number in it was measured at
 * that session's end. Saying so turns a stale claim into a dated one, and gives
 * the reader a reason to check before relying on it.
 */
function summaryStamp(session) {
  const when = session.updatedAt ? new Date(session.updatedAt).toISOString().replace('T', ' ').slice(0, 19) : null
  const parts = [
    `> 以下摘要**只根据一个会话**生成：\`${session.harness}\` / \`${session.id}\`` +
      (when ? `，截至 ${when} UTC` : '') +
      '。',
    '> 其中任何“当前状态”“测试通过”“可读写”都是**该会话结束那一刻**的情况，不是现在。',
  ]
  if (session.cwd) {
    parts.push(`> 代码可能已经变化（工作目录 \`${session.cwd}\`）。**动手前先核实**：跑测试、看文件实际内容，不要直接相信摘要里的数字。`)
  }
  return parts.join('\n')
}

/**
 * Render a turn for verbatim quoting, with the bulky parts capped.
 *
 * Reasoning is useful (it holds the decisions) but can run to thousands of
 * characters per turn; tool output is mostly noise. Capping both keeps the
 * quoted excerpt from swamping the rest of the packet.
 */
/**
 * Should this part be quoted verbatim?
 *
 * Mojibake is excluded. A session that was handed a packet with badly decoded
 * text will quote that text back, and copying it into the next packet spreads
 * the garbage forward and adds headings no one can read. Converting it back
 * needs a GBK encoder Node does not ship, so the honest move is to leave it
 * out rather than display something meaningless.
 */
function quotablePart(part) {
  const text = part.text || ''
  if (text && isMojibake(text)) return false
  return true
}

function renderTurnCompact(turn, { proseLimit = 1200, toolLimit = 500 } = {}) {
  const lines = []
  for (const part of turn.parts) {
    if (!quotablePart(part)) {
      // Say that something was omitted, so the packet does not silently claim
      // to be quoting the whole turn.
      lines.push('[内容为乱码，已略去]')
      continue
    }
    switch (part.kind) {
      case 'user':
      case 'assistant':
        lines.push(truncate(part.text || '', proseLimit))
        break
      case 'reasoning':
        lines.push(`[thinking] ${truncate(part.text || '', proseLimit)}`)
        break
      case 'tool_call':
        lines.push(`[tool ${part.tool || '?'}] ${compactJson(part.input, toolLimit)}`)
        break
      case 'tool_result':
        lines.push(`[result${part.error ? ' error' : ''}] ${truncate(part.text || '', toolLimit)}`)
        break
      case 'patch':
        lines.push(`[patch] ${truncate(part.text || '', toolLimit)}`)
        break
      default:
        break
    }
  }
  return lines.filter(Boolean).join('\n')
}

function firstUserGoal(turns) {
  for (const turn of turns) {
    if (turn.role !== 'user') continue
    const text = turn.parts.find((part) => part.kind === 'user')?.text
    if (text) return truncate(text.replace(/\s+/g, ' ').trim(), 400)
  }
  return null
}

/* ---------------------------------------------------------------- write */

/**
 * Where a packet is written, and whether that place is the project's.
 *
 * When the source session's working directory no longer exists we cannot
 * write the packet where the next agent will look for it. Falling back to
 * process.cwd() silently is worse than useless: the file is written somewhere
 * the target agent has no reason to read. So the fallback is reported.
 */
export function resolvePacketDir(session, config) {
  const dir = config.packet?.dir || '.relay/handoffs'
  // An absolute path does not mean "inside the project": if the source cwd is
  // gone, nothing we write is in the place the next agent will look.
  const cwdOk = Boolean(session.cwd) && fs.existsSync(session.cwd)
  if (path.isAbsolute(dir)) return { dir, inProject: cwdOk, relocated: !cwdOk, reason: cwdOk ? null : `源会话工作目录 ${session.cwd || '(无)'} 不存在` }
  if (cwdOk) return { dir: path.join(session.cwd, dir), inProject: true, relocated: false, reason: null }
  return {
    dir: path.join(process.cwd(), dir),
    inProject: false,
    relocated: true,
    reason: session.cwd
      ? `源会话工作目录 ${session.cwd} 不存在，交接包只能写在 ${process.cwd()}`
      : `源会话没有工作目录，交接包只能写在 ${process.cwd()}`,
  }
}

function writePacket(session, config, markdown) {
  const { dir: target } = resolvePacketDir(session, config)
  fs.mkdirSync(target, { recursive: true })

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const safeId = String(session.id).replace(/[^\w.-]/g, '_').slice(0, 40)
  const file = path.join(target, `${stamp}_${session.harness}_${safeId}.md`)
  fs.writeFileSync(file, markdown, 'utf8')
  return file
}
