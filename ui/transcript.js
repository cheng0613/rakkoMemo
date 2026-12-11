// Which turns are worth reading first.
//
// A session opened here starts at its first turn, and on this machine the first turn
// of a Cindy session is not a message - it is 8,844 characters of host preamble:
// `<cindy-extra-writable-directories>`, "You are participating as yourself in a
// Cindy group chat", an `<untrusted-data>` blob naming the participants. The sentence
// the user actually typed comes later, below the fold.
//
// One turn of 78, 5% of the transcript's characters, holding the whole first screen.
// Proportion is the wrong measure there: the cost is that every visit begins with
// scrolling past machine text to find out what the session is about.
//
// Nothing is dropped. A folded turn renders inside a `<details>`, so the text is one
// click away - a transcript that silently omitted turns would be a worse tool than
// one that shows all of them in order.

/**
 * Markers that introduce host text rather than a person's words.
 *
 * This mirrors the rules in `src/title.js`, which are the measured ones: they were
 * derived by classifying all 730 sessions on this machine. It cannot import that
 * module - the browser is served only from `ui/`, and `src/` is Node code - so the
 * two are kept aligned by a test that runs both over the same strings and fails if
 * they disagree about what is machine text. Duplication with a guard is worse than
 * a shared module and better than two implementations that drift.
 *
 * Kept narrow on purpose: an angle-bracket prefix, a bracket label that is known to
 * wrap host text, and the group-chat preamble. A `[image]` or `[Schedule]` marker is
 * NOT here, because real text follows those.
 */
const MACHINE_LABELS = new Set([
  'UI language',
  '客户端说明',
  'Session fork',
  'Session handoff',
  'Task delivery',
  '系统',
  // The slash is part of the label: title.js matches `/learn`, not `learn`.
  '/learn',
])

const BRACKET_LEAD = /^\[([^\]]{0,60})\]\s*/

/** The postfix `truncate()` appends, meaningless once the text is being judged. */
const TRUNCATION = /…?\s*\(\+\d+ chars\)$/

/**
 * Does this text contain nothing a person typed?
 *
 * Only the prefix is inspected: a preamble is at the start, and scanning the whole
 * of an 8KB turn for markers would find the agent's own output quoting them.
 */
export function isMachineText(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return true
  if (/^<[a-z][\w-]*[\s>]/i.test(text)) return true
  if (/^You are participating\b/i.test(text)) return true
  const bracket = BRACKET_LEAD.exec(text)
  if (bracket && MACHINE_LABELS.has(bracket[1].split('·')[0].trim())) return true
  // A truncation tail alone is not speech either - the real content was cut away.
  return TRUNCATION.test(text) && text.replace(TRUNCATION, '').trim().length < 2
}

/**
 * Is this turn only machine text, with nothing of the user's own in it?
 *
 * Every `user` part must be machine for the turn to fold: one real sentence anywhere
 * and the turn is content. A turn with no `user` part is an agent turn or a tool
 * result, which is not this question - it renders normally.
 */
export function isMachineTurn(turn) {
  const userParts = (turn?.parts || []).filter((part) => part.kind === 'user')
  if (userParts.length === 0) return false
  return userParts.every((part) => isMachineText(part.text))
}

/**
 * Pair each turn with whether to fold it.
 *
 * The decision is only open-or-folded, never drop - see the top of this file.
 */
export function markTurns(turns, { foldMachine = true } = {}) {
  // `Array.isArray` rather than `turns || []`: a caller that passes a non-array
  // (a string, a number) would otherwise throw on `.map`, and this is called from a
  // render path where a throw blanks the pane.
  const list = Array.isArray(turns) ? turns : []
  return list.map((turn, index) => ({
    turn,
    index,
    folded: foldMachine && isMachineTurn(turn),
    chars: (turn.parts || []).reduce((sum, part) => sum + (part.text?.length ?? 0), 0),
  }))
}

/** How many turns are folded and how much text they hold, for the summary line. */
export function foldedSummary(marked) {
  const folded = (Array.isArray(marked) ? marked : []).filter((m) => m.folded)
  return {
    count: folded.length,
    chars: folded.reduce((sum, m) => sum + m.chars, 0),
  }
}
