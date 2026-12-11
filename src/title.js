// Session titles: what the list shows, and why a raw title is often not usable.
//
// A session's title is normally the first user message, which is a sentence a
// person wrote. On this machine that is true of about 70% of sessions. The rest
// begin with text the host appended around the user's message, so the title is
// a machine preamble that says nothing about what the session is about:
//
//   <cindy-extra-writable-directories> The user explicitly allowed…
//   [UI language] System note appended each turn. This is not a user message…
//   [Session fork · internal context] This conversation was forked by the user…
//   You are participating as yourself in a Cindy group chat…
//
// A list built on those titles is unreadable, and so is the wiki page that takes
// its heading from them. The rules below were derived by classifying all 730
// sessions on this machine, not by guessing at what hosts might do.
//
// Two things this module deliberately does NOT do:
//
//   - It never invents a title. When there is nothing human to show, it says so
//     and the caller supplies a fallback; a fabricated summary in the list is
//     worse than an honest blank.
//   - It never drops real user text to remove a prefix. `[image] 训练内容阶段配置…`
//     keeps the sentence, because that sentence is the title.
/**
 * Bracket labels whose remainder is ALSO machine text.
 *
 * Matched by extracting the label and comparing it to this set, not by
 * alternation over the whole prefix: `[Session fork · internal context]` has a
 * separator inside the brackets, which an alternation ending at `]` never
 * matched. A label here means the whole title is unusable - nothing after it is
 * the user's own words.
 */
const MACHINE_LABELS = new Set([
  // 45 sessions
  'UI language',
  // 3 sessions
  '客户端说明',
  // 4 sessions: `[Session fork · internal context]`, `[Session handoff · internal context]`
  'Session fork',
  'Session handoff',
  // 3 sessions
  'Task delivery',
  // 3 sessions
  '系统',
  // 1 session: the remainder is an instruction to the agent
  '/learn',
])

/** A leading `[label]`, capturing the label. */
const BRACKET_LEAD = /^\[([^\]]{0,60})\]\s*/

/**
 * Leading angle-bracket blocks that are machine text end to end.
 *
 * 40 sessions on this machine: `<cindy-extra-writable-directories>`,
 * `<prior_task_context>`, `<skill>`. Unlike a bracket label, the tag name alone
 * is enough - these are host-injected blocks, never something a person typed.
 */
const MACHINE_ANGLE = /^<[a-z][\w-]*[\s>]/i

/** 6 sessions: a group-chat preamble rather than a message. */
const MACHINE_PROSE = /^You are participating\b/i

/**
 * Leading markers that precede real user text. The marker is dropped and the
 * sentence after it is kept - this is the difference between a list that is
 * readable and one that is not.
 *
 *   [image] 训练内容阶段配置需要重构  ->  训练内容阶段配置需要重构
 *   [Schedule] Osica · 整理记忆      ->  Osica · 整理记忆
 */
const HUMAN_LABELS = new Set(['image', '消息来源', 'From Orca Lead', 'Schedule', 'Learn'])

/** A plugin invocation: `$opendesign /unslop 角色页面ui重构` keeps the request. */
const COMMAND_LEAD = /^\$[\w-]+\s/

