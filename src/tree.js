// The tree a reader navigates: project -> session -> block of turns -> single message.
//
// This answers a different question from `src/mindmap.js`. The mind map says what a
// session is *about* - its plans, decisions, attachments, the project layer. This says
// what the conversation *said*, in order, completely, so a reader can find the stretch
// they mean and pick it.
//
// Both are trees. Merging them would blur both, and this project has already paid for
// that mistake once: `pickLonger` treated "a summary of the wrong kind" as "a summary of
// the wrong length" and the wrong one won on length.
//
// Measured before writing it, because the shape depends on the numbers:
//
//   largest single session   13,141 turns (cindy be5c9c96)
//   reading it whole         13,088 turns in 238ms, 3.6MB of text
//   50-turn block as JSON    23.9KB
//
// So a whole session is cheap to *read* and expensive to *send*. Every function here is
// about the second: the tree never carries turn text. Text is fetched one block at a
// time, which is why `sessionBlock` exists and `treeFor` does not take a block number.
//
// Nothing here calls a model, touches the archive, or compresses. A complete
// conversation is read from the harness store directly (`store.turnsFor`).

import { groupByProject, isAddressPath } from './projects.js'
import { projectKey } from './project.js'

/** Turn ranges the tree is cut into. 50 measured at 23.9KB on the largest session. */
export const BLOCK_TURNS = 50

/**
 * Part kinds that are a tool talking rather than a person.
 *
 * `tool_call`, not `tool_use`: schema.js normalises every harness to these names, and
 * anthropic-style `tool_use` is only the input spelling. Measured across 60 sessions:
 * 1,477 `tool_call`, 1,440 `tool_result`, 575 `assistant`. Filtering on `tool_use`
 * matched nothing, so "工具输出已隐藏" was shown while every tool call was still there.
 */
export const TOOL_KINDS = new Set(['tool_call', 'tool_result', 'patch'])

/**
 * A label for one block of turns.
 *
 * Says the turn range and nothing else. An earlier idea was to summarise the block with
 * its first user message, which reads better - and would then be mistaken for a summary
 * of what the block contains. A range is a fact; a label made of someone's opening
 * sentence is an inference wearing a fact's clothes.
 */
export function blockLabel(from, to) {
  return from === to ? `第 ${from} 轮` : `第 ${from}–${to} 轮`
}

/**
 * Cut `total` turns into blocks. Always at least one block, so a session with no turns
 * still appears in the tree as itself rather than vanishing.
 */
export function blocksFor(total, size = BLOCK_TURNS) {
  const n = Math.max(0, Number(total) || 0)
  const step = Math.max(1, Math.floor(size))
  // An empty session is still one block, so it appears in the tree as itself rather than
  // vanishing - but its range is `null`, not `0`. A range of 0..0 reads as "turn zero",
  // which does not exist, and walking `from..to` would then yield a phantom turn.
  if (n === 0) {
    return { count: 1, blocks: [{ index: 0, from: null, to: null, turns: 0, label: '（无轮次）' }] }
  }
  const blocks = []
  for (let start = 1; start <= n; start += step) {
    const end = Math.min(start + step - 1, n)
    blocks.push({ index: blocks.length, from: start, to: end, turns: end - start + 1, label: blockLabel(start, end) })
  }
  return { count: blocks.length, blocks }
}

/**
 * The three levels, with no turn text anywhere.
 *
 * `project` omitted -> every project. `project` given -> that project's sessions.
 *
 * Turn counts come from the store's own count, not from `turns` length: the whole point
 * of a tree is that it does not open transcripts. A session whose declared count and
 * readable count disagree is reported with both (see `sessionBlock`), rather than
 * silently trusting one.
 */
