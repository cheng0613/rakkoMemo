// Plans: the task list the previous session was working through.
//
// A packet used to describe a session as one flat status plus one "not
// finished" list. For a real project that is not what the work looks like -
// several lines can be in flight at different stages - and collapsing them
// loses what the incoming agent most needs to know.
//
// The hard rule throughout: a plan is the agent's own list, never a guess.
// Grouping may organise it; nothing may invent, rewrite or drop a task.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeStatus,
  normalizeItem,
  plansFromTurns,
  groupItems,
  groupingIsMeaningful,
  parseGroups,
  streamStage,
  tally,
  buildPlans,
} from '../src/plans.js'
import { buildPacket } from '../src/packet.js'

/* ------------------------------------------------------------- statuses */

test('status spellings from different harnesses converge', () => {
  assert.equal(normalizeStatus('in_progress'), 'active')
  assert.equal(normalizeStatus('in-progress'), 'active')
  assert.equal(normalizeStatus('completed'), 'done')
  assert.equal(normalizeStatus('pending'), 'todo')
  assert.equal(normalizeStatus('cancelled'), 'dropped')
  assert.equal(normalizeStatus('blocked'), 'blocked')
})

test('an unknown status becomes todo rather than vanishing', () => {
  // Losing the item would be worse than mislabelling it; 'todo' is the safe
  // default because it keeps the task visible.
  assert.equal(normalizeStatus('weird-new-state'), 'todo')
  assert.equal(normalizeStatus(undefined), 'todo')
})

/* -------------------------------------------------------------- items */

test('an item is read from whichever field its harness uses', () => {
  assert.equal(normalizeItem({ content: 'a' }).text, 'a')
  assert.equal(normalizeItem({ text: 'b' }).text, 'b')
  assert.equal(normalizeItem({ title: 'c' }).text, 'c')
  assert.equal(normalizeItem({ task: 'd' }).text, 'd')
  assert.equal(normalizeItem({ subject: 'e' }).text, 'e')
})

test('an item with no text is refused, not kept as an empty bullet', () => {
  assert.equal(normalizeItem({ status: 'todo' }), null)
  assert.equal(normalizeItem({ content: '   ' }), null)
  assert.equal(normalizeItem(null), null)
  assert.equal(normalizeItem('a string'), null)
})

test('item text is collapsed to one line', () => {
  assert.equal(normalizeItem({ content: 'a\n\n  b   c' }).text, 'a b c')
})

/* ------------------------------------------------- from a transcript */

function turnWithTool(name, input) {
  return { role: 'assistant', at: 1, parts: [{ kind: 'tool_call', tool: name, input }] }
}

test('a todo list is found in a tool call', () => {
  const turns = [turnWithTool('todowrite', { todos: [{ content: 'a', status: 'done' }, { content: 'b', status: 'pending' }] })]
  const found = plansFromTurns(turns)
  assert.equal(found.source, 'structured')
  assert.equal(found.items.length, 2)
  assert.equal(found.tool, 'todowrite')
})

test('the latest list wins, because a todo tool sends the whole list each time', () => {
  // Merging would resurrect tasks the agent deliberately deleted.
  const turns = [
    turnWithTool('todowrite', { todos: [{ content: 'a' }, { content: 'b' }] }),
    turnWithTool('todowrite', { todos: [{ content: 'a' }] }),
  ]
  const found = plansFromTurns(turns)
  assert.equal(found.items.length, 1)
  assert.equal(found.items[0].text, 'a')
})

test('alternative list keys and bare arrays are understood', () => {
  for (const input of [
    { items: [{ text: 'a' }] },
    { tasks: [{ title: 'a' }] },
    { plan: [{ subject: 'a' }] },
    [{ content: 'a' }],
  ]) {
    const found = plansFromTurns([turnWithTool('todowrite', input)])
    assert.ok(found, `should find a list in ${JSON.stringify(input)}`)
    assert.equal(found.items.length, 1)
  }
})

test('a JSON string payload is parsed', () => {
  const found = plansFromTurns([turnWithTool('todowrite', JSON.stringify({ todos: [{ content: 'a' }] }))])
  assert.equal(found.items.length, 1)
})

test('a session with no todo tool reports none, rather than inventing one', () => {
  const turns = [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'do something' }] }]
  assert.equal(plansFromTurns(turns), null)
})

test('an empty todo list is a real state, not a missing one', () => {
  // The agent cleared its list. Falling back to an older one would show
  // finished work as pending.
  const found = plansFromTurns([turnWithTool('todowrite', { todos: [] })])
  assert.equal(found, null, 'an empty list yields no plan')
})

/* ------------------------------------------------------------- grouping */

const SIX = [
  { text: 't1', status: 'active' },
  { text: 't2', status: 'todo' },
  { text: 't3', status: 'todo' },
  { text: 't4', status: 'todo' },
  { text: 't5', status: 'todo' },
  { text: 't6', status: 'todo' },
]

