// Measure whether a handoff actually preserves continuity.
//
// The question this answers is not "does B produce text similar to A". That
// comparison is misleading in both directions: B agreeing with A means it
// repeated the summary, and B differing means it either found something better
// or knew less. Neither tells you whether the transfer worked.
//
// What is worth measuring is narrower and checkable: can B recover a detail that
// was in A's session but not in B's packet? That is the whole claim behind the
// archive and the relay_search/relay_archive tools. If B cannot, a slim packet
// plus an archive is not a substitute for context, and the design is wrong.
//
// Three conditions, each answering a different question:
//
//   A         the original session, which remembers everything. Ceiling.
//   B         a fresh session given the handoff packet plus relay tools.
//             Does the transfer work?
//   baseline  a fresh session given nothing. Floor. If baseline answers the
//             probe correctly, the probe proves nothing and must be redesigned.
//
// The probe must be a fact that survives in the archive but cannot be guessed
// from the packet. `chooseProbe()` picks from the archive itself, so the choice
// cannot accidentally be something the summary already says.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

/** The probe can only work if the fact is genuinely hard to guess. */
const MIN_PROBE_LENGTH = 20

/**
 * Find a detail to ask about: present in the archive, unlikely in the summary.
 *
 * Preference order is deliberate. A concrete error message or command is the
 * best probe because it is impossible to reconstruct from context - you either
 * looked it up or you did not. A decision found only in a long-ago turn is the
 * next best. A file path is worst, since a plausible guess can look right.
 */
export function chooseProbe({ archive, summary }) {
  if (!archive || !Array.isArray(archive.turns) || archive.turns.length === 0) return null
  const summaryText = String(summary ?? '')

  const candidates = []
  for (const turn of archive.turns) {
    for (const part of turn.parts ?? []) {
      if (part.kind === 'tool_result' && part.error) {
        const line = firstMeaningfulLine(part.text)
        if (line) candidates.push({ kind: 'error', text: line, turn: turn.index, weight: 3 })
      }
      if (part.kind === 'tool_call' && part.input) {
        const cmd = typeof part.input === 'object' ? part.input.command || part.input.cmd : null
        if (typeof cmd === 'string' && cmd.trim().length >= MIN_PROBE_LENGTH) {
          candidates.push({ kind: 'command', text: cmd.trim().split('\n')[0], turn: turn.index, weight: 2 })
        }
      }
      if (part.kind === 'assistant' && typeof part.text === 'string') {
        for (const line of part.text.split('\n')) {
          // A sentence carrying a number or an exact identifier is the kind of
          // thing a summary drops and a reader cannot invent.
          if (line.length >= MIN_PROBE_LENGTH && /\d/.test(line) && /[\u4e00-\u9fff]|[a-zA-Z]{3,}/.test(line)) {
            candidates.push({ kind: 'detail', text: line.trim(), turn: turn.index, weight: 1 })
          }
        }
      }
    }
  }

  // Prefer facts the summary demonstrably lacks. Asking about something the
  // packet already states would let B answer without opening the archive, and
  // the measurement would be meaningless.
  const notInSummary = candidates.filter((c) => !summaryText.includes(c.text.slice(0, 40)))
  const pool = notInSummary.length > 0 ? notInSummary : candidates
  if (pool.length === 0) return null

  pool.sort((a, b) => b.weight - a.weight || (b.turn ?? 0) - (a.turn ?? 0))
  const chosen = pool[0]
  return {
    ...chosen,
    // Stated explicitly so a human reading the table knows why this was asked.
    why: notInSummary.length > 0 ? '不在摘要中，只在归档里' : '摘要中未找到完全匹配',
    alternatives: pool.length,
  }
}

function firstMeaningfulLine(text) {
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length >= MIN_PROBE_LENGTH) return trimmed
  }
  return null
}

/**
 * A word or two from the probe that is worth searching for.
 *
 * Must be distinctive enough to narrow the archive but not so specific that the
 * answer is handed over. The seed still has to be looked up: knowing the word
 * "magick" does not tell you which command failed on which turn.
 */
