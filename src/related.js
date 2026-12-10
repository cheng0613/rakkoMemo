// Related sessions: other conversations on the same project.
//
// Why this matters. A handoff summarises one session, but a real project is
// usually split across several - plan B may live in a session this handoff never
// reads. The packet should say so, and say how to look, instead of presenting
// one conversation as the project's full history.
//
// The hard part is not finding sessions with the same cwd; that is trivial and
// produces mostly noise. On a real project directory there were 18 sessions,
// and 13 of them were two-turn test probes ("只回答两个字：就绪") or one-turn
// relay stubs. Listing those would bury the four that matter.
//
// Filtering is deterministic and explainable, because a wrong inclusion is worse
// than a missing one: the agent spends real context chasing a session that was
// never about this work.

import { projectKey } from './project.js'

/** Normalise a path so `D:\x` and `d:/x/` compare equal. */
export function normalizePath(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/**
 * Select sessions worth telling the next agent about.
 *
 * Rules, each from an observed failure:
 *
 * - same cwd, path-compared case- and slash-insensitively;
 * - not the source session itself;
 * - at least `minTurns` turns. A two-turn probe is not a plan. This single rule
 *   removed every test session on the machine that prompted this.
 * - not a session whose title says it is a relay of another one. Those are
 *   stubs by construction and their own subject is elsewhere.
 *
 * @param {object[]} sessions Every known session.
 * @param {object} source The session being handed off.
 * @param {object} [options]
 * @returns {object[]} Related sessions, most substantial first.
 */
export function relatedSessions(sessions, source, { minTurns = 8, turnCounts = null, limit = 6 } = {}) {
  if (!Array.isArray(sessions) || !source) return []
  // Compare by resolved project, not by literal path. Grouping the wiki uses
  // projectKey so a worktree and its repository share a page; a related-session
  // list that compared raw paths would disagree with the page it sits next to.
  const cwd = source.cwd ? projectKey(source.cwd) : ''
  const sourceKey = `${source.harness}:${source.id}`

  const candidates = []
  for (const session of sessions) {
    if (!session || session.id === undefined) continue
    if (`${session.harness}:${session.id}` === sourceKey) continue
    if (cwd && (!session.cwd || projectKey(session.cwd) !== cwd)) continue
    if (!cwd) continue

    if (isRelayStub(session.title)) continue

    let turns = null
    if (turnCounts instanceof Map) {
      turns = turnCounts.get(`${session.harness}:${session.id}`) ?? null
      if (typeof turns === 'number' && turns < minTurns) continue
    }

    candidates.push({
      harness: session.harness,
      id: session.id,
      title: session.title || null,
      updatedAt: session.updatedAt ?? null,
      turns,
    })
  }

  // Substantial sessions first, then most recent. An agent short on context
  // should read the first entries, so the ordering has to mean something.
  candidates.sort((a, b) => {
    const byTurns = (b.turns ?? 0) - (a.turns ?? 0)
    if (byTurns !== 0) return byTurns
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })

  return candidates.slice(0, limit)
}

/**
 * Is this session just a stub that delivered a packet somewhere?
 *
 * Relay stubs carry the handoff packet as their first message and one or two
 * turns. Their subject lives in the session they came from, which is already
 * either the source or a real candidate of its own.
 */
export function isRelayStub(title) {
  if (typeof title !== 'string') return false
  const text = title.trim()
  // Two shapes are seen in real data. The second is the one a length rule misses:
  // a packet pasted into an agent that cannot be created programmatically runs to
  // 12-18 turns, and its auto-title is the packet's own front matter.
  if (/^交接自\s/.test(text)) return true
  return /^-{3,}\s*source:/.test(text)
}
