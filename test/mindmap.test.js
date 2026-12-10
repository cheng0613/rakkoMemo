// The session as a tree a map can draw.
//
// The packet is prose and reads top to bottom, which is right for handing work
// to another agent. It is a poor way to see the shape of a session: what is in
// flight, what was decided, what was uploaded, what else on this project is
// worth reading. Those are the questions a map answers.
//
// The tree is built from the packet's own structured data. Re-reading the
// transcript here would let the map and the packet disagree, and then neither
// could be trusted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildMindmap, NODE_KINDS } from '../src/mindmap.js'

const session = { id: 'ses_1', harness: 'pi', engine: null, model: 'm', title: 'the session', cwd: '/tmp/p' }

function find(node, pred, out = []) {
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) find(child, pred, out)
  return out
}

const ofKind = (root, kind) => find(root, (n) => n.kind === kind)

/* --------------------------------------------------------------- shape */

test('the session is the root, and branches hang off it', () => {
  // Chosen layout: session at the centre, then summary / plan / attachments /
  // code state / related sessions outward.
  const { root } = buildMindmap({
    session,
    data: {
      summary: '## 目标\n做点东西',
      attachments: [{ name: 'a.pdf', source: 'path', path: '/x/a.pdf' }],
      related: [{ harness: 'cindy', id: 'c1', turns: 100, title: 'other' }],
      plans: null,
      tools: null,
      git: null,
    },
  })
  assert.equal(root.kind, NODE_KINDS.root)
  assert.equal(root.label, 'the session')
  const labels = root.children.map((c) => c.label)
  assert.ok(labels.includes('摘要'))
  assert.ok(labels.includes('上传的文档与图片'))
  assert.ok(labels.includes('相关会话'))
})

test('every node has an id so a renderer can track collapse state', () => {
  const { root } = buildMindmap({
    session,
    data: { summary: '## 目标\nx', attachments: [{ name: 'a', source: 'path' }] },
  })
  for (const n of find(root, () => true)) {
    assert.ok(n.id, 'every node needs an id')
    assert.ok(n.kind, 'every node needs a kind')
  }
  assert.equal(new Set(find(root, () => true).map((n) => n.id)).size, find(root, () => true).length, 'ids must be unique')
})

test('an empty session still produces a usable root', () => {
  const { root, stats } = buildMindmap({ session, data: {} })
  assert.equal(root.label, 'the session')
  assert.deepEqual(root.children, [])
  assert.equal(stats.branches, 0)
})

test('a missing data object does not throw', () => {
  assert.doesNotThrow(() => buildMindmap({ session, data: undefined }))
  assert.doesNotThrow(() => buildMindmap({ session, data: null }))
})

/* ------------------------------------------------------------ summary */

test('summary headings become branches and bullets become children', () => {
  const { root } = buildMindmap({
    session,
    data: { summary: '## 目标\n做点东西\n\n## 已定决策\n- 用 Electron\n- 端口 4317' },
  })
  const summary = root.children.find((c) => c.label === '摘要')
  assert.ok(summary)
  assert.equal(summary.children.length, 2)
  const decisions = summary.children.find((c) => c.label === '已定决策')
  assert.equal(decisions.kind, NODE_KINDS.decision)
  assert.deepEqual(decisions.children.map((c) => c.label), ['用 Electron', '端口 4317'])
})

test('a pending-work heading is typed as pending, not as a note', () => {
  const { root } = buildMindmap({ session, data: { summary: '## 未完成\n- 修 worktree' } })
  const pending = ofKind(root, NODE_KINDS.pending)[0]
  assert.ok(pending, 'unfinished work must be its own kind')
  assert.equal(pending.children[0].label, '修 worktree')
})

test('prose with no headings is not dropped', () => {
  // A fallback summary can be plain sentences; leaving them out would lose the
  // only content the map has.
  const { root } = buildMindmap({ session, data: { summary: '一句没有标题的话' } })
  const labels = find(root, () => true).map((n) => n.label)
  assert.ok(labels.includes('一句没有标题的话'))
})

test('an empty summary adds no branch at all', () => {
  const { root } = buildMindmap({ session, data: { summary: '' } })
  assert.equal(root.children.find((c) => c.label === '摘要'), undefined)
})

/* -------------------------------------------------------------- plans */