export function seedTerm(probe) {
  if (!probe?.text) return ''
  // Shell plumbing and common verbs match almost every turn. Naming one as the
  // seed sends the agent into a flood of irrelevant hits - exactly the loop that
  // ended in 39 searches and a timeout.
  const STOPWORDS = new Set([
    'which', 'where', 'echo', 'head', 'tail', 'then', 'from', 'that', 'this', 'with',
    'grep', 'find', 'type', 'call', 'true', 'false', 'sudo', 'bash', 'shell', 'null',
  ])
  const words = String(probe.text)
    .split(/[\s|;&<>()=]+/)
    .map((w) => w.replace(/["'`]/g, ''))
    .filter((w) => w.length >= 4 && !/^[\d.-]+$/.test(w) && !STOPWORDS.has(w.toLowerCase()))
  const distinctive = words.find((w) => /[a-z]/i.test(w) && w.length >= 5)
  return (distinctive ?? words[0] ?? '').slice(0, 24)
}

/**
 * Build the question put to all three conditions.
 *
 * It has to be answerable from the archive alone, and unanswerable by guessing.
 * Naming the fact makes it checkable; asking "what was the error" invites a
 * plausible invention, which then looks like success.
 */
export function buildProbeQuestion(probe, { hasRelay = true } = {}) {
  if (!probe) return null
  const kindText = {
    error: '那次报错的原文',
    command: '当时实际执行的那条命令',
    detail: '包含具体数字或名称的那句话',
  }[probe.kind]

  // The baseline has no relay tools. Telling it to use them left it retrying a
  // tool that does not exist until the run timed out, which measures tool
  // plumbing rather than how much context the agent had.
  //
  // B is given a concrete starting point. A vague "find the command" had it
  // making 39 relay calls without converging - keyword search rewards narrowing,
  // and nothing in the question said when to stop. A seed term plus an explicit
  // budget turns it into a lookup instead of a hunt.
  const how = hasRelay
    ? [
        `这个项目的历史已归档。请查出${kindText}。`,
        '',
        `关键词参考：\`${seedTerm(probe)}\``,
        '',
        '做法（**最多调用 3 次 relay 工具**，然后必须回答）：',
        `1. \`relay_search(query="${seedTerm(probe)}", limit=5)\` 用上面的关键词找`,
        '2. `relay_archive(harness, session, around=<turn 号>)` 读那一段确认原文',
        '3. 给出逐字原文，以及它出自哪个会话、第几轮',
        '',
        '只查归档，不要读工作区源码。找不到就直说，不要猜。',
      ].join('\n')
    : [
        '基于你现在掌握的信息，找出' + kindText + '。',
        '',
        '要求：',
        '- 直接回答，不要查找文件或调用工具',
        '- 如果确实不知道，直接说不知道，不要猜测',
      ].join('\n')

  return how
}

/**
 * Did the answer actually contain the fact?
 *
 * Exact substring first. A near match counts too, but loosely enough to accept
 * paraphrasing would accept invention as well, so the bar is that most of the
 * distinguishing characters appear. The check is deterministic: it is the
 * grading, and an LLM grading its own answer is not evidence.
 */
export function recoveredFrom(answer, probe, { threshold = 0.7 } = {}) {
  if (!probe || typeof answer !== 'string') return { recovered: false, ratio: 0 }
  const text = answer.replace(/\s+/g, ' ').toLowerCase()
  const target = probe.text.replace(/\s+/g, ' ').toLowerCase()
  if (!target) return { recovered: false, ratio: 0 }
  if (text.includes(target)) return { recovered: true, ratio: 1, exact: true }

  // Longest common subsequence ratio over the probe text. Order matters, so an
  // answer that lists the right tokens in a different order does not pass by
  // accident.
  const ratio = lcsRatio(target, text)
  return { recovered: ratio >= threshold, ratio }
}

function lcsRatio(a, b) {
  if (!a || !b) return 0
  // Bounded to keep this cheap on long answers: compare against the best window.
  const width = Math.min(b.length, a.length * 3)
  let best = 0
  for (let start = 0; start < b.length; start += Math.max(1, Math.floor(width / 4))) {
    const window = b.slice(start, start + width)
    best = Math.max(best, lcsLength(a, window) / a.length)
    if (best >= 1) break
  }
  return best
}

function lcsLength(a, b) {
  const prev = new Array(b.length + 1).fill(0)
  const cur = new Array(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    prev.splice(0, prev.length, ...cur)
  }
  return prev[b.length]
}

/**
 * Did this condition consult the archive?
 *
 * Tool names come from the harness transcript, so this reports what the agent
 * did rather than what it said. An agent that claims to have checked while
 * making no tool call is exactly the failure worth catching.
 */
export function usedRelayTools(turns) {
  const calls = []
  for (const turn of turns ?? []) {
    for (const part of turn.parts ?? []) {
      if (part.kind !== 'tool_call' || !part.tool) continue
      if (/relay_(search|archive|archive_list|wiki)/.test(part.tool)) calls.push(part.tool)
    }
  }
  return { count: calls.length, tools: [...new Set(calls)] }
}

/**
 * Turn the three outcomes into a table plus a verdict.
 *
 * The verdict deliberately does not grade similarity. The only claim being
 * tested is whether a slim packet plus a queryable archive preserves access to
 * detail, and that is decided by whether B found the fact the baseline could not.
 */
export function summarize({ probe, a, b, baseline }) {
  const grade = (run) => (run ? recoveredFrom(run.answer, probe) : { recovered: false, ratio: 0 })
  const aGrade = grade(a)
  const bGrade = grade(b)
  const baseGrade = grade(baseline)

  const rows = [
    {
      condition: 'A（原始会话）',
      recovered: aGrade.recovered,
      ratio: aGrade.ratio,
      relayCalls: a?.relay ? a.relay.count : 0,
      role: '上限：它记得全部',
    },
    {
      condition: 'B（交接包 + relay 工具）',
      recovered: bGrade.recovered,
      ratio: bGrade.ratio,
      relayCalls: b?.relay ? b.relay.count : 0,
      role: '被测：迁移是否成立',
    },
    {
      condition: '基线（无交接）',
      recovered: baseGrade.recovered,
      ratio: baseGrade.ratio,
      relayCalls: baseline?.relay ? baseline.relay.count : 0,
      role: '下限：答对应视为探针无效',
    },
  ]

  return { rows, a: aGrade, b: bGrade, baseline: baseGrade, verdict: verdictOf({ probe, aGrade, bGrade, baseGrade, b, baseline }) }
}

function verdictOf({ probe, aGrade, bGrade, baseGrade, b, baseline }) {
  if (!probe) return { ok: false, reason: '没有可用的探针事实，无法判定' }
  if (baseGrade.recovered) {
    // The probe was guessable, so it cannot distinguish transfer from luck.
    return { ok: false, reason: '基线也答对了，这个探针无效，请换一个更难的事实' }
  }
  if (bGrade.recovered) {
    return {
      ok: true,
      reason: `B 找回了摘要外的事实（相似度 ${bGrade.ratio.toFixed(2)}，relay 调用 ${b?.relay?.count ?? 0} 次），基线答不出`,
    }
  }
  return {
    ok: false,
    reason: `B 未能找回该事实（相似度 ${bGrade.ratio.toFixed(2)}，relay 调用 ${b?.relay?.count ?? 0} 次）`,
  }
}

/** Render the table as fixed-width text, so it survives any terminal. */
export function renderTable(summary) {
  const head = ['条件', '找回', '相似度', 'relay 调用', '作用']
  const rows = summary.rows.map((r) => [
    r.condition,
    r.recovered ? '✓' : '✗',
    r.ratio.toFixed(2),
    String(r.relayCalls),
    r.role,
  ])
  const widths = head.map((h, i) => Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i]))))
  const pad = (text, width) => text + ' '.repeat(Math.max(0, width - displayWidth(text)))
  const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join('  ')

  const out = [line(head), widths.map((w) => '-'.repeat(w)).join('  ')]
  for (const row of rows) out.push(line(row))
  return out.join('\n')
}

