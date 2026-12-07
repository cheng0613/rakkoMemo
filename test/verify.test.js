// Does a handoff preserve access to detail?
//
// The tempting test - ask A and B the same question and compare their answers -
// measures the wrong thing. B agreeing with A means it repeated the summary;
// B differing means it knew less or found something better, and the two are
// indistinguishable by similarity.
//
// What is checkable: can B recover a fact that was in A's session but not in B's
// packet? If it can, and an agent with no handoff cannot, the packet plus the
// archive is doing its job.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chooseProbe,
  buildProbeQuestion,
  seedTerm,
  recoveredFrom,
  usedRelayTools,
  summarize,
  renderTable,
  parseStream,
} from '../src/verify.js'

const archiveWith = (turns) => ({ turns })

/* ------------------------------------------------------------- the probe */

test('a probe prefers an error message, which cannot be reconstructed', () => {
  const archive = archiveWith([
    { index: 0, parts: [{ kind: 'tool_result', error: true, text: 'Error: ENOENT no such file or directory, open C:\\a\\b' }] },
    { index: 1, parts: [{ kind: 'assistant', text: '一共 42 个段落，全部是图片占位。' }] },
  ])
  const probe = chooseProbe({ archive, summary: '' })
  assert.equal(probe.kind, 'error')
})

test('a probe avoids anything the summary already says', () => {
  // Asking about something the packet states lets B answer without the archive,
  // and the measurement means nothing.
  const fact = 'Error: ELIFECYCLE pnpm failed with exit code 1'
  const archive = archiveWith([{ index: 5, parts: [{ kind: 'tool_result', error: true, text: fact }] }])
  const shown = chooseProbe({ archive, summary: '' })
  const hidden = chooseProbe({ archive, summary: `摘要里已经写了：${fact}` })
  assert.equal(shown.kind, 'error')
  // With the fact in the summary it is deprioritised; with only that candidate
  // the probe must still say why it was chosen.
  assert.ok(hidden === null || hidden.why !== '不在摘要中，只在归档里')
})

test('a probe reports which turn it came from', () => {
  const archive = archiveWith([{ index: 7, parts: [{ kind: 'tool_result', error: true, text: 'Error: something specific failed here' }] }])
  assert.equal(chooseProbe({ archive, summary: '' }).turn, 7)
})

test('an empty archive yields no probe rather than a fabricated one', () => {
  assert.equal(chooseProbe({ archive: archiveWith([]), summary: '' }), null)
  assert.equal(chooseProbe({ archive: null, summary: '' }), null)
})

test('the question asks for provenance and forbids guessing', () => {
  const probe = { kind: 'error', text: 'Error: ENOENT opening the file', turn: 1 }
  const q = buildProbeQuestion(probe)
  assert.match(q, /原文/)
  assert.match(q, /哪个会话/)
  assert.match(q, /第几轮/)
  assert.match(q, /不要猜/)
})

test('the question caps how much searching is allowed', () => {
  // Without a budget the agent narrows its query forever: a real run made 39
  // relay calls without converging and hit the timeout.
  const q = buildProbeQuestion({ kind: 'command', text: 'which magick convert ffmpeg', turn: 3 })
  assert.match(q, /最多调用 3 次/)
})

