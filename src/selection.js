// Turn a hand-picked selection into a context block an agent can be given.
//
// The three ways of picking are different on purpose, and the differences are the
// reason each exists:
//
//   - a text fragment from the transcript: for a compiler error, a decision
//     sentence, a command. The reason is usually that the exact words matter,
//     and a summary would have softened them.
//   - a branch of the mind map: for a whole line of reasoning. The map is a
//     summary structure, so picking a branch is picking "all of this", which is
//     the opposite of picking one sentence.
//   - a whole session, which the existing handoff already covers.
//
// All three end up as one Markdown block, because there is one delivery path
// (`inject`) and giving it a second shape would mean two behaviours to keep in
// step. What this module adds is provenance: every item records which session and
// which turn it came from, so the agent receiving it can check the original
// rather than take the excerpt on trust.
//
// The output is deliberately not a handoff packet. A packet is a compression with
// a beginning and an end; this is a selection, and calling it a packet would
// invite the receiving agent to treat it as complete.

import { redact } from './redact.js'

/**
 * Build the block from a list of picks.
 *
 * @param {object} options
 * @param {Array<{kind: 'text'|'branch', harness: string, session: string,
 *   title?: string, text: string, turns?: number[], label?: string}>} options.picks
 * @param {string} [options.note] Free text from the user, placed first: it is the
 *   instruction that the selection supports, not the other way round.
 * @returns {{markdown: string, chars: number, redactions: number}}
 */
export function buildSelection({ picks = [], note = '', config = null } = {}) {
  const clean = picks
    .map((pick) => normalizePick(pick))
    .filter((pick) => pick && pick.text.trim())

  const body = []
  body.push('# 选中的上下文')
  body.push('')
  body.push('以下内容由用户在 rakko-memo 面板中手动选中，**不是**完整的交接包。')
  body.push('它可能只是某个会话的一小段；需要更多细节时用 `relay_archive` 按轮次读取原文。')
  body.push('')

  if (note.trim()) {
    body.push('## 用户说明')
    body.push('')
    body.push(note.trim())
    body.push('')
  }

  body.push(`## 选中内容（${clean.length} 项）`)
  body.push('')

  clean.forEach((pick, index) => {
    const where = `${pick.harness}:${pick.session}`
    const label = pick.label ? ` — ${pick.label}` : ''
    body.push(`### ${index + 1}. ${where}${label}`)
    body.push('')
    // Provenance next to every excerpt. An excerpt whose origin is unknown cannot
    // be checked, and an unchecked excerpt is the thing this project exists to
    // avoid presenting as fact.
    const turns = pick.turns?.length ? `第 ${pick.turns.map((t) => t + 1).join('、')} 轮` : null
    if (turns) body.push(`来源：${turns}`, '')
    body.push(pick.text.trim())
    body.push('')
  })

  if (clean.length === 0) {
    body.push('（没有选中任何内容）', '')
  }

  body.push('## 如何深入')
  body.push('')
  body.push('```')
  const harnesses = [...new Set(clean.map((p) => p.harness))]
  for (const harness of harnesses) {
    body.push(`relay_archive(harness="${harness}", session="<上面的 session id>", around=<轮次>, before=3, after=6)`)
  }
  body.push('relay_search(query="关键词", harness="<harness>")')
  body.push('```')
  body.push('')

  const { text, hits } = redact(body.join('\n'))
  return {
    markdown: text,
    chars: text.length,
    redactions: hits.reduce((n, h) => n + h.count, 0),
    // How many picks survived filtering. Returned rather than left for the caller
    // to infer from the text: an empty render still contains the "选中内容"
    // heading, so a caller checking for that heading would send an empty block.
    count: clean.length,
    sources: clean.map(({ harness, session }) => ({ harness, session })),
  }
}

/**
 * Accept a pick from either the browser or a test, and reject the ones that
 * cannot be attributed.
 *
 * A pick with no harness or session is dropped rather than rendered without
 * provenance: an excerpt with no origin is exactly the untraceable claim the
 * wiki rules exist to prevent.
 */
function normalizePick(pick) {
  if (!pick || typeof pick !== 'object') return null
  const kind = pick.kind === 'branch' ? 'branch' : 'text'
  const harness = String(pick.harness ?? '').trim()
  const session = String(pick.session ?? '').trim()
  if (!harness || !session) return null
  const text = String(pick.text ?? '')
  if (!text.trim()) return null
  const turns = Array.isArray(pick.turns)
    ? pick.turns.map(Number).filter((n) => Number.isInteger(n) && n >= 0)
    : []
  return {
    kind,
    harness,
    session,
    title: pick.title ? String(pick.title) : null,
    label: pick.label ? String(pick.label) : null,
    text,
    turns,
  }
}

/**
 * A pick for a selected stretch of transcript text.
 *
 * Kept as a named constructor rather than an object literal at the call site so
 * the shape is defined in one place, and so the client and the server cannot
 * drift into slightly different field names.
 */
export function textPick({ harness, session, title, text, turns, label }) {
  return normalizePick({ kind: 'text', harness, session, title, text, turns, label })
}

/** A pick for a mind-map branch, which is a summary subtree rather than a quote. */
export function branchPick({ harness, session, title, text, turns, label }) {
  return normalizePick({ kind: 'branch', harness, session, title, text, turns, label })
}