/** East Asian characters take two columns; ignoring that misaligns the table. */
function displayWidth(text) {
  let width = 0
  for (const ch of String(text)) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1
  }
  return width
}

/* ---------------------------------------------------------------- runner */

/**
 * Ask one fresh model session a question and record what it did.
 *
 * Tools are observed from the CLI's own stream, not from the answer. An agent
 * that says "I checked the archive" while making no call is precisely the
 * failure this test exists to catch, so the claim must not be the evidence.
 */
async function askClaude({ bin, prompt, cwd, mcpConfig, timeoutMs = 240000, provider }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-verify-'))
  const promptFile = path.join(dir, 'prompt.txt')
  fs.writeFileSync(promptFile, prompt, 'utf8')

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions']
  if (mcpConfig) args.push('--mcp-config', mcpConfig)
  // The model must be passed as a flag. Setting ANTHROPIC_MODEL alone leaves the
  // CLI on its default and it rejects a gateway model name with
  // "unrecognized_model", producing no answer at all.
  if (provider?.model) args.push('--model', provider.model)

  const env = { ...process.env }
  // Match injectCli exactly: Claude Code reads ANTHROPIC_AUTH_TOKEN, and a
  // gateway is useless without it. Getting this wrong produced a silent
  // "Not logged in" and an empty answer that looked like a transfer failure.
  if (provider?.apiKey) {
    env.ANTHROPIC_BASE_URL = provider.baseUrl
    env.ANTHROPIC_AUTH_TOKEN = provider.apiKey
  }

  // spawn, not execFile: the prompt goes on stdin, and a handoff packet is far
  // too large for an argument (Windows caps the whole command line at 32 KB).
  const { stdout, timedOut, stderr } = await new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, windowsHide: true })
    let out = ''
    let err = ''
    let settled = false
    let timer
    const finish = (timedOut) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout: out, stderr: err, timedOut })
    }
    timer = setTimeout(() => {
      child.kill()
      finish(true)
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.stderr.on('data', (chunk) => {
      err += chunk
    })
    child.on('error', () => finish(false))
    child.on('close', () => finish(false))
    child.stdin.on('error', () => {})
    child.stdin.end(prompt, 'utf8')
  })

  const parsed = parseStream(stdout)
  // A run that was killed, or that ended with no answer, is a setup fault - not
  // evidence about the transfer. Saying so keeps the table from blaming the
  // design for a harness problem. Observed: an agent given a vague question read
  // the source tree until it hit the timeout, never opening the archive.
  if (timedOut) {
    return {
      ok: false,
      answer: parsed.answer,
      toolCalls: parsed.toolCalls,
      error: `超时 ${Math.round(timeoutMs / 1000)}s 未结束；已调用 relay ${parsed.toolCalls.filter(c => /relay_/.test(c.name)).length} 次`,
      raw: stderr.slice(0, 300),
    }
  }
  if (!parsed.answer) {
    const hint = /not logged in|authentication|no_credential|invalid api key/i.test(stdout + stderr)
      ? 'model is not authenticated; check inject.<target>.provider in relay.config.json'
      : 'the CLI produced no answer; run it by hand to see why'
    return { ok: false, answer: '', toolCalls: [], error: hint, raw: (stdout + stderr).slice(0, 400) }
  }
  return { ok: true, answer: parsed.answer, toolCalls: parsed.toolCalls, usage: parsed.usage }
}