test('grouping keeps the exact task objects', () => {
  const streams = groupItems(SIX, [{ name: 'A', items: ['t1', 't3'] }, { name: 'B', items: ['t2'] }])
  assert.equal(streams[0].items.length, 2)
  assert.equal(streams[0].items[0].status, 'active', 'the real object must survive')
})

test('a numbered item from the model still matches', () => {
  // Models decorate what they copy. An exact-match-only rule silently drops
  // everything, which would look like the model did nothing.
  const streams = groupItems(SIX, [{ name: 'A', items: ['1. t1', '- t2'] }])
  assert.equal(streams[0].items.length, 2)
})

test('items the model failed to place are kept under 其他, not dropped', () => {
  const streams = groupItems(SIX, [{ name: 'A', items: ['t1'] }])
  const leftover = streams.find((s) => s.name === '其他')
  assert.ok(leftover, 'unplaced items must stay visible')
  assert.equal(leftover.items.length, 5)
})

test('an item cannot be counted twice', () => {
  const streams = groupItems(SIX, [{ name: 'A', items: ['t1'] }, { name: 'B', items: ['t1'] }])
  const total = streams.reduce((sum, s) => sum + s.items.length, 0)
  assert.equal(total, SIX.length)
})

/* ---------------------------------------------------- meaningful or not */

test('a linear plan sliced in order is not a set of workstreams', () => {
  // The real case: scaffold -> style -> screens -> package -> verify. The model
  // grouped it into five "workstreams", but it is one pipeline, and presenting
  // it as parallel work would misdescribe the project.
  const streams = [
    { name: 'a', items: [SIX[0]] },
    { name: 'b', items: [SIX[1]] },
    { name: 'c', items: [SIX[2]] },
  ]
  assert.equal(groupingIsMeaningful(streams, SIX.slice(0, 3)), false)
})

test('interleaved groups are real workstreams', () => {
  const items = [
    { text: 'auth-1', status: 'active' },
    { text: 'api-1', status: 'todo' },
    { text: 'auth-2', status: 'todo' },
    { text: 'api-2', status: 'todo' },
  ]
  const streams = [
    { name: '认证', items: [items[0], items[2]] },
    { name: 'API', items: [items[1], items[3]] },
  ]
  assert.equal(groupingIsMeaningful(streams, items), true)
})

test('a grouping that loses an item is rejected outright', () => {
  const streams = [{ name: 'a', items: [SIX[0]] }, { name: 'b', items: [SIX[2]] }]
  assert.equal(groupingIsMeaningful(streams, SIX.slice(0, 3)), false, 't2 is missing')
})

test('a grouping that duplicates an item is rejected', () => {
  const streams = [
    { name: 'a', items: [SIX[0], SIX[1]] },
    { name: 'b', items: [SIX[0]] },
  ]
  assert.equal(groupingIsMeaningful(streams, SIX.slice(0, 2)), false)
})

test('a single group is not a grouping', () => {
  assert.equal(groupingIsMeaningful([{ name: 'all', items: SIX }], SIX), false)
})

/* -------------------------------------------------------------- parsing */

test('groups are read out of a fenced or prose-wrapped reply', () => {
  const payload = '{"groups":[{"name":"A","items":["t1"]}]}'
  assert.ok(parseGroups(payload))
  assert.ok(parseGroups('```json\n' + payload + '\n```'))
  assert.ok(parseGroups('Sure, here you go:\n' + payload))
})

test('an unparseable reply is not treated as an empty grouping', () => {
  assert.equal(parseGroups('I cannot help with that'), null)
  assert.equal(parseGroups(''), null)
  assert.equal(parseGroups(null), null)
})

/* ---------------------------------------------------------- stage & tally */

test('a stream stage comes from its explicit item statuses', () => {
  assert.equal(streamStage([{ status: 'done' }, { status: 'done' }]), 'done')
  assert.equal(streamStage([{ status: 'done' }, { status: 'active' }]), 'active')
  assert.equal(streamStage([{ status: 'blocked' }]), 'blocked')
  assert.equal(streamStage([{ status: 'todo' }]), 'todo')
})

test('tally counts each status', () => {
  assert.deepEqual(tally([{ status: 'done' }, { status: 'done' }, { status: 'todo' }]), {
    done: 2,
    active: 0,
    todo: 1,
    blocked: 0,
    dropped: 0,
  })
})

/* -------------------------------------------------------- buildPlans */

const summarizerFor = (text) => ({ available: true, summarize: async () => ({ ok: true, text }) })

test('no todo tool means source none and no plan section', async () => {
  const plans = await buildPlans({ turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }] })
  assert.equal(plans.source, 'none')
})

test('structured without a model stays ungrouped', async () => {
  const turns = [turnWithTool('todowrite', { todos: [{ content: 'a' }, { content: 'b' }] })]
  const plans = await buildPlans({ turns })
  assert.equal(plans.source, 'structured')
  assert.equal(plans.items.length, 2)
})