test('the question gives a seed term to search with', () => {
  const q = buildProbeQuestion({ kind: 'command', text: 'which magick convert ffmpeg 2>&1', turn: 3 })
  assert.match(q, /relay_search\(query="[a-z]+"/i)
})

test('the baseline question does not name a tool it does not have', () => {
  // Telling a tool-less agent to use relay_search made it retry a missing tool
  // until the run timed out.
  const q = buildProbeQuestion({ kind: 'error', text: 'Error: x', turn: 1 }, { hasRelay: false })
  assert.ok(!/relay_search/.test(q), 'must not reference an unavailable tool')
  assert.match(q, /不要查找文件/)
})

test('the seed term prefers an identifier over a common word', () => {
  // "which" alone matches hundreds of turns and tells the agent nothing.
  assert.notEqual(seedTerm({ text: 'which magick convert ffmpeg 2>&1' }), 'which')
  assert.match(seedTerm({ text: 'which magick convert ffmpeg 2>&1' }), /magick|convert|ffmpeg/)
})

test('no seed is invented when the probe has no usable term', () => {
  assert.equal(seedTerm({ text: '' }), '')
  assert.equal(seedTerm(null), '')
})

/* ------------------------------------------------------------- grading */

const PROBE = { kind: 'error', text: 'Error: ENOENT no such file or directory, open C:\\data\\file.docx', turn: 3 }

test('an exact quote is recovered', () => {
  assert.equal(recoveredFrom(`找到：${PROBE.text}`, PROBE).recovered, true)
})

test('a paraphrase close enough is recovered', () => {
  const answer = '报错是 ENOENT no such file or directory，打开 C:\\data\\file.docx 时失败'
  assert.equal(recoveredFrom(answer, PROBE).recovered, true)
})

test('an unrelated answer is not recovered', () => {
  assert.equal(recoveredFrom('我没找到相关记录。', PROBE).recovered, false)
})

test('"the answer is 74 tests passing" does not pass as the probe', () => {
  // A plausible-looking but unrelated number must not be graded as success.
  assert.equal(recoveredFrom('当时 74 个测试全部通过。', PROBE).recovered, false)
})

test('an empty answer is not recovered', () => {
  assert.equal(recoveredFrom('', PROBE).recovered, false)
  assert.equal(recoveredFrom(null, PROBE).recovered, false)
})

test('the ratio is reported so a near miss is visible', () => {
  const r = recoveredFrom('ENOENT 打开了 file.docx', PROBE)
  assert.ok(r.ratio > 0 && r.ratio < 1, 'a partial match should show a partial ratio')
})

/* ------------------------------------------------------- tool observation */

test('relay tool calls are observed from the transcript, not the answer', () => {
  const turns = [
    { parts: [{ kind: 'tool_call', tool: 'mcp__sessionbus__relay_search' }] },
    { parts: [{ kind: 'tool_call', tool: 'mcp__sessionbus__relay_archive' }] },
    { parts: [{ kind: 'tool_call', tool: 'Bash' }] },
  ]
  const r = usedRelayTools(turns)
  assert.equal(r.count, 2)
  assert.deepEqual(r.tools.sort(), ['mcp__sessionbus__relay_archive', 'mcp__sessionbus__relay_search'])
})

test('no tool calls means zero, so a claim without action is visible', () => {
  assert.equal(usedRelayTools([]).count, 0)
  assert.equal(usedRelayTools(null).count, 0)
})

/* ---------------------------------------------------------------- verdict */

const run = (answer, relayCalls = 0) => ({ answer, relay: { count: relayCalls, tools: [] } })

test('B recovering what the baseline cannot is a pass', () => {
  const s = summarize({
    probe: PROBE,
    a: run(PROBE.text),
    b: run(`查到了：${PROBE.text}`, 2),
    baseline: run('找不到'),
  })
  assert.equal(s.verdict.ok, true)
  assert.equal(s.b.recovered, true)
  assert.equal(s.baseline.recovered, false)
})

test('B failing to recover is a fail, and says so', () => {
  const s = summarize({ probe: PROBE, a: run(PROBE.text), b: run('我不确定'), baseline: run('不知道') })
  assert.equal(s.verdict.ok, false)
  assert.match(s.verdict.reason, /未能找回/)
})

test('a probe the baseline also answers is declared invalid', () => {
  // If a model with no context can answer it, the probe cannot distinguish
  // transfer from a lucky guess.
  const s = summarize({
    probe: PROBE,
    a: run(PROBE.text),
    b: run(PROBE.text),
    baseline: run(`大概是 ${PROBE.text}`),
  })
  assert.equal(s.verdict.ok, false)
  assert.match(s.verdict.reason, /探针无效/)
})

test('the verdict reports how many relay calls B made', () => {
  const s = summarize({ probe: PROBE, a: run(PROBE.text), b: run(PROBE.text, 3), baseline: run('不') })
  assert.match(s.verdict.reason, /3 次/)
})

test('a missing probe produces a refusal, not a pass', () => {
  const s = summarize({ probe: null, a: run('x'), b: run('x'), baseline: run('x') })
  assert.equal(s.verdict.ok, false)
})

/* ---------------------------------------------------------------- table */

test('the table shows all three conditions', () => {
  const s = summarize({ probe: PROBE, a: run(PROBE.text), b: run(PROBE.text, 1), baseline: run('不') })
  const table = renderTable(s)
  assert.match(table, /A（原始会话）/)
  assert.match(table, /B（交接包 \+ relay 工具）/)
  assert.match(table, /基线（无交接）/)
  assert.match(table, /relay 调用/)
})

test('the table aligns Chinese and Latin text', () => {
  // East Asian characters are two columns wide; ignoring that makes the table
  // unreadable, which defeats the point of printing one. Width is measured the
  // way a terminal does, not by counting characters.
  const s = summarize({ probe: PROBE, a: run(PROBE.text), b: run('x'), baseline: run('y') })
  const width = (line) => {
    let w = 0
    for (const ch of line) {
      w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1
    }
    return w
  }
  const lines = renderTable(s).split('\n').filter((l) => l.trim())
  const widths = new Set(lines.map(width))
  assert.equal(widths.size, 1, `all rows must be the same display width, got ${[...widths].join(', ')}`)
})

/* --------------------------------------------------------- stream parsing */

test('the final answer comes from the result event', () => {
  const stream = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }),
    JSON.stringify({ type: 'result', result: 'final answer' }),
  ].join('\n')
  assert.equal(parseStream(stream).answer, 'final answer')
})

test('tool calls are pulled out of the assistant stream', () => {
  const stream = [
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'mcp__sessionbus__relay_search', input: { query: 'x' } }] },
    }),
    JSON.stringify({ type: 'result', result: 'done' }),
  ].join('\n')
  const parsed = parseStream(stream)
  assert.equal(parsed.toolCalls.length, 1)
  assert.equal(parsed.toolCalls[0].input.query, 'x')
})

test('a malformed line does not lose the rest of the stream', () => {
  const stream = ['not json', JSON.stringify({ type: 'result', result: 'ok' })].join('\n')
  assert.equal(parseStream(stream).answer, 'ok')
})

test('an empty stream yields an empty answer', () => {
  assert.equal(parseStream('').answer, '')
  assert.equal(parseStream(null).answer, '')
})
