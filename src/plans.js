// Plans: what the previous session was actually working through.
//
// Why this exists. A handoff packet used to describe a session as one flat
// "current status" plus a "not finished" list. For a real project that is not
// what the work looks like - there are several lines of work, each at its own
// stage, and collapsing them loses the single most useful thing an incoming
// agent needs: what is it supposed to pick up, and what else is in flight.
//
// Two sources, in order of reliability:
//
//   structured  a todo list the agent already maintained (OpenCode's `todo`
//               table, a `todowrite` call). Exact, but only exists in sessions
//               that used such a tool - on this machine that is one harness.
//   inferred    nothing structured exists, so the model is asked to read the
//               grouping out of the transcript.
//   none        neither is available. The packet falls back to its flat
//               sections, which is a worse answer but never a wrong one.
//
// The distinction matters and is carried into the output. Inventing a plan
// structure for a session that had none would be worse than having none: the
// next agent would treat guesses as commitments.

/** Item statuses, normalised across harnesses. */
const STATUS_ALIASES = {
  completed: 'done',
  complete: 'done',
  done: 'done',
  finished: 'done',
  resolved: 'done',
  closed: 'done',
  in_progress: 'active',
  inprogress: 'active',
  'in-progress': 'active',
  active: 'active',
  started: 'active',
  doing: 'active',
  running: 'active',
  pending: 'todo',
  todo: 'todo',
  open: 'todo',
  unstarted: 'todo',
  blocked: 'blocked',
  cancelled: 'dropped',
  canceled: 'dropped',
  dropped: 'dropped',
  abandoned: 'dropped',
}

const STATUS_LABELS = {
  done: '已完成',
  active: '进行中',
  todo: '未开始',
  blocked: '受阻',
  dropped: '已放弃',
}

const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 }

export function normalizeStatus(value) {
  if (!value) return 'todo'
  const key = String(value).toLowerCase().replace(/\s+/g, '_')
  return STATUS_ALIASES[key] ?? STATUS_ALIASES[key.replace(/_/g, '')] ?? 'todo'
}

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? status
}

/**
 * Normalise one todo item from any harness into a single shape.
 *
 * Returns null for anything unreadable. A plan item with no text is not a plan
 * item; keeping it would put empty bullets in the packet.
 */