test('grouped workstreams become a stream per line of work', () => {
  const { root, stats } = buildMindmap({
    session,
    data: {
      plans: {
        source: 'structured+grouped',
        streams: [
          { name: '认证', items: [{ text: 'a', status: 'done' }, { text: 'b', status: 'active' }] },
          { name: 'API', items: [{ text: 'c', status: 'todo' }] },
        ],
        items: [{ text: 'a' }, { text: 'b' }, { text: 'c' }],
      },
    },
  })
  const plan = root.children.find((c) => c.label === '计划进展')
  assert.ok(plan)
  assert.equal(plan.detail, '2 条工作线')
  const streams = ofKind(root, NODE_KINDS.stream)
  assert.deepEqual(streams.map((s) => s.label), ['认证', 'API'])
  assert.equal(stats.tasks, 3)
})

test('a flat plan keeps its original order', () => {
  // "verify" belongs last because it runs last; sorting by status would put it
  // above the work it verifies.
  const { root } = buildMindmap({
    session,
    data: {
      plans: {
        source: 'structured',
        streams: null,
        items: [{ text: 'first', status: 'active' }, { text: 'middle', status: 'todo' }, { text: 'verify', status: 'todo' }],
      },
    },
  })
  const tasks = ofKind(root, NODE_KINDS.task)
  assert.deepEqual(tasks.map((t) => t.label.slice(2)), ['first', 'middle', 'verify'])
})

test('task status is carried into the node', () => {
  const { root } = buildMindmap({
    session,
    data: { plans: { source: 'structured', items: [{ text: 'x', status: 'blocked' }] } },
  })
  assert.equal(ofKind(root, NODE_KINDS.task)[0].status, 'blocked')
})

test('a session with no task list gets no plan branch', () => {
  const { root } = buildMindmap({ session, data: { plans: { source: 'none', items: [] } } })
  assert.equal(root.children.find((c) => c.label === '计划进展'), undefined)
})

/* --------------------------------------------------------- attachments */

test('an attachment node states whether it can still be opened', () => {
  // Showing a dead path the same way as an archived file would imply both work.
  const { root } = buildMindmap({
    session,
    data: {
      attachments: [
        { name: 'alive.pdf', source: 'path', exists: true, archived: false },
        { name: 'gone.pdf', source: 'path', exists: false, archived: false },
        { name: 'snap.md', source: 'path+content', archived: true },
      ],
    },
  })
  const atts = ofKind(root, NODE_KINDS.attachment).filter((n) => n.detail !== undefined)
  const byLabel = Object.fromEntries(atts.map((n) => [n.label, n]))
  assert.match(byLabel['alive.pdf'].detail, /未复制/)
  assert.match(byLabel['gone.pdf'].detail, /路径已失效/)
  assert.equal(byLabel['gone.pdf'].status, 'missing')
  assert.match(byLabel['snap.md'].detail, /已归档/)
})

test('an unnamed image is numbered rather than shown as a hash', () => {
  const { root } = buildMindmap({
    session,
    data: {
      attachments: [{ name: 'a'.repeat(64) + '.png', mime: 'image/png', source: 'blobUrl', unnamed: true, number: 2 }],
    },
  })
  const leaf = ofKind(root, NODE_KINDS.attachment).find((n) => n.label.startsWith('图片'))
  assert.equal(leaf.label, '图片 #2')
})

/* ------------------------------------------------------- code and tools */

test('a missing working directory is the branch, not a footnote', () => {
  const { root } = buildMindmap({ session, data: { cwdMissing: true } })
  const state = ofKind(root, NODE_KINDS.state)[0]
  assert.match(state.label, /工作目录已不存在/)
  assert.equal(state.status, 'missing')
})

test('branch, commits and files are three separate groups', () => {
  // Listing them together read as one list of similar things: six commits looked
  // like six files.
  const { root } = buildMindmap({
    session,
    data: { git: { branch: 'main', recentCommits: ['abc123 x'], status: [' M a.js'] } },
  })
  const groups = ofKind(root, NODE_KINDS.state).filter((n) => n.label !== '代码状态' && n.label !== 'abc123 x')
  const labels = groups.map((n) => n.label)
  assert.ok(labels.includes('分支'))
  assert.ok(labels.includes('最近提交'))
  assert.ok(labels.includes('未提交改动'))
})

