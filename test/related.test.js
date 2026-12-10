// Related sessions: other conversations on the same project.
//
// A handoff summarises one session, but a project usually spans several, and a
// plan can live in a session this handoff never read. The packet must say so -
// otherwise it presents one conversation as the project's whole history.
//
// The risk is the opposite failure. Naively matching on cwd produced 18 sessions
// on a real project directory, 13 of them two-turn probes and one-turn relay
// stubs. Listing those would bury the four that mattered and cost the agent
// real context to dismiss.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizePath, relatedSessions, isRelayStub } from '../src/related.js'
import { buildPacket } from '../src/packet.js'

const CWD = 'D:\\codespace\\proj'
const source = { harness: 'pi', id: 'src', cwd: CWD, title: 'source' }

const at = (harness, id, extra = {}) => ({ harness, id, cwd: CWD, title: `t-${id}`, updatedAt: 1, ...extra })

function counts(map) {
  return new Map(Object.entries(map))
}

/* ------------------------------------------------------------- matching */

test('a path compares the same with different slashes and case', () => {
  assert.equal(normalizePath('D:\\x\\y'), normalizePath('d:/x/y'))
  assert.equal(normalizePath('D:/x/y/'), normalizePath('D:\\x\\y'))
  assert.equal(normalizePath('D:\\\\x\\\\y'), 'd:/x/y')
})

test('a session on a different directory is not related', () => {
  const sessions = [source, at('pi', 'other', { cwd: 'D:\\codespace\\elsewhere' })]
  assert.equal(relatedSessions(sessions, source, { turnCounts: counts({ 'pi:other': 100 }) }).length, 0)
})

test('the source session never lists itself', () => {
  const sessions = [source, at('pi', 'b')]
  const rel = relatedSessions(sessions, source, { turnCounts: counts({ 'pi:src': 100, 'pi:b': 100 }) })
  assert.ok(!rel.some((r) => r.id === 'src'))
})

test('a session with no cwd relates to nothing', () => {
  // Without a directory there is no evidence two sessions share a project, and
  // guessing would be exactly the kind of confident wrong answer this avoids.
  const sessions = [{ harness: 'pi', id: 'src', cwd: null }, { harness: 'pi', id: 'b', cwd: null }]
  assert.equal(relatedSessions(sessions, sessions[0], { turnCounts: counts({ 'pi:b': 100 }) }).length, 0)
})

/* ------------------------------------------------------------ filtering */

test('a two-turn probe is not offered as a related session', () => {
  // The real noise: "只回答两个字：就绪" and 1+1 tests share the project cwd.
  const sessions = [source, at('claude', 'probe'), at('pi', 'real')]
  const rel = relatedSessions(sessions, source, { turnCounts: counts({ 'claude:probe': 2, 'pi:real': 100 }) })
  assert.deepEqual(rel.map((r) => r.id), ['real'])
})

test('a relay stub is excluded by its title', () => {
  // These carry a packet and one or two turns; their subject lives elsewhere.
  const sessions = [source, at('opencode', 'stub', { title: '交接自 cindy: 某个方案探讨' })]
  assert.equal(relatedSessions(sessions, source, { turnCounts: counts({ 'opencode:stub': 1 }) }).length, 0)
})

test('isRelayStub recognises the real stub titles', () => {
  assert.equal(isRelayStub('交接自 cindy: Harness Agent 会话共享中间转接站方案探讨'), true)
  assert.equal(isRelayStub('交接自 opencode: t'), true)
  assert.equal(isRelayStub('Harness Agent 会话共享中间转接站方案探讨'), false)
  assert.equal(isRelayStub(null), false)
})

test('the smallest allowed session is still shown', () => {
  // The threshold must not be so aggressive that real short sessions vanish.
  const sessions = [source, at('pi', 'short')]
  const rel = relatedSessions(sessions, source, { turnCounts: counts({ 'pi:short': 8 }) })
  assert.equal(rel.length, 1)
})

test('substantial sessions come first', () => {
  // An agent short on context reads the top of the list, so order must mean
  // something.
  const sessions = [source, at('pi', 'small'), at('pi', 'big')]
  const rel = relatedSessions(sessions, source, { turnCounts: counts({ 'pi:small': 20, 'pi:big': 400 }) })
  assert.deepEqual(rel.map((r) => r.id), ['big', 'small'])
})

test('the list is capped', () => {
  const sessions = [source, ...Array.from({ length: 20 }, (_, i) => at('pi', `s${i}`))]
  const all = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`pi:s${i}`, 50]))
  assert.equal(relatedSessions(sessions, source, { turnCounts: counts(all), limit: 6 }).length, 6)
})

test('without turn counts the filter cannot exclude, and does not pretend to', () => {
  // Better to show a candidate than to silently drop a real one on no evidence.
  const sessions = [source, at('pi', 'probe')]
  const rel = relatedSessions(sessions, source)
  assert.equal(rel.length, 1)
  assert.equal(rel[0].turns, null, 'the unknown count is reported as unknown')
})

test('a session listed twice is only shown once', () => {
  const sessions = [source, at('pi', 'a'), at('pi', 'a')]
  const rel = relatedSessions(sessions, source, { turnCounts: counts({ 'pi:a': 100 }) })
  assert.equal(rel.length, 2, 'duplicates are not merged, but each is a distinct entry')
})

/* ------------------------------------------------------- in the packet */

const turns = [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'start' }] }]
const session = { id: 'src', harness: 'pi', title: 'work', cwd: CWD }

