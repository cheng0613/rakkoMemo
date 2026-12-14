// The tree a reader navigates: project -> session -> turn block -> message.
//
// It is a different tree from src/mindmap.js on purpose. The map says what a session is
// about; this says what the conversation said. Keeping them apart is a decision this
// project has already tested: merging two questions into one function is how `pickLonger`
// came to treat a summary of the wrong kind as a summary of the wrong length.
//
// Fixtures only - no test here reads ~/.rakko-memo. Measured earlier: a search test whose
// fixture used a top-level `dataDir` (dataDir() reads config.relay.dir) searched this
// machine's real cache and passed on two of its hits.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { blocksFor, blockLabel, treeFor, sessionBlock, BLOCK_TURNS } from '../src/tree.js'

/** A store with fixed sessions and turns, shaped like the real one. */
function fakeStore(sessions, turnsByKey = {}) {
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, { session: s }]))
  return {
    list: () => sessions,
    byKey,
    turnsFor: (key) => turnsByKey[key] ?? [],
  }
}

function session(id, cwd, turns, extra = {}) {
  return { id, harness: 'pi', key: `pi:${id}`, cwd, turnCount: turns, updatedAt: 1_700_000_000_000, title: id, ...extra }
}

/** One turn with one assistant part. */
function turn(text) {
  return { role: 'assistant', parts: [{ kind: 'assistant', role: 'assistant', text }] }
}

test('blocks cover every turn exactly once, with no gaps or overlaps', () => {
  // The property that matters: a reader must be able to reach every turn by walking
  // blocks, and no turn may appear twice.
  for (const total of [0, 1, 49, 50, 51, 100, 13141]) {
    const { blocks } = blocksFor(total, 50)
    const seen = []
    for (const b of blocks) if (b.from !== null) for (let t = b.from; t <= b.to; t++) seen.push(t)
    if (total === 0) {
      assert.equal(seen.length, 0)
      assert.equal(blocks.length, 1, 'an empty session is still one block, not none')
      assert.equal(blocks[0].from, null, 'and its range is null, not turn zero')
      continue
    }
    assert.equal(seen.length, total, `every turn of ${total} is covered once`)
    assert.deepEqual(seen, Array.from({ length: total }, (_, i) => i + 1), 'in order')
  }
})

test('the last block holds the remainder rather than a full block', () => {
  const { blocks } = blocksFor(120, 50)
  assert.equal(blocks.length, 3)
  assert.deepEqual(blocks[2], { index: 2, from: 101, to: 120, turns: 20, label: '第 101–120 轮' })
})

test('block labels are ranges, not opening sentences', () => {
  // An earlier idea was to label a block by its first user message, which reads better
  // and would then be taken for a summary of the block. A range is a fact.
  assert.equal(blockLabel(1, 50), '第 1–50 轮')
  assert.equal(blockLabel(7, 7), '第 7 轮')
})

test('a project lists its sessions newest first', () => {
  // The session someone wants is nearly always the one they were just in.
  const store = fakeStore([
    session('old', 'C:/proj', 10, { updatedAt: 1_000 }),
    session('new', 'C:/proj', 10, { updatedAt: 9_000 }),
    session('mid', 'C:/proj', 10, { updatedAt: 5_000 }),
  ])
  const tree = treeFor(store, { project: 'c:/proj' })
  const ids = tree.projects[0].children.map((c) => c.id)
  assert.deepEqual(ids, ['new', 'mid', 'old'])
})

test('the tree carries no turn text', () => {
  // The whole reason blocks are fetched separately: a whole session is 3.6MB of text on
  // the largest one here, and sending it with the tree would lock the browser.
  const store = fakeStore([session('a', 'C:/proj', 100)], {
    'pi:a': Array.from({ length: 100 }, (_, i) => turn(`turn ${i} `.repeat(50))),
  })
  const json = JSON.stringify(treeFor(store))
  assert.ok(json.length < 2000, `the tree is small (${json.length} bytes)`)
  assert.ok(!json.includes('turn 0'), 'no message text is in it')
})

test('a session reports its block count without opening the transcript', () => {
  let read = 0
  const store = fakeStore([session('a', 'C:/proj', 120)])
  store.turnsFor = () => {
    read += 1
    return []
  }
  const tree = treeFor(store, { project: 'c:/proj' })
  assert.equal(tree.projects[0].children[0].blocks, 3)
  assert.equal(read, 0, 'building the tree reads no turns')
  assert.equal(tree.projects[0].children[0].blocksExact, false)
})

test('one block returns its messages in turn order', () => {
  const turns = Array.from({ length: 120 }, (_, i) => turn(`m${i + 1}`))
  const store = fakeStore([session('a', 'C:/proj', 120)], { 'pi:a': turns })
  const out = sessionBlock(store, 'pi:a', 1)
  assert.equal(out.block.from, 51)
  assert.equal(out.block.to, 100)
  assert.equal(out.messages[0].text, 'm51')
  assert.equal(out.messages.at(-1).text, 'm100')
  assert.equal(out.messages.length, 50)
})

