// What the batch screen offers, and what it hides.
//
// The screen is only useful if it shows the sessions worth carrying and hides
// the residue. On a real project directory there were 89 sessions, of which 56
// were noise: two-turn probes, and sessions that were themselves an earlier
// packet pasted into an agent.
//
// Hiding is a display decision, and it must stay reversible: the counts are
// reported so the interface can say "56 hidden" rather than silently showing a
// shorter list than exists.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { transferCandidates } from '../src/server.js'
import { recordTransfer } from '../src/transfers.js'

/**
 * A store stand-in with just what transferCandidates reads.
 *
 * Using the real Store would need manifests and a scan; the function under test
 * only looks at sessions, turn counts and the ledger.
 */
function fakeStore(sessions, { turnCounts, config }) {
  const byKey = new Map()
  for (const s of sessions) {
    byKey.set(`${s.harness}:${s.id}`, { session: s, manifest: {} })
  }
  return {
    config,
    byKey,
    sessions,
    lastScanAt: Date.now(),
    turnCounts: () => turnCounts,
  }
}

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cand-'))
  return { dir, config: { relay: { dir } } }
}

const S = (over) => ({
  harness: 'pi',
  id: 's1',
  title: 'a session',
  cwd: '/tmp/proj',
  updatedAt: 1,
  contextUsed: null,
  contextLimit: null,
  cost: null,
  status: { state: 'idle' },
  ...over,
})

function candidates(sessions, counts, config) {
  return transferCandidates(fakeStore(sessions, { turnCounts: counts, config }), { minTurns: 8 })
}