test('a model grouping that is really a pipeline is discarded', async () => {
  const turns = [
    turnWithTool('todowrite', {
      todos: [
        { content: 'one', status: 'active' },
        { content: 'two', status: 'pending' },
        { content: 'three', status: 'pending' },
      ],
    }),
  ]
  const reply = JSON.stringify({ groups: [{ name: 'A', items: ['one'] }, { name: 'B', items: ['two', 'three'] }] })
  const plans = await buildPlans({ turns, summarizer: summarizerFor(reply) })
  assert.equal(plans.streams, null, 'a consecutive slice is not a workstream set')
  assert.equal(plans.source, 'structured')
})

test('a model grouping that finds interleaved work is used', async () => {
  const turns = [
    turnWithTool('todowrite', {
      todos: [
        { content: 'auth-1', status: 'in_progress' },
        { content: 'api-1', status: 'pending' },
        { content: 'auth-2', status: 'pending' },
        { content: 'api-2', status: 'pending' },
      ],
    }),
  ]
  const reply = JSON.stringify({
    groups: [{ name: '认证', items: ['auth-1', 'auth-2'] }, { name: 'API', items: ['api-1', 'api-2'] }],
  })
  const plans = await buildPlans({ turns, summarizer: summarizerFor(reply) })
  assert.equal(plans.source, 'structured+grouped')
  assert.equal(plans.streams.length, 2)
})

test('a model failure never loses the plan', async () => {
  const turns = [turnWithTool('todowrite', { todos: [{ content: 'a' }, { content: 'b' }] })]
  const broken = { available: true, summarize: async () => ({ ok: false, error: 'boom' }) }
  const plans = await buildPlans({ turns, summarizer: broken })
  assert.equal(plans.items.length, 2, 'the exact list survives a model error')
  assert.equal(plans.streams, null)
})

/* ------------------------------------------------------- in the packet */

test('the packet shows the plan with status marks', async () => {
  const turns = [
    turnWithTool('todowrite', {
      todos: [
        { content: 'done thing', status: 'completed' },
        { content: 'doing thing', status: 'in_progress' },
        { content: 'later thing', status: 'pending' },
      ],
    }),
  ]
  const p = await buildPacket({ session: { id: 's', harness: 'h', title: 't', cwd: null }, turns, config: {} })
  assert.match(p.markdown, /## 计划进展/)
  assert.match(p.markdown, /- \[x\] done thing/)
  assert.match(p.markdown, /- \[>\] doing thing/)
  assert.match(p.markdown, /- \[ \] later thing/)
})

test('a linear plan keeps its original order in the packet', async () => {
  // Verify belongs last because it runs last. Sorting by status would put it
  // above the work it is verifying.
  const turns = [
    turnWithTool('todowrite', {
      todos: [
        { content: 'first', status: 'in_progress' },
        { content: 'middle', status: 'pending' },
        { content: 'verify', status: 'pending' },
      ],
    }),
  ]
  const p = await buildPacket({ session: { id: 's', harness: 'h', title: 't', cwd: null }, turns, config: {} })
  const order = [...p.markdown.matchAll(/^- \[.\] (.+)$/gm)].map((m) => m[1])
  assert.deepEqual(order, ['first', 'middle', 'verify'])
})

test('the packet says the plan is a linear one when it is', async () => {
  const turns = [turnWithTool('todowrite', { todos: [{ content: 'a' }, { content: 'b' }] })]
  const p = await buildPacket({ session: { id: 's', harness: 'h', title: 't', cwd: null }, turns, config: {} })
  assert.match(p.markdown, /线性计划/)
})

test('a session without a task list gets no plan section', async () => {
  const p = await buildPacket({
    session: { id: 's', harness: 'h', title: 't', cwd: null },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }],
    config: {},
  })
  assert.ok(!/## 计划进展/.test(p.markdown))
})

test('the plan section says where it came from, not that it was inferred', async () => {
  const turns = [turnWithTool('todowrite', { todos: [{ content: 'a' }] })]
  const p = await buildPacket({ session: { id: 's', harness: 'h', title: 't', cwd: null }, turns, config: {} })
  assert.match(p.markdown, /非摘要推断/)
})

test('workstreams are shown with their stage', async () => {
  const turns = [
    turnWithTool('todowrite', {
      todos: [
        { content: 'auth-1', status: 'in_progress' },
        { content: 'api-1', status: 'pending' },
        { content: 'auth-2', status: 'pending' },
        { content: 'api-2', status: 'pending' },
      ],
    }),
  ]
  const reply = JSON.stringify({
    groups: [{ name: '认证', items: ['auth-1', 'auth-2'] }, { name: 'API', items: ['api-1', 'api-2'] }],
  })
  const p = await buildPacket({
    session: { id: 's', harness: 'h', title: 't', cwd: null },
    turns,
    config: {},
    summarizer: summarizerFor(reply),
  })
  assert.match(p.markdown, /### 认证 — 进行中/)
  assert.match(p.markdown, /### API — 未开始/)
})