/** Trailing blocks the host appended after the user's own words. */
const TRAILING = [
  // 4 sessions: the user's sentence, then an image reference dump
  /\s*<cindy-[a-z-]+[\s>][\s\S]*$/i,
  /<prior_task_context[\s>][\s\S]*$/i,
  /<skill[\s>][\s\S]*$/i,
  // `$opendesign … [插件指令] 用户以 $opendesign 显式点名插件…`
  /\s*\[插件指令\][\s\S]*$/,
  // A bridge note appended to a lead's message.
  /\s*---\s*\(Bridge note[\s\S]*$/i,
]

/** The suffix `truncate()` adds. Meaningless once the title is cleaned. */
const TRUNCATION_MARK = /…?\s*\(\+\d+ chars\)$/

/** Why a title came out the way it did, so the UI can be honest about it. */
export const TITLE_SOURCES = {
  /** The user wrote it. */
  OWN: 'own',
  /** A label the host put in front of the user's words; the words are kept. */
  MARKER: 'marker',
  /** A plugin command; the command is dropped, the request is kept. */
  COMMAND: 'command',
  /** Machine text only. There is no title to show. */
  MACHINE: 'machine',
  /** No title at all. */
  EMPTY: 'empty',
}

const strip = (text, patterns) => {
  let out = text
  for (const pattern of patterns) {
    out = out.replace(pattern, '')
    if (out !== text) break
  }
  return out
}

/**
 * The head of a bracket label, before any `·` qualifier.
 *
 * `[Session fork · internal context]` and `[Session handoff · internal context]`
 * are the same kind of thing, and the qualifier varies; the head is what
 * identifies them. A label with no `·` is its own head.
 */
const labelHead = (label) => label.split('·')[0].trim()

/**
 * Is this whole title machine text, with nothing of the user's to keep?
 */
function isMachineWhole(text) {
  if (MACHINE_ANGLE.test(text)) return true
  if (MACHINE_PROSE.test(text)) return true
  const bracket = text.match(BRACKET_LEAD)
  if (bracket && MACHINE_LABELS.has(labelHead(bracket[1]))) return true
  return false
}

/**
 * Reduce a raw title to what a person would recognise as the session's subject.
 *
 * Returns `{ title, source }`. `title` is null when nothing human survived,
 * which is a real answer and not a failure - the caller decides what to show
 * instead. Never throws, never returns undefined.
 */
export function cleanTitle(raw) {
  const original = String(raw ?? '')
  let text = original.replace(/\s+/g, ' ').trim()
  if (text === '') return { title: null, source: TITLE_SOURCES.EMPTY }

  // Machine text end to end: nothing to salvage, and stripping the marker would
  // leave a machine sentence pretending to be a title.
  if (isMachineWhole(text)) {
    return { title: null, source: TITLE_SOURCES.MACHINE }
  }

  let source = TITLE_SOURCES.OWN
  const bracket = text.match(BRACKET_LEAD)
  if (bracket && HUMAN_LABELS.has(labelHead(bracket[1]))) {
    text = text.slice(bracket[0].length)
    source = TITLE_SOURCES.MARKER
  }

  // A bare command with nothing after it names no subject. `COMMAND_LEAD`
  // requires trailing whitespace, so this is checked separately.
  if (/^\$[\w-]+$/.test(text)) return { title: null, source: TITLE_SOURCES.MACHINE }

  const withoutCommand = text.replace(COMMAND_LEAD, '')
  if (withoutCommand !== text) {
    text = withoutCommand
    // A command with nothing after it is not a title.
    if (text.trim() === '') return { title: null, source: TITLE_SOURCES.MACHINE }
    source = TITLE_SOURCES.COMMAND
  }

  text = strip(text, TRAILING).replace(TRUNCATION_MARK, '').replace(/\s+/g, ' ').trim()

  // What is left must still look like a title: a leftover `---` or a bare
  // bracket is a machine fragment, not a subject.
  if (text === '' || /^[-—\s]*$/.test(text) || text.length < 2) {
    return { title: null, source: TITLE_SOURCES.MACHINE }
  }
  return { title: text, source }
}

/**
 * Directory names that are storage addresses, not project names.
 *
 * 116 of the 730 sessions on this machine had a Cindy dialogue UUID as the last
 * segment of their working directory (`…/dialogues/2026-12-11/7865fa53-…`),
 * because that is where Cindy keeps a conversation rather than where the work
 * happened. A UUID in a title is worse than a blank: it looks like a name, so a
 * reader assumes someone chose it.
 *
 * Numbers are included for the same reason: `c:/Users/chiaki/CodeBuddy/20260918151404`
 * is a timestamp, and a date is not a subject.
 */
const ADDRESS_SEGMENT = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{16,}$/i,
  /^\d+$/,
  // `…/dialogues/2026-12-11/<uuid>` is the shape Cindy stores a conversation in.
  // A date is when the work happened, not what it was about.
  /^\d{4}-\d{2}-\d{2}$/,
]

/**
 * Directory names that hold sessions rather than name a project, so a path that
 * ends in one is one level short of an answer.
 */
const CONTAINER_SEGMENT = new Set(['dialogues', 'dialogue', 'sessions', 'session', 'messages', 'history', 'chats', 'threads'])

/**
 * A UUID appended to a real name, with a separator.
 *
 * Cindy names a project directory `<project>-<uuid>` and a dialogue
 * `<project>-<uuid>`. The project name is the part a person recognises and the
 * UUID is disambiguation, so the head is kept and the tail dropped. 17 sessions
 * on this machine pointed at a directory of exactly this shape.
 */
const NAME_WITH_UUID = /^(.+?)[-_.][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A date as a path segment. Its presence is what tells a storage layout apart
 * from a project layout.
 */
const DATE_SEGMENT = /^\d{4}-\d{2}-\d{2}$/

/**
 * A short, honest label for a session that has no usable title.
 *
 * The project directory is the best available answer - it is where the work
 * happened and it is never machine prose. But only when its last segment is
 * actually a name: a UUID or a timestamp names storage, not work, and using one
 * produces a label that looks chosen when nothing was.
 *
 * Walks up past storage segments, and stops entirely if the segments it passed
 * were date-partitioned (`…/dialogues/2026-12-11/<uuid>`). A date in the path is
 * the signature of a store that files conversations by day, not of a project
 * directory - so walking up from there lands on `owners` or `AppData`, which are
 * no more a subject than the UUID was. When nothing usable remains, the harness
 * name is all that is true; a shaped guess here would be a fabricated title by
 * another route.
 */
export function fallbackTitle({ cwd = null, harness = null } = {}) {
  const fallback = harness ? `${harness} 会话` : '未命名会话'
  if (!cwd) return fallback
  const segments = String(cwd).split(/[\\/]+/).filter(Boolean)
  let sawDate = false
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i]
    if (DATE_SEGMENT.test(segment)) sawDate = true
    if (CONTAINER_SEGMENT.has(segment.toLowerCase())) continue
    // `<project>-<uuid>` names a project with disambiguation attached, so the
    // head is kept even though the whole segment looks like an address.
    const named = NAME_WITH_UUID.exec(segment)
    if (named) return sawDate ? fallback : named[1]
    if (ADDRESS_SEGMENT.some((pattern) => pattern.test(segment))) continue
    return sawDate ? fallback : segment
  }
  return fallback
}

/**
 * The title to show for a session, with its provenance.
 *
 * `raw` is kept on the result so nothing is lost: a caller that needs the
 * original text still has it.
 */
export function displayTitle(session) {
  const raw = session?.title ?? null
  const { title, source } = cleanTitle(raw)
  return {
    raw,
    title: title ?? fallbackTitle(session ?? {}),
    source,
    /** True when `title` is a fallback rather than anything anyone wrote. */
    isFallback: title === null,
  }
}