export function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const text = firstString(raw.content, raw.text, raw.title, raw.subject, raw.task, raw.description)
  if (!text) return null
  return {
    text: text.replace(/\s+/g, ' ').trim(),
    status: normalizeStatus(raw.status ?? raw.state),
    priority: raw.priority ? String(raw.priority).toLowerCase() : null,
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

/**
 * Collect plan items from what an agent already recorded, newest source wins.
 *
 * Tools like `todowrite` send the *entire* list on every call, so the last call
 * is the current state and earlier ones are history. Taking the last non-empty
 * list is therefore correct, and merging would resurrect tasks the agent
 * deliberately removed.
 *
 * @param {object[]} turns Normalised transcript.
 * @param {object} [options]
 * @param {RegExp} [options.toolPattern] Which tool names carry a todo list.
 * @returns {{ items: object[], source: string, tool: string|null }|null}
 */
export function plansFromTurns(turns, { toolPattern = /todo|task_?list|plan/i } = {}) {
  if (!Array.isArray(turns)) return null
  let latest = null
  let lastTool = null

  for (const turn of turns) {
    for (const part of turn.parts ?? []) {
      if (part.kind !== 'tool_call' || !part.tool) continue
      if (!toolPattern.test(part.tool)) continue
      const list = extractList(part.input)
      if (!list || list.length === 0) continue
      // Later wins, even if smaller: removing every item is a real state and
      // must not be overridden by an older list.
      latest = list
      lastTool = part.tool
    }
  }

  if (!latest) return null
  return { items: latest, source: 'structured', tool: lastTool }
}

/** Pull a list of todo objects out of a tool call's input, whatever shape it is. */
function extractList(input) {
  if (!input) return null
  let value = input
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (Array.isArray(value)) return collectItems(value)
  if (typeof value !== 'object') return null

  for (const key of ['todos', 'items', 'tasks', 'plan', 'steps', 'list']) {
    if (Array.isArray(value[key])) return collectItems(value[key])
  }
  return null
}

function collectItems(list) {
  const items = []
  for (const raw of list) {
    const item = normalizeItem(raw)
    if (item) items.push(item)
  }
  return items
}

/**
 * Resolve a model-written item reference to a real item.
 *
 * Models decorate the text they copy: "1. ...", "- ...", leading/trailing
 * marks. An exact-text-only match silently drops everything, so the reference
 * is normalised before comparison. Matching stays conservative - an unmatched
 * item is visible in "其他", never guessed at.
 */
function resolveItem(byText, raw) {
  const text = typeof raw === 'string' ? raw : firstString(raw?.text, raw?.content)
  if (!text) return null
  if (byText.has(text)) return byText.get(text)

  const cleaned = text
    .replace(/^\s*(?:\d+[.)]|[-*\u2022])\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (byText.has(cleaned)) return byText.get(cleaned)

  // A unique prefix match is safe: one candidate only.
  const candidates = [...byText.keys()].filter(
    (key) => key.startsWith(cleaned) || cleaned.startsWith(key),
  )
  if (candidates.length === 1) return byText.get(candidates[0])
  return null
}

/**
 * Group flat items into workstreams by the model's reading of them.
 *
 * Only used when a model is available. The grouping is a label on top of the
 * exact items - the items themselves are never rewritten, so a wrong grouping
 * misleads about organisation but cannot invent or drop a task.
 */
export function groupItems(items, groups) {
  if (!Array.isArray(items) || !Array.isArray(groups)) return null
  const byText = new Map(items.map((item) => [item.text, item]))
  const used = new Set()
  const streams = []

  for (const group of groups) {
    const name = firstString(group?.name, group?.title, group?.stream)
    if (!name) continue
    const members = []
    for (const raw of group.items ?? group.tasks ?? []) {
      const item = resolveItem(byText, raw)
      if (!item || used.has(item.text)) continue
      used.add(item.text)
      members.push(item)
    }
    if (members.length === 0) continue
    streams.push({ name: name.trim(), items: members })
  }

  // Anything the model failed to place stays visible, rather than disappearing
  // because the grouping was incomplete.
  const leftover = items.filter((item) => !used.has(item.text))
  if (leftover.length > 0) streams.push({ name: '其他', items: leftover })

  return streams.length > 0 ? streams : null
}

/** Count items by status, for the one-line summary above a stream. */
export function tally(items) {
  const counts = { done: 0, active: 0, todo: 0, blocked: 0, dropped: 0 }
  for (const item of items ?? []) counts[item.status] = (counts[item.status] ?? 0) + 1
  return counts
}

/**
 * Decide what stage a stream is at, from its items alone.
 *
 * Deliberately mechanical. A guess about "how far along" is only acceptable
 * when it is derived from explicit statuses, so the reader can check it.
 */
export function streamStage(items) {
  const counts = tally(items)
  const live = counts.done + counts.active + counts.todo + counts.blocked
  if (live === 0) return 'dropped'
  if (counts.active > 0) return 'active'
  if (counts.blocked > 0) return 'blocked'
  if (counts.todo > 0) return 'todo'
  return 'done'
}

export function sortItems(items) {
  const order = { blocked: 0, active: 1, todo: 2, done: 3, dropped: 4 }
  return [...(items ?? [])].sort((a, b) => {
    const byStatus = (order[a.status] ?? 9) - (order[b.status] ?? 9)
    if (byStatus !== 0) return byStatus
    const byPriority = (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9)
    if (byPriority !== 0) return byPriority
    return 0
  })
}

/**
 * Ask a model to group items into workstreams.
 *
 * Returns null when there is no model or it cannot be parsed. Grouping is an
 * improvement on presentation, so failing it must never fail the handoff - the
 * ungrouped list is still accurate.
 */
const GROUPING_SYSTEM = `You are grouping a coding session's task list into workstreams for a handoff document.
A workstream is an independent line of work; tasks in one workstream share a goal, and different workstreams can be pursued in parallel.

Rules:
- Reply with JSON only. No prose, no code fence.
- Shape: {"groups":[{"name":"short label (max 20 chars)","items":["exact task text", ...]}]}
- Copy each task text VERBATIM from the input. Do not number it, shorten it, translate it, or fix its spelling.
- Every task appears in exactly one group.
- Do not invent tasks, and do not merge two tasks into one.
- If the tasks all belong to one line of work, return a single group.`

export async function groupWithModel(items, summarizer, { language } = {}) {
  if (!summarizer || !summarizer.available || !Array.isArray(items) || items.length === 0) return null

  const listing = items.map((item) => item.text).join('\n')
  const system = language ? `${GROUPING_SYSTEM}\n- Write group names in the language of this session: ${language}` : GROUPING_SYSTEM

  let result
  try {
    result = await summarizer.summarize(listing, { system })
  } catch {
    return null
  }
  if (!result || !result.ok || !result.text) return null

  const parsed = parseGroups(result.text)
  if (!parsed) return null
  return groupItems(items, parsed)
}

/** Read a groups payload out of a model reply that may be wrapped in prose or a fence. */
export function parseGroups(text) {
  if (typeof text !== 'string') return null
  const body = text.replace(/```[a-zA-Z]*\n?/g, '').trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    const parsed = JSON.parse(body.slice(start, end + 1))
    const groups = Array.isArray(parsed) ? parsed : parsed.groups
    return Array.isArray(groups) ? groups : null
  } catch {
    return null
  }
}

/**
 * Full plan extraction: structured data first, model grouping if available.
 *
 * @returns {{ source: string, streams: object[]|null, items: object[] }}
 *   source is 'structured', 'inferred', or 'none'.
 */
export async function buildPlans({ turns, summarizer, language } = {}) {
  const found = plansFromTurns(turns)
  if (!found) return { source: 'none', streams: null, items: [] }

  const streams = await groupWithModel(found.items, summarizer, { language })
  const meaningful = streams && groupingIsMeaningful(streams, found.items)
  return {
    source: meaningful ? 'structured+grouped' : 'structured',
    streams: meaningful ? streams : null,
    items: found.items,
    tool: found.tool,
  }
}

/**
 * Is this grouping worth showing, or is it just slicing a linear plan?
 *
 * A grouping earns its place only when it tells the reader something the flat
 * list does not: that separate lines of work exist, with different stages. If
 * every group is at the same stage and each holds a single task, the model has
 * merely chunked a sequence, and presenting that as parallel workstreams would
 * misdescribe the project. The flat list is then the honest answer.
 */
export function groupingIsMeaningful(streams, items) {
  if (!Array.isArray(streams) || streams.length < 2) return false

  // Every task accounted for. A grouping that loses or duplicates tasks has
  // failed at its only hard requirement.
  const seen = new Set()
  let covered = 0
  for (const stream of streams) {
    for (const item of stream.items) {
      if (seen.has(item.text)) return false
      seen.add(item.text)
      covered += 1
    }
  }
  if (covered !== items.length) return false

  // A linear plan cut into consecutive slices is not a set of workstreams.
  // The tell is that each group's items occupy an unbroken run of the original
  // order - that is a pipeline by another name.
  if (groupsAreContiguousSlices(streams, items)) return false

  // Parallel workstreams differ in stage.
  const stages = new Set(streams.map((stream) => streamStage(stream.items)))
  return stages.size >= 2
}

/**
 * Do the groups simply partition the original sequence into runs?
 *
 * True for [1,2][3,4][5,6] and false for [1,4][2,5][3,6]. The latter means the
 * model found interleaved lines of work, which is what a workstream actually is.
 */
function groupsAreContiguousSlices(streams, items) {
  const order = new Map(items.map((item, index) => [item.text, index]))
  const ranges = []
  for (const stream of streams) {
    const indexes = stream.items.map((item) => order.get(item.text)).filter((n) => n !== undefined)
    if (indexes.length === 0) continue
    const min = Math.min(...indexes)
    const max = Math.max(...indexes)
    // An unbroken run means the group holds every item between min and max.
    if (max - min + 1 !== indexes.length) return false
    ranges.push([min, max])
  }
  if (ranges.length < 2) return true

  ranges.sort((a, b) => a[0] - b[0])
  for (let i = 1; i < ranges.length; i += 1) {
    // Overlapping runs are interleaved, not a clean slice.
    if (ranges[i][0] <= ranges[i - 1][1]) return false
  }
  return true
}
