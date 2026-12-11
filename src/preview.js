// A one-line idea of what a session is about, taken from its own text.
//
// A title is the first thing the user typed, which is often a request rather than a
// description: four sessions on this machine are all titled `rakkoMemo`, and three
// are all titled `新项目实施方案决策群`. A reader cannot choose between those.
//
// The last substantive reply answers "how did this go", which is what a person
// actually decides on. Cindy does exactly this - its session list carries
// `list_preview` with the role that produced it - and it is the reason its list is
// readable without a model.
//
// Deliberately NOT a summary. A summary needs a model, costs about thirty seconds
// per session, and would be wrong the moment the session moved. This reads what is
// already there.
//
// The cost is the reason this is in its own module with a narrow signature: it is
// the only part of grouping that opens a transcript, so it has to be called for one
// visible group at a time and never for the whole machine.

/** Where a preview came from, so the UI can label it rather than imply a summary. */
export const PREVIEW_SOURCES = {
  /** A reply the agent wrote. */
  REPLY: 'reply',
  /** The user's own last message. */
  USER: 'user',
}

const MAX_CHARS = 80

/**
 * Collapse text to one line of at most `max` characters.
 *
 * Newlines and runs of spaces become single spaces first: a reply that opened with a
 * list would otherwise render as `- one` with the rest hidden, which says less than
 * a truncated sentence.
 *
 * The ellipsis is only added when something was actually cut, so a short preview
 * does not look like it is hiding the end of a thought.
 */
export function compact(text, max = MAX_CHARS) {
  const flat = String(text ?? '')
    // Markdown is stripped rather than shown. The preview is one line in a list row,
    // where `**` reads as noise and `##` as a typo; the reader wants the sentence, not
    // the formatting. Measured on this machine: 2 of 47 stored previews were nothing
    // but markup (`** harness ** ##`), which is what the emptiness check catches.
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, '') // links: the URL is longer than the words
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*>]\s+/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max)}…`
}

/**
 * A preview straight from a stored field, when the harness already computed one.
 *
 * Cindy keeps `list_preview` and `list_preview_role` on the session row, so reading
 * it costs nothing where reading a transcript would cost a file. Used when present
 * and ignored when not.
 */
export function previewFromField(value, role = null, { max = MAX_CHARS } = {}) {
  const text = compact(value, max)
  if (!text) return null
  return {
    text,
    source: role === 'user' ? PREVIEW_SOURCES.USER : PREVIEW_SOURCES.REPLY,
    role,
  }
}
