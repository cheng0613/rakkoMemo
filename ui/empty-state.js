// What an empty screen has to tell apart.
//
// The pane used to answer every empty case with one sentence - "还没读到会话。检查
// 「来源」里有没有可读的 harness" - and that was wrong for all of them, because the
// three cases need different things done:
//
//   unreadable  a source was found and could not be parsed. Something is there and
//               it is broken, so the error is the useful part.
//   absent      a source was looked for and is not there. Normal on a machine where
//               that agent was never installed; the fix is to use the agent once.
//   readable    sources read fine and hold nothing. Newly installed, most likely.
//
// Only the first is a defect. Telling them apart is the whole job, and it is a pure
// function so it can be tested without a DOM - unlike the rendering around it, which
// is a sequence of textContent assignments that a screenshot is better at checking.

/**
 * The manifest's own wording for "looked in the documented places, found nothing".
 *
 * Matched as a value rather than a substring: an error carrying extra detail should
 * be treated as a real failure, not quietly filed under "not installed".
 */
export const ABSENT = 'storage not found'

/**
 * Sort sources into the three states.
 *
 * A source with no `error` at all is filed as absent: `harnessStatus` reports
 * `ok: false` with a null error when a probe could not explain itself, and the
 * honest reading of an unexplained failure is "nothing to read" rather than "the
 * storage is corrupt".
 */
export function classifySources(harnesses) {
  const list = Array.isArray(harnesses) ? harnesses : []
  return {
    unreadable: list.filter((h) => !h.ok && h.error && h.error !== ABSENT),
    absent: list.filter((h) => !h.ok && (!h.error || h.error === ABSENT)),
    readable: list.filter((h) => h.ok),
  }
}

/**
 * Which empty case this is, as a single value the renderer can switch on.
 *
 * Returned rather than left to the caller's `if` chain so that the ordering is
 * decided in one place: a source that is broken outranks one that is missing,
 * because a broken one is the only case where something has gone wrong.
 */
export function emptyCase(harnesses) {
  const list = Array.isArray(harnesses) ? harnesses : []
  if (list.length === 0) return 'no-manifests'
  const { unreadable, readable } = classifySources(list)
  if (unreadable.length > 0) return 'unreadable'
  if (readable.length === 0) return 'absent'
  return 'empty'
}