test('a block past the end is refused with both counts', () => {
  // Measured on the largest real session: it declares 13,141 turns and 13,088 are
  // readable, which is 263 blocks against 262. The tree offers a last block that cannot
  // be read, and a bare "out of range" would look like a bug in the reader.
  const turns = Array.from({ length: 88 }, (_, i) => turn(`m${i + 1}`))
  const store = fakeStore([session('a', 'C:/proj', 141)], { 'pi:a': turns })
  const out = sessionBlock(store, 'pi:a', 9)
  assert.equal(out.error, 'block out of range')
  assert.deepEqual(out.validRange, [0, 1])
  assert.equal(out.blocksFromDeclaredTurns, 3, 'what the tree showed')
  assert.equal(out.turnsRead, 88)
  assert.equal(out.turnsDeclared, 141)
})

test('tool output is included by default and separable', () => {
  // Tool output is most of a transcript's bulk, so a renderer has to be able to drop it.
  const turns = [
    {
      role: 'assistant',
      parts: [
        { kind: 'assistant', role: 'assistant', text: 'let me check' },
        { kind: 'tool_call', role: 'assistant', name: 'bash', text: 'ls' },
        { kind: 'tool_result', role: 'tool', name: 'bash', text: 'a\nb', error: true },
      ],
    },
  ]
  const store = fakeStore([session('a', 'C:/proj', 1)], { 'pi:a': turns })
  const withTools = sessionBlock(store, 'pi:a', 0)
  assert.equal(withTools.counts.messages, 3)
  assert.equal(withTools.counts.tools, 2)

  const without = sessionBlock(store, 'pi:a', 0, { includeTools: false })
  assert.equal(without.counts.messages, 1)
  assert.equal(without.messages[0].text, 'let me check')
})

test('an unknown session is an error, not an empty block', () => {
  const store = fakeStore([])
  const out = sessionBlock(store, 'pi:nope', 0)
  assert.equal(out.error, 'unknown session')
})

test('an empty session still exists and has one empty block', () => {
  const store = fakeStore([session('empty', 'C:/proj', 0)])
  const tree = treeFor(store, { project: 'c:/proj' })
  assert.equal(tree.projects[0].children[0].blocks, 1)
  const out = sessionBlock(store, 'pi:empty', 0)
  assert.equal(out.error, undefined)
  assert.equal(out.messages.length, 0)
})

test('the block size is a parameter, so it can be tuned from measurement', () => {
  assert.equal(BLOCK_TURNS, 50)
  const { blocks } = blocksFor(100, 25)
  assert.equal(blocks.length, 4)
})

test('sessions without a project are grouped, not dropped', () => {
  // 31% of this machine's turns sit in sessions with no usable cwd. A tree that silently
  // omits them would look complete while hiding a third of the work.
  const store = fakeStore([session('a', null, 10), session('b', 'C:/proj', 10)])
  const tree = treeFor(store)
  assert.equal(tree.total.sessions, 2)
  assert.ok(tree.projects.some((p) => p.key === 'unknown'))
})

test('the first screen can ask for projects only', () => {
  // Measured on this machine: the full tree is 228.7KB, the project layer alone is
  // 10.5KB - 22x. A panel that opens should not carry every session row to draw a list
  // of 58 projects, and the second level is one request away.
  const store = fakeStore([
    session('a', 'C:/proj', 100),
    session('b', 'C:/proj', 50),
    session('c', 'C:/other', 10),
  ])
  const light = treeFor(store, { sessions: false })
  assert.equal(light.projects[0].children, null, 'the second level is absent, not empty')
  assert.equal(light.projects[0].sessions, 2, 'but the count is still there')
  assert.equal(light.total.sessions, 3, 'and the total is unchanged')

  const full = treeFor(store)
  assert.equal(full.projects.find((p) => p.key === 'c:/proj').children.length, 2)
})

test('tool parts are recognised by their normalised kind', () => {
  // Measured across 60 sessions on this machine: 1,477 `tool_call`, 1,440
  // `tool_result`, 575 `assistant`. The first implementation filtered on `tool_use`,
  // which is only the input spelling schema.js normalises FROM - so it matched nothing
  // and the UI said "工具输出已隐藏" while every tool call was still on screen.
  const turns = [
    {
      role: 'assistant',
      parts: [
        { kind: 'assistant', role: 'assistant', text: 'prose' },
        { kind: 'tool_call', role: 'assistant', name: 'bash', text: 'ls' },
        { kind: 'tool_result', role: 'tool', name: 'bash', text: 'a\nb' },
        { kind: 'patch', role: 'assistant', text: 'diff' },
      ],
    },
  ]
  const store = fakeStore([session('a', 'C:/proj', 1)], { 'pi:a': turns })
  const withTools = sessionBlock(store, 'pi:a', 0)
  assert.equal(withTools.counts.tools, 3, 'tool_call, tool_result and patch all count')
  const prose = sessionBlock(store, 'pi:a', 0, { includeTools: false })
  assert.equal(prose.counts.messages, 1)
  assert.equal(prose.messages[0].text, 'prose')
})