test('sessions are grouped by project', () => {
  const { dir, config } = tmpConfig()
  const out = candidates(
    [S({ id: 'a', cwd: '/tmp/proj' }), S({ id: 'b', cwd: '/tmp/proj' }), S({ id: 'c', cwd: '/tmp/other' })],
    new Map([['pi:a', 100], ['pi:b', 100], ['pi:c', 100]]),
    config,
  )
  assert.equal(out.groups.length, 2)
  const proj = out.groups.find((g) => g.label === 'proj')
  assert.equal(proj.items.length, 2)
  assert.deepEqual(proj.harnesses, ['pi'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a short probe is marked as noise', () => {
  const { dir, config } = tmpConfig()
  const out = candidates([S({ id: 'probe' })], new Map([['pi:probe', 2]]), config)
  assert.equal(out.groups[0].items[0].noise, true)
  assert.equal(out.groups[0].hiddenNoise, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a relay stub is noise even when it is long enough', () => {
  // The shape that defeats a length rule alone: a packet pasted into an agent
  // that cannot be created programmatically runs to 12-18 turns, and its
  // auto-title is the packet's front matter.
  const { dir, config } = tmpConfig()
  const out = candidates(
    [S({ id: 'stub', title: '交接自 cindy: 某个方案探讨' }), S({ id: 'paste', title: '---\nsource: cindy/cc\nsource_session: x' })],
    new Map([['pi:stub', 100], ['pi:paste', 18]]),
    config,
  )
  const items = out.groups[0].items
  assert.equal(items.find((i) => i.id === 'stub').noise, true)
  assert.equal(items.find((i) => i.id === 'paste').noise, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a real session with no task in its title is not noise', () => {
  const { dir, config } = tmpConfig()
  const out = candidates([S({ id: 'real', title: 'Harness Agent 会话共享方案探讨' })], new Map([['pi:real', 401]]), config)
  assert.equal(out.groups[0].items[0].noise, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a session with no working directory is noise', () => {
  // There is nowhere to continue it, so offering it for transfer would produce
  // a packet telling the next agent to look in a place that does not exist.
  const { dir, config } = tmpConfig()
  const out = candidates([S({ id: 'nocwd', cwd: null })], new Map([['pi:nocwd', 100]]), config)
  assert.equal(out.groups[0].items[0].noise, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an already-transferred session is flagged with where it went', () => {
  const { dir, config } = tmpConfig()
  recordTransfer({ sourceKey: 'pi:a', target: 'claude', tier: 'B:cli', packetFile: '/p/a.md' }, config)
  const out = candidates([S({ id: 'a' })], new Map([['pi:a', 100]]), config)
  const item = out.groups[0].items[0]
  assert.equal(item.sent.target, 'claude')
  assert.equal(item.sent.tier, 'B:cli')
  assert.equal(out.groups[0].hiddenSent, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('noise and sent are separate counts', () => {
  // The interface reports them separately so "hidden 56" can be explained.
  const { dir, config } = tmpConfig()
  recordTransfer({ sourceKey: 'pi:sent', target: 'cindy' }, config)
  const out = candidates(
    [S({ id: 'sent' }), S({ id: 'probe' }), S({ id: 'real' })],
    new Map([['pi:sent', 100], ['pi:probe', 2], ['pi:real', 100]]),
    config,
  )
  const g = out.groups[0]
  assert.equal(g.hiddenSent, 1)
  assert.equal(g.hiddenNoise, 1)
  assert.equal(g.total, 3)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a missing working directory is reported per group', () => {
  // The packet will say the directory is gone; the list should say it too,
  // before the user sends it.
  const { dir, config } = tmpConfig()
  const cwd = path.join(os.tmpdir(), `sb-gone-${Date.now()}`)
  const out = candidates([S({ id: 'a', cwd })], new Map([['pi:a', 100]]), config)
  assert.equal(out.groups[0].exists, false)
  assert.equal(out.groups[0].cwd, cwd)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('groups are ordered by most recent activity', () => {
  const { dir, config } = tmpConfig()
  const out = candidates(
    [S({ id: 'old', cwd: '/tmp/old', updatedAt: 1 }), S({ id: 'new', cwd: '/tmp/new', updatedAt: 999 })],
    new Map([['pi:old', 100], ['pi:new', 100]]),
    config,
  )
  assert.equal(out.groups[0].label, 'new')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('items inside a group are ordered by most recent activity', () => {
  const { dir, config } = tmpConfig()
  const out = candidates(
    [S({ id: 'a', updatedAt: 1 }), S({ id: 'b', updatedAt: 999 })],
    new Map([['pi:a', 100], ['pi:b', 100]]),
    config,
  )
  assert.deepEqual(out.groups[0].items.map((i) => i.id), ['b', 'a'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a worktree session joins its repository group', () => {
  // Same rule as the wiki: a worktree is the same project, and offering it as a
  // second group of the same name would be confusing.
  const { dir, config } = tmpConfig()
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-repo-'))
  fs.mkdirSync(path.join(repo, '.git'))
  const out = candidates(
    [S({ id: 'a', cwd: repo }), S({ id: 'b', cwd: repo })],
    new Map([['pi:a', 100], ['pi:b', 100]]),
    config,
  )
  assert.equal(out.groups.length, 1)
  fs.rmSync(repo, { recursive: true, force: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------- one source of truth */

test('the list and the batch skip agree on what has been sent', async () => {
  // These are two different code paths - one marks the item, the other refuses
  // to send it. If they ever disagree, the screen hides a session the batch
  // would send, or offers one it would skip. Both are silent failures.
  const { handoffBatch } = await import('../src/server.js')
  const { dir, config } = tmpConfig()
  recordTransfer({ sourceKey: 'pi:sent', target: 'cindy', tier: 'C:file' }, config)

  const sent = S({ id: 'sent' })
  const fresh = S({ id: 'fresh', cwd: '/tmp/other' })
  const store = {
    config,
    byKey: new Map([
      ['pi:sent', { session: sent, manifest: {} }],
      ['pi:fresh', { session: fresh, manifest: {} }],
    ]),
    sessions: [sent, fresh],
    lastScanAt: Date.now(),
        turnCounts: () => new Map([['pi:sent', 100], ['pi:fresh', 100]]),
  }

  // What the list says.
  const { groups } = transferCandidates(store, { minTurns: 8 })
  const listed = new Map(groups.flatMap((g) => g.items.map((i) => [i.key, Boolean(i.sent)])))
  assert.equal(listed.get('pi:sent'), true, 'the list must mark the recorded one')
  assert.equal(listed.get('pi:fresh'), false)

  // What the batch does. Both keys are offered, so any disagreement shows up.
  const result = await handoffBatch(store, { keys: ['pi:sent', 'pi:fresh'], target: 'cindy', skipSent: true })
  const skipped = new Set((result.results || []).filter((r) => r.skipped).map((r) => r.key))

  for (const [key, sentFlag] of listed) {
    if (sentFlag) assert.ok(skipped.has(key), `${key} marked sent must be skipped by the batch`)
    else assert.ok(!skipped.has(key), `${key} not marked sent must not be skipped`)
  }
  fs.rmSync(dir, { recursive: true, force: true })
})
