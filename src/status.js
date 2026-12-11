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
 * Text that marks a session the user deliberately stopped.
 *
 * `[Request interrupted by user]` is written when someone presses stop. Counting
 * that as a loose end is wrong: it is the one case where the absence of a reply
 * is the answer the user wanted.
 */
const DELIBERATE_STOP = /^\s*\[\s*request interrupted by user/i

/**
 * The last thing said that was actually speech.
 *
 * Tool calls and results are skipped, so a transcript ending in a tool result
 * reports the user turn underneath it. That is the useful reading: the tool ran,
 * no reply was ever delivered, so the user's message went unanswered. Reporting
 * it as answered because a tool happened to run would hide exactly the sessions
 * that stopped mid-work.
 *
 * This is decided structurally rather than by looking for words in the text,
 * because an agent's own output routinely contains words like "aborted" - a
 * session can contain this very file.
 */
function lastSpeaker(turns) {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const parts = (turns[i].parts || []).filter((part) => part.kind === 'user' || part.kind === 'assistant')
    if (parts.length > 0) return parts[parts.length - 1]
  }
  return null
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
    // Did the agent ever answer the last thing the user said?
    //
    // This is the property a person means by "unfinished", and it is structural:
    // the transcript ends without a reply being delivered, so the user's message
    // went unanswered. A trailing tool result counts as unanswered too - the work
    // started and then stopped, which is the case worth surfacing.
    //
    // It is reported separately from `stalled` because the two barely overlap -
    // measured on 730 sessions here, only 12 of the 21 `stalled` ones had actually
    // gone unanswered, while 87 sessions that ended unanswered were labelled
    // `idle`. A failed tool result says something went wrong; it does not say
    // whether the user got an answer.
    unanswered: lastSpeaker(turns)?.kind === 'user',
    // The user pressed stop. Not a loose end, and worth saying so rather than
    // letting the session look abandoned.
    interrupted: DELIBERATE_STOP.test(String(lastSpeaker(turns)?.text ?? '')),
    // A session is worth handing over when continuing it in place is unlikely to
    // work: no context left, or no credit left. `stalled` used to be included and
    // should not be - it fires on any failed tool result, including a routine
    // permission denial or a harness that was closed mid-call. Resuming one of
    // those works; handing it off is not what the failure calls for. The user's
    // own unfinished request is `unanswered`, which is a reason to continue the
    // session, not to leave it.
    handoffSuggested: ['near_full', 'quota_dead'].includes(state),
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
