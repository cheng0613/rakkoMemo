// Status machine: decides, for every mirrored session, whether a handoff is
// worth suggesting. This is what turns "a list of sessions" into "tell me when
// to hand over".

import { contextRatio } from './schema.js'

export const NEAR_FULL_RATIO = 0.85
export const IDLE_AFTER_MS = 5 * 60 * 1000

/** Text patterns that mean the harness could not continue. */
const QUOTA_PATTERNS = [
  /\b429\b/,
  /quota/i,
  /insufficient[\s_-]?(credit|balance|funds)/i,
  /credit balance is too low/i,
  /rate[\s_-]?limit/i,
  /billing/i,
  /余额不足/,
  /额度/,
  /配额/,
  /exceeded your current/i,
  /usage limit/i,
]

const ABORT_PATTERNS = [/aborted/i, /MessageAbortedError/, /interrupted by user/i, /cancel(l)?ed by user/i]

/**
 * Collect only the text a harness itself produced as a failure signal.
 *
 * Deliberately narrow: scanning whole tool outputs for words like "interrupted"
 * produces false positives, because an agent's own command output routinely
 * echoes such words (a transcript can contain this very source file). So we
 * look at three places only: parts flagged as errors, the harness's error
 * field, and short status text on a tool result.
 */
function failureText(turns) {
  const chunks = []
  for (const turn of turns) {
    for (const part of turn.parts) {
      if (part.kind !== 'tool_result') continue
      if (part.error) chunks.push(part.text || '')
      // A successful tool result that merely mentions an error is not an error,
      // but a short one is likely a status line rather than program output.
      const text = part.text || ''
      if (!part.error && text.length > 0 && text.length < 200) chunks.push(text)
    }
  }
  return chunks.join('\n')
}

/**
 * Error text the harness attached to a turn, if the manifest exposed one.
 * Adapter-specific fields arrive as `turn.error`.
 */
function harnessErrorText(turns) {
  const chunks = []
  for (const turn of turns) {
    if (typeof turn.error === 'string') chunks.push(turn.error)
    else if (turn.error && typeof turn.error === 'object') {
      chunks.push(turn.error.message || turn.error.name || JSON.stringify(turn.error))
    }
  }
  return chunks.join('\n')
}

/**
 * @param {object} session Normalized session.
 * @param {object[]} [turns] Transcript, newest last.
 * @param {object} [signals] Harness-specific hints from the manifest.
 * @param {number} [now]
 */
export function classify(session, turns = [], signals = {}, now = Date.now()) {
  const reasons = []
  let state = 'idle'

  const ratio = contextRatio(session)
  if (ratio !== null && ratio >= NEAR_FULL_RATIO) {
    state = 'near_full'
    reasons.push(`context ${Math.round(ratio * 100)}% full`)
  }

  const signalText = `${failureText(turns)}\n${harnessErrorText(turns)}`

  if (QUOTA_PATTERNS.some((re) => re.test(signalText))) {
    state = 'quota_dead'
    reasons.push('quota / billing error in recent turns')
  } else if (ABORT_PATTERNS.some((re) => re.test(signalText))) {
    state = 'stalled'
    reasons.push('last turn was aborted')
  } else if (turns.length > 0) {
    const last = turns[turns.length - 1]
    const failed = last.parts.some((part) => part.kind === 'tool_result' && part.error)
    if (failed && state !== 'near_full') {
      state = 'stalled'
      reasons.push('last tool call failed')
    }
  }

  if (signals.running) {
    state = state === 'idle' ? 'running' : state
    reasons.push('a turn is in flight')
  } else if (state === 'idle' && session.updatedAt) {
    const age = now - session.updatedAt
    if (age < IDLE_AFTER_MS) state = 'active'
  }

  return {
    state,
    reasons,
    ratio,
    // A session is worth handing over when continuing it in place is unlikely
    // to work: no context left, no credit left, or it stopped mid-flight.
    handoffSuggested: ['near_full', 'quota_dead', 'stalled'].includes(state),
  }
}

export const STATE_LABELS = {
  running: '运行中',
  active: '活跃',
  idle: '空闲',
  near_full: '上下文将满',
  quota_dead: '额度耗尽',
  stalled: '中断',
}

export const STATE_ORDER = ['quota_dead', 'near_full', 'stalled', 'running', 'active', 'idle']
