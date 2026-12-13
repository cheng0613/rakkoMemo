// Grouping sessions by the project they belong to.
//
// 580 sessions across 97 projects on this machine. The list was flat, so the only
// way to find one was to read 580 rows - and the largest group, by session count,
// is the one with no project at all.
//
// A project is the unit a person recognises: "css-pilot-course-review", not "the
// fourth session titled with a host preamble". It is also the cheapest thing to
// compute - a single pass over objects already in memory, no transcript read, no
// model. Measured: 0ms for all 580 with `projectKey` warm.
//
// This module only aggregates. It reads nothing and writes nothing, so a grouping
// bug can never change what a session contains.

import { projectKey } from './project.js'

/**
 * Directory names that are storage addresses rather than projects.
 *
 * 47 of the 97 "projects" on this machine were Cindy dialogue UUIDs:
 * `.../dialogues/2026-12-11/7865fa53-e6a5-4dad-...`. That path is where one
 * conversation is kept, not a project - each held one or two sessions, and the name
 * is unreadable and unmemorisable. Calling them projects splits a single agent's
 * conversations into 47 groups of two, which is worse than one group of 43 they
 * belong to.
 *
 * A UUID, a bare timestamp, or a date is an address. So is a path whose last
 * segments are only addresses and container names, which is the shape Cindy uses.
 */
const ADDRESS_SEGMENT = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{16,}$/i,
  /^\d{4}-\d{2}-\d{2}$/,
  /^\d{6,}$/,
]

const CONTAINER_SEGMENT = new Set([
  'dialogues',
  'dialogue',
  'sessions',
  'session',
  'messages',
  'history',
  'chats',
  'threads',
  'owners',
])

/**
 * Is this working directory an address rather than a project?
 *
 * Walks up from the end, skipping container names, and asks whether the first thing
 * that is not one of those is an address. Only the last stretch is examined: a project
 * may sit under a path containing a date (`~/work/2026-01-01-run/proj`), and refusing
 * it because of an ancestor would be wrong.
 */
export function isAddressPath(cwd) {
  if (!cwd) return true
  const segments = String(cwd).split(/[\\/]+/).filter(Boolean)
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i]
    if (CONTAINER_SEGMENT.has(segment.toLowerCase())) continue
    return ADDRESS_SEGMENT.some((pattern) => pattern.test(segment))
  }
  return true
}

/**
 * The name to show for a project.
 *
 * The last path segment, because the full path is unreadable in a list and the last
 * segment is what people call the folder. `unknown` covers sessions with no cwd -
 * they are grouped together rather than hidden, since 43 of them exist and a group
 * that can be seen is better than rows that silently vanish.
 */
export function projectName(key) {
  // Named for what it is rather than for what it lacks. 155 sessions on this machine
  // land here: 43 with no working directory at all, and 112 that point at a dialogue
  // UUID - one conversation per directory. Neither is a project, and calling the
  // group "(无项目)" makes it look like a gap in the data instead of the largest
  // real collection on the machine.
  if (!key || key === 'unknown') return '未归属项目的会话'
  const parts = String(key).split(/[\\/]+/).filter(Boolean)
  const last = parts[parts.length - 1] || key
  // Cindy names a project directory `<project>-<uuid>`. The project name is the part a
  // person recognises and the UUID is disambiguation, so the head is kept and the tail
  // dropped - the same rule `fallbackTitle` follows for a session with no title.
  const named = /^(.+?)[-_.][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(last)
  return named ? named[1] : last
}

/**
 * Group sessions by project.
 *
 * Only fields the list already carries are read: `cwd`, `turnCount`, `updatedAt`,
 * `harness`. No transcript is opened.
 *
 * `turns` is the sum of the sessions' real turn counts, which is what makes a
 * project comparable - `css-pilot-course-review` holds 84 sessions and 20,252 turns,
 * while a project of 40 sessions holds 188. Sorting by session count alone would put
 * those side by side.
 */
export function groupByProject(sessions, { now = Date.now() } = {}) {
  const groups = new Map()
  for (const session of sessions || []) {
    // An address path is grouped as `unknown`, joining the sessions that have no
    // project at all - which is the true statement about them.
    const key = isAddressPath(session.cwd) ? 'unknown' : projectKey(session.cwd) || 'unknown'
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        name: projectName(key),
        sessions: 0,
        turns: 0,
        harnesses: new Set(),
        lastAt: 0,
        // Sessions with nothing in them are counted separately, so the list can fold
        // them without the reader having to expand the group to find out.
        empty: 0,
        // A group is "only empty" when every session in it is, which is the case for
        // the 43 sessions with no project - they deserve a different label.
        withTurns: 0,
      }
      groups.set(key, group)
    }
    const turns = Number(session.turnCount) || 0
    group.sessions += 1
    group.turns += turns
    group.harnesses.add(session.harness)
    if (turns === 0) group.empty += 1
    else group.withTurns += 1
    const at = Number(session.updatedAt) || 0
    if (at > group.lastAt) group.lastAt = at
  }

  const list = [...groups.values()].map((group) => ({
    key: group.key,
    name: group.name,
    sessions: group.sessions,
    turns: group.turns,
    empty: group.empty,
    withTurns: group.withTurns,
    harnesses: [...group.harnesses].sort(),
    lastAt: group.lastAt || null,
    // Named rather than left for the client to infer: three groups read very
    // differently depending on whether they hold work or shells of it.
    state: group.withTurns === 0 ? 'empty' : group.empty > 0 ? 'mixed' : 'active',
    // Days since the newest session, computed here so the client does not need the
    // clock - and so two rows in one render cannot disagree about "today".
    ageDays: group.lastAt ? Math.floor((now - group.lastAt) / 86_400_000) : null,
  }))

  // Newest first, then by size. A project touched yesterday matters more than one
  // with more sessions but nothing since March.
  list.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0) || b.turns - a.turns)
  return list
}