test('changed files are nested by directory', () => {
  // A flat list of paths hides that five of them are all in src/.
  const { root } = buildMindmap({
    session,
    data: {
      git: {
        branch: 'main',
        recentCommits: [],
        status: [' M src/server.js', ' M src/wiki.js', ' M README.md'],
      },
    },
  })
  const all = ofKind(root, NODE_KINDS.state)
  const dir = all.find((n) => n.label === 'src/')
  assert.ok(dir, 'files under src/ must share a directory node')
  assert.deepEqual(dir.children.map((c) => c.label).sort(), ['server.js', 'wiki.js'])
  // A file at the root has no directory to nest under, so it stays at the top.
  assert.ok(all.some((n) => n.label === 'README.md'))
})

test('the status code is kept on each file', () => {
  const { root } = buildMindmap({
    session,
    data: { git: { branch: 'm', recentCommits: [], status: ['?? vendor/'] } },
  })
  const all = ofKind(root, NODE_KINDS.state)
  // A directory entry keeps the code too, so an untracked tree is not mistaken
  // for a modified one.
  const entry = all.find((n) => n.label === 'vendor/')
  assert.equal(entry.detail, '??')
})

test('a deleted file is marked, not left looking ordinary', () => {
  const { root } = buildMindmap({
    session,
    data: { git: { branch: 'm', recentCommits: [], status: [' D src/old.js'] } },
  })
  const all = ofKind(root, NODE_KINDS.state)
  const dir = all.find((n) => n.label === 'src/')
  assert.equal(dir.children[0].status, 'missing')
})

test('tool failures are kept, since they are the interesting half', () => {
  const { root } = buildMindmap({
    session,
    data: { tools: { counts: [['bash', 144]], recentFailures: ['Exit code 2\nmore detail'] } },
  })
  const tools = ofKind(root, NODE_KINDS.tool)
  assert.ok(tools.some((n) => n.status === 'failed'))
  assert.ok(tools.every((n) => !n.label.includes('\n')), 'a failure label must stay on one line')
})

/* -------------------------------------------------------------- related */

test('a related session carries its harness and id', () => {
  const { root, stats } = buildMindmap({
    session,
    data: { related: [{ harness: 'cindy', id: 'c1', turns: 401, title: 'other plan' }] },
  })
  const rel = ofKind(root, NODE_KINDS.related).find((n) => n.ref)
  assert.equal(rel.ref.harness, 'cindy')
  assert.equal(rel.ref.id, 'c1')
  assert.match(rel.detail, /401/)
  assert.equal(stats.related, 1)
})

/* ---------------------------------------------------------- wiki layer */

const wikiFacts = {
  decisions: ['用 Electron', '端口 4317', '全局热键 Ctrl+Alt+J'],
  pending: ['修 worktree'],
  sessions: 6,
  stale: true,
  cwdMissing: false,
}

test('project knowledge is its own branch, not mixed into the summary', () => {
  // A decision made three sessions ago is not in this session's summary. Folding
  // the two together would attribute one conversation's choices to the whole
  // project, or hide the project's history behind a short summary.
  const { root } = buildMindmap({ session, data: { summary: '## 目标\nx' }, wiki: wikiFacts })
  const wiki = root.children.find((c) => c.kind === NODE_KINDS.wiki)
  assert.ok(wiki, 'the wiki needs its own branch')
  assert.equal(wiki.label, '项目知识（跨会话）')
})

test('the branch says how many sessions it accumulated', () => {
  // Three decisions from one session and three from six are different evidence.
  const { root } = buildMindmap({ session, data: {}, wiki: wikiFacts })
  const wiki = root.children.find((c) => c.kind === NODE_KINDS.wiki)
  assert.match(wiki.detail, /6 个会话累积/)
})

test('a single-session page is not described as accumulated', () => {
  const { root } = buildMindmap({ session, data: {}, wiki: { ...wikiFacts, sessions: 1 } })
  const wiki = root.children.find((c) => c.kind === NODE_KINDS.wiki)
  assert.match(wiki.detail, /项目级/)
  assert.ok(!/累积/.test(wiki.detail))
})

test('the staleness warning is carried into the map', () => {
  const { root } = buildMindmap({ session, data: {}, wiki: wikiFacts })
  const wiki = root.children.find((c) => c.kind === NODE_KINDS.wiki)
  assert.match(wiki.detail, /可能过期/)
})