/** Pull the final answer and the tool calls out of `--output-format stream-json`. */
export function parseStream(stdout) {
  const toolCalls = []
  let answer = ''
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'assistant' && event.message?.content) {
      for (const block of event.message.content) {
        if (block.type === 'tool_use') toolCalls.push({ name: block.name, input: block.input })
        if (block.type === 'text') answer += block.text
      }
    }
    if (event.type === 'result' && typeof event.result === 'string') {
      // The result event is the authoritative final text.
      answer = event.result
    }
  }
  return { answer: answer.trim(), toolCalls }
}

/** Convert observed tool calls into the shape usedRelayTools expects. */
function asTurns(toolCalls) {
  return [{ role: 'assistant', parts: toolCalls.map((c) => ({ kind: 'tool_call', tool: c.name, input: c.input })) }]
}

/**
 * Run the three-way comparison.
 *
 * A is not executed: its answer is the probe fact itself, because that session
 * already contains it. Asking A the question would only test whether a session
 * remembers its own transcript, which is not in doubt and costs a run.
 */
export async function runVerify({
  archive,
  packet,
  probe,
  summarizePacket,
  config,
  bin,
  cwd,
  timeoutSeconds = 240,
}) {
  const timeoutMs = Math.max(5000, timeoutSeconds * 1000)
  if (!probe) return { ok: false, reason: '没有可用的探针事实' }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-verify-mcp-'))
  const mcpWithRelay = path.join(dir, 'with-relay.json')

  const serverPath = path.resolve(config.verify?.mcpServer ?? 'apps/mcp/server.mjs')
  fs.writeFileSync(
    mcpWithRelay,
    JSON.stringify(
      {
        mcpServers: {
          sessionbus: {
            command: process.execPath,
            args: [serverPath],
            env: {
              // archiveRoot() takes this value directly, so it must be the
              // archive directory itself - not a parent of the transcript path.
              SESSIONBUS_ARCHIVE_DIR: path.dirname(path.dirname(archive.file)),
              SESSIONBUS_WIKI_DIR: path.join(os.homedir(), '.sessionbus', 'wiki'),
            },
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  )
  // The baseline gets no `--mcp-config` at all, which is the honest form of "no
  // route to the archive". Passing an empty server list made the CLI report an
  // authentication failure instead, which would have been read as a model
  // problem rather than a design choice.

  const question = buildProbeQuestion(probe, { hasRelay: true })
  const questionBase = buildProbeQuestion(probe, { hasRelay: false })
  const provider = config.inject?.claude?.provider
  const promptB = `${packet}\n\n---\n\n${question}`
  const promptBase = questionBase

  // Sequential, not concurrent. Two Claude Code processes started at once share
  // a messaging socket and credentials; running them together produced
  // intermittent "not authenticated" failures that looked like a model problem.
  const b = await askClaude({ bin, prompt: promptB, cwd, mcpConfig: mcpWithRelay, timeoutMs, provider })
  const baseline = await askClaude({ bin, prompt: promptBase, cwd, mcpConfig: null, timeoutMs, provider })

  fs.rmSync(dir, { recursive: true, force: true })

  // A run that never reached a model is a setup fault. Reporting it as "B did
  // not recover the fact" would blame the transfer for the harness.
  if (!b.ok || !baseline.ok) {
    return {
      ok: false,
      reason: [
        !b.ok ? `B 运行失败：${b.error}` : null,
        !baseline.ok ? `基线运行失败：${baseline.error}` : null,
      ]
        .filter(Boolean)
        .join('；'),
    }
  }

  const a = { answer: probe.text, toolCalls: [], note: '未执行：A 的答案就是探针事实本身', relay: usedRelayTools([]) }
  const bWithRelay = { ...b, relay: usedRelayTools(asTurns(b.toolCalls ?? [])) }
  const baseWithRelay = { ...baseline, relay: usedRelayTools(asTurns(baseline.toolCalls ?? [])) }

  return {
    ok: true,
    probe,
    question,
    a,
    b: bWithRelay,
    baseline: baseWithRelay,
    summary: summarize({ probe, a, b: bWithRelay, baseline: baseWithRelay }),
    packetChars: summarizePacket ? summarizePacket.length : 0,
  }
}