export function treeFor(store, { project = null, blockTurns = BLOCK_TURNS, sessions = true } = {}) {
  const all = store.list()
  const groups = groupByProject(all)

  // Sessions belong to the same key the group does, by the same rule. Deriving it twice
  // with two rules is how the two views would come to disagree about which project a
  // session is in.
  const byKey = new Map()
  for (const session of all) {
    const key = isAddressPath(session.cwd) ? 'unknown' : projectKey(session.cwd) || 'unknown'
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key).push(session)
  }

  const projects = groups
    .filter((g) => !project || g.key === project)
    .map((g) => {
      const sessionRows = (byKey.get(g.key) ?? [])
        .slice()
        // Newest first: the session someone wants is nearly always the one they were
        // just in, not the alphabetically first one.
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .map((s) => {
          const turns = Number(s.turnCount) || 0
          const { count } = blocksFor(turns, blockTurns)
          return {
            // `blocks` is an upper bound: it is cut from the declared turn count, the
            // only number available without opening the transcript. The last block can
            // hold fewer turns than the tree implies, and on a session whose declared
            // count exceeds what is readable it can be empty. `sessionBlock` reports the
            // real count when asked; a renderer should treat a refused last block as
            // "the session is shorter than it said", not as a bug.
            blocksExact: false,
            key: s.key,
            id: s.id,
            harness: s.harness,
            title: s.title ?? null,
            cwd: s.cwd ?? null,
            turns,
            blocks: count,
            updatedAt: s.updatedAt ?? null,
          }
        })
      return {
        key: g.key,
        name: g.name,
        turns: g.turns,
        sessions: sessionRows.length,
        empty: g.empty,
        state: g.state,
        lastAt: g.lastAt,
        // The tree's second level. Named `children` so a renderer walks one field name
        // at every level instead of special-casing each.
        //
        // `sessions: false` omits it, which is what the first screen should do. Measured:
        // the whole tree is 229KB and the first call after a scan takes 932ms, because
        // every session of every project is listed here. A reader opening the panel wants
        // the project list, not 747 session rows; the second level is one request away.
        ...(sessions ? { children: sessionRows } : { children: null }),
      }
    })

  return {
    project,
    blockTurns,
    projects,
    total: {
      projects: projects.length,
      sessions: projects.reduce((n, p) => n + (p.children?.length ?? p.sessions), 0),
      turns: projects.reduce((n, p) => n + p.turns, 0),
    },
  }
}

/**
 * One block of a session, with its messages.
 *
 * `block` is 0-based, matching the `index` in `blocksFor`. Out of range is an error with
 * the valid range, not an empty block: an empty block and a block that does not exist
 * are different answers, and a reader chasing a wrong index needs the second.
 *
 * Reads the whole session and slices. `store.turnsFor` has no offset, and adding one
 * would mean a second read path to keep correct - 13,088 turns is 238ms, so slicing is
 * cheaper than the second path. If that stops being true, measure it again.
 */
export function sessionBlock(store, key, block = 0, { blockTurns = BLOCK_TURNS, includeTools = true } = {}) {
  const entry = store.byKey?.get(key)
  if (!entry) return { error: 'unknown session', key }

  const session = entry.session
  const all = store.turnsFor(key, { maxTurns: Infinity }) || []
  const declared = Number(session.turnCount) || 0

  // The tree cannot open every session to count it, so it cuts blocks from the declared
  // turn count - and the declared count is not always what can be read. Measured on the
  // largest session here: declared 13,141, readable 13,088, which is 263 blocks against
  // 262. The tree therefore offers a block that does not exist, and a reader clicking
  // the last one would get an error for a session that looks complete.
  //
  // So the count is taken from what was actually read, and the difference is reported
  // rather than hidden. `turnsDeclared` is below for the same reason.
  const { count, blocks } = blocksFor(all.length || declared, blockTurns)
  const index = Number(block)
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    return {
      error: 'block out of range',
      key,
      block,
      // Say both, so a caller that computed the range from the tree's `blocks` can see
      // why its last block was refused.
      validRange: [0, count - 1],
      blocks: count,
      blocksFromDeclaredTurns: blocksFor(declared, blockTurns).count,
      turnsRead: all.length,
      turnsDeclared: declared,
    }
  }

  const range = blocks[index]
  const messages = []
  // from/to are 1-based and inclusive; the array is 0-based.
  for (let i = Math.max(0, range.from - 1); i < Math.min(all.length, range.to); i++) {
    for (const part of all[i].parts ?? []) {
      if (!includeTools && TOOL_KINDS.has(part.kind)) continue
      messages.push({
        turn: i + 1,
        // `kind` carries the meaning; a renderer that colours by kind gets it right
        // without knowing what a "tool_result" is.
        kind: part.kind,
        role: all[i].role,
        tool: part.name ?? part.tool ?? null,
        error: part.error === true,
        text: part.text ?? '',
      })
    }
  }

  return {
    session: {
      key,
      id: session.id,
      harness: session.harness,
      title: session.title ?? null,
      cwd: session.cwd ?? null,
      // Read count, not declared: a session that says 13,141 and yields 13,088 is worth
      // showing as such rather than quietly rounding.
      turnsRead: all.length,
      turnsDeclared: Number(session.turnCount) || 0,
    },
    block: { ...range, index },
    blocks: count,
    messages,
    counts: {
      messages: messages.length,
      tools: messages.filter((m) => TOOL_KINDS.has(m.kind)).length,
    },
  }
}