test('decisions and pending work are separate groups', () => {
  const { root } = buildMindmap({ session, data: {}, wiki: wikiFacts })
  const wiki = root.children.find((c) => c.kind === NODE_KINDS.wiki)
  const labels = wiki.children.map((c) => c.label)
  assert.ok(labels.some((l) => /已定决策 3/.test(l)))
  assert.ok(labels.some((l) => /未完成 1/.test(l)))
})

test('no wiki page means no branch, not an empty one', () => {
  // An absent page is not an empty wiki; drawing an empty branch would imply
  // the project has no history rather than no page yet.
  for (const wiki of [null, undefined, { decisions: [], pending: [] }]) {
    const { root } = buildMindmap({ session, data: {}, wiki })
    assert.equal(root.children.find((c) => c.kind === NODE_KINDS.wiki), undefined)
  }
})

test('a missing working directory is flagged in the wiki branch too', () => {
  const { root } = buildMindmap({ session, data: {}, wiki: { ...wikiFacts, cwdMissing: true } })
  const wiki = root.children.find((c) => c.kind === NODE_KINDS.wiki)
  const all = find(wiki, () => true)
  assert.ok(all.some((n) => n.status === 'missing'))
})

/* --------------------------------------------------- compressed narrative */

const compression = {
  overview: '## 目标\n做一件事\n\n## 脉络\n1. 第一步（第 1 段）\n2. 走错了，改道（第 2 段）\n\n## 未完成\n- 还没做完',
  parts: [
    { index: 0, startTurn: 0, endTurn: 24, turns: 25, text: '## 本段内容\n起点', chars: 900 },
    { index: 1, startTurn: 25, endTurn: 47, turns: 23, text: null, error: 'summary failed', chars: 900 },
  ],
  covered: 48,
  totalTurns: 48,
  failures: ['part 2: summary failed'],
}

test('the compressed narrative is its own branch', () => {
  const { root } = buildMindmap({ session, data: { compression } })
  const branch = root.children.find((c) => c.kind === NODE_KINDS.narrative)
  assert.ok(branch)
  assert.match(branch.label, /脉络/)
})

test('the overview states how much of the session it covers', () => {
  // Coverage is the difference between "a summary" and "a summary of the whole
  // thing"; the reader has to be able to tell.
  const { root } = buildMindmap({ session, data: { compression } })
  const branch = root.children.find((c) => c.kind === NODE_KINDS.narrative)
  assert.match(branch.detail, /1\/2 段/)
  assert.match(branch.detail, /48 轮/)
})

test('every part carries the turn range that opens its original', () => {
  // This pointer is what makes the map checkable rather than a set of claims.
  const { root } = buildMindmap({ session, data: { compression } })
  const parts = ofKind(root, NODE_KINDS.part).filter((n) => Array.isArray(n.range))
  assert.equal(parts.length, 2)
  assert.deepEqual(parts[0].range, [0, 24])
  assert.deepEqual(parts[1].range, [25, 47])
})

test('a part that failed is shown with its range, not omitted', () => {
  // A gap in compression must look like a gap. Leaving it out would read as
  // "nothing happened in turns 25-47".
  const { root } = buildMindmap({ session, data: { compression } })
  const failed = ofKind(root, NODE_KINDS.part).find((n) => n.status === 'failed')
  assert.ok(failed)
  assert.match(failed.detail, /summary failed/)
  assert.deepEqual(failed.range, [25, 47])
})

test('a dead end in the overview is typed apart from ordinary notes', () => {
  const { root } = buildMindmap({
    session,
    data: { compression: { overview: '## 明确走错、不要重复的\n- 读 OneDrive 占位文件', parts: [{ index: 0, startTurn: 0, endTurn: 3, turns: 4, text: 'x' }] } },
  })
  const branch = root.children.find((c) => c.kind === NODE_KINDS.narrative)
  const wrong = find(branch, (n) => /走错/.test(n.label))[0]
  assert.ok(wrong, 'the wrong-turns section must be its own node')
})

test('no compression means no narrative branch', () => {
  for (const c of [null, undefined, { parts: [] }]) {
    const { root } = buildMindmap({ session, data: { compression: c } })
    assert.equal(root.children.find((x) => x.kind === NODE_KINDS.narrative), undefined)
  }
})