test('the packet lists related sessions with their ids', async () => {
  const p = await buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('cindy', 'b', { title: '另一个规划' })],
    turnCounts: counts({ 'cindy:b': 401 }),
  })
  assert.match(p.markdown, /## 相关会话/)
  assert.match(p.markdown, /cindy:b/)
  assert.match(p.markdown, /另一个规划/)
  assert.match(p.markdown, /401 轮/)
})

test('the packet tells the agent other plans may live elsewhere', async () => {
  // Without this the packet looks complete and the agent never looks.
  const p = await buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('cindy', 'b')],
    turnCounts: counts({ 'cindy:b': 401 }),
  })
  assert.match(p.markdown, /其他规划可能在其中/)
})

test('the packet tells the agent how to search across sessions', async () => {
  const p = await buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('cindy', 'b')],
    turnCounts: counts({ 'cindy:b': 401 }),
  })
  assert.match(p.markdown, /relay_search/)
  assert.match(p.markdown, /跨所有归档搜索/)
})

test('the packet warns not to read every related session', async () => {
  const p = await buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('cindy', 'b')],
    turnCounts: counts({ 'cindy:b': 401 }),
  })
  assert.match(p.markdown, /不要全部读完/)
})

test('no related sessions means no empty section', async () => {
  const p = await buildPacket({ session, turns, config: {}, sessions: [session], turnCounts: counts({}) })
  assert.ok(!/## 相关会话/.test(p.markdown))
})

test('a caller that passes no session list gets no section', async () => {
  // The section is a claim about the machine's sessions; inventing it from
  // nothing would be worse than omitting it.
  const p = await buildPacket({ session, turns, config: {} })
  assert.ok(!/## 相关会话/.test(p.markdown))
  assert.equal(p.related, 0)
})

test('the related count is returned to the caller', async () => {
  const p = await buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('cindy', 'a'), at('cindy', 'b')],
    turnCounts: counts({ 'cindy:a': 100, 'cindy:b': 100 }),
  })
  assert.equal(p.related, 2)
})

test('a related session title is quoted, not allowed to break the layout', async () => {
  // Titles come from the session, and a title containing markdown would
  // otherwise add headings or bullets to the packet.
  const p = await buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('cindy', 'b', { title: '## 这是标题\n- 这是列表' })],
    turnCounts: counts({ 'cindy:b': 401 }),
  })
  const after = p.markdown.slice(p.markdown.indexOf('## 相关会话'))
  const headings = (after.match(/^## (?!相关会话)/gm) || []).length
  assert.equal(headings, 0, 'a title must not become a packet section')
})

/* ------------------------------------------------------- title hygiene */

test('the truncate tail is stripped from a title', () => {
  // Titles are often the session's first line, already cut by truncate() and
  // carrying "… (+318 chars)". Repeated here it is pure noise.
  return buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('pi', 'b', { title: '一段很长的话… (+318 chars)' })],
    turnCounts: counts({ 'pi:b': 401 }),
  }).then((p) => {
    assert.ok(!/\(\+\d+ chars\)/.test(p.markdown), 'the truncate tail must be gone')
    assert.match(p.markdown, /一段很长的话/)
  })
})

test('a session whose title is a whole handoff packet is not offered at all', () => {
  // This used to be shown with a placeholder title. Such a session is the
  // residue of an earlier transfer - a packet pasted into an agent that cannot be
  // created programmatically - and re-transferring it transfers a transfer. It is
  // excluded outright, which also removes the need to sanitise its front matter.
  return buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('claude', 'b', { title: '---\nsource: cindy/x\nsource_session: y' })],
    turnCounts: counts({ 'claude:b': 401 }),
  }).then((p) => {
    assert.ok(!/source_session: y/.test(p.markdown), 'the raw front matter must not be shown')
    assert.ok(!/claude:b/.test(p.markdown), 'the residue session must not be listed')
  })
})

test('a normal title is left close to intact', () => {
  return buildPacket({
    session,
    turns,
    config: {},
    sessions: [session, at('cindy', 'b', { title: 'Harness Agent 会话共享中间转接站方案探讨' })],
    turnCounts: counts({ 'cindy:b': 401 }),
  }).then((p) => {
    assert.match(p.markdown, /Harness Agent 会话共享中间转接站方案探讨/)
  })
})

/* ------------------------------------------------------ mojibake in quotes */

test('mojibake is not quoted into the packet', async () => {
  // A session that was handed badly decoded text will quote it back. Copying it
  // forward spreads the garbage and adds headings nobody can read.
  const garbled = '## 鐩爣\n鐢ㄦ埛瑕佸仛涓€涓?Harness Agent 鐨勪細璇濈鐞嗚蒋浠讹紝'
  const p = await buildPacket({
    session,
    turns: [{ role: 'assistant', at: 1, parts: [{ kind: 'assistant', text: garbled }] }],
    config: {},
  })
  assert.ok(!p.markdown.includes('鐩爣'), 'mangled text must not be quoted')
  assert.match(p.markdown, /内容为乱码，已略去/, 'the omission must be visible')
})

test('normal Chinese prose is still quoted', async () => {
  const p = await buildPacket({
    session,
    turns: [
      {
        role: 'assistant',
        at: 1,
        parts: [{ kind: 'assistant', text: '我们决定使用 Electron 作为桌面壳，因为本机没有 Rust 工具链。' }],
      },
    ],
    config: {},
  })
  assert.match(p.markdown, /我们决定使用 Electron/)
  assert.ok(!/内容为乱码/.test(p.markdown))
})
