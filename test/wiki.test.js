// Wiki tests.
//
// The wiki is the delivery channel that works for harnesses with no
// programmatic entry point: agents cannot be handed a packet, but they can read
// a file. That makes these tests about two things - never writing a credential
// to disk, and never writing a page so noisy that it gets ignored.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeWiki, writeIndex, readWiki, wikiRoot, projectSlug, renderProjectPage } from '../src/wiki.js'

function tempWiki() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionbus-wiki-'))
  return { dir, config: { wiki: { dir }, packet: { dir: '.relay/handoffs' } } }
}

const SECRET = 'sk-ant-api03-aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW'

function turn(role, parts) {
  return { role, at: Date.now(), parts }
}

test('wikiRoot defaults to the home directory, never a project', () => {
  // A wiki inside a project can be committed by accident.
  const root = wikiRoot({})
  // Either directory name is valid: an un-migrated install still resolves to the
  // old one, and the assertion is about it being user-level, not which name won.
  assert.match(root, /\.(rakko-memo|sessionbus)[\\/]wiki$/)
  assert.ok(!root.startsWith(process.cwd()))
})

test('projectSlug is stable and keeps same-named projects apart', () => {
  assert.equal(projectSlug('C:/a/expo'), projectSlug('C:/a/expo/'))
  assert.equal(projectSlug('C:\\a\\expo'), projectSlug('C:/a/expo'))
  assert.notEqual(projectSlug('C:/a/expo'), projectSlug('C:/b/expo'))
  assert.match(projectSlug('C:/a/expo'), /^expo-[\w]+$/)
  // No path separators or other hostile characters reach the filename.
  assert.ok(!projectSlug('C:/a/../b/expo').includes('/'))
  assert.ok(!projectSlug('C:/a/expo').includes('\\'))
})

test('a credential never reaches a wiki file', () => {
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's1', harness: 'opencode', cwd: path.join(dir, 'proj'), title: 'T' },
    turns: [
      turn('user', [{ kind: 'user', text: 'set the key' }]),
      turn('assistant', [
        { kind: 'assistant', text: `Use ${SECRET} for the client` },
        { kind: 'tool_call', tool: 'bash', input: { env: { OPENAI_API_KEY: SECRET } } },
        { kind: 'tool_result', tool: 'bash', text: `export TOKEN=${SECRET}` },
      ]),
    ],
    summary: `the key is ${SECRET}`,
    packet: { markdown: `# packet\n${SECRET}\n`, file: path.join(dir, 'p.md') },
    config,
  })

  assert.ok(result.redactions >= 3, `expected redactions, got ${result.redactions}`)

  // Every file the wiki wrote, not just the page: the archive is on disk too.
  const files = [result.projectFile, result.sessionFile, result.indexFile].filter(Boolean)
  assert.equal(files.length, 3)
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(!text.includes(SECRET), `secret leaked into ${path.basename(file)}`)
  }
  assert.ok(result.redactedKinds.length > 0)
})

test('redaction is reported, not silent', () => {
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's2', harness: 'cindy', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [turn('assistant', [{ kind: 'assistant', text: `key ${SECRET}` }])],
    summary: null,
    packet: null,
    config,
  })
  assert.ok(result.redactions > 0)
  assert.ok(result.redactedKinds.includes('api-key'))
})

test('a missing working directory is flagged in the page', () => {
  const { dir, config } = tempWiki()
  const gone = path.join(dir, 'deleted-project')
  const result = writeWiki({
    session: { id: 's3', harness: 'opencode', cwd: gone, title: 'T' },
    turns: [turn('user', [{ kind: 'user', text: 'do the thing' }])],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  assert.match(page, /工作目录已不存在/)
  assert.ok(page.includes(gone))
})

test('a page states that it may be stale', () => {
  // A wiki outlives the session that wrote it. Without this, a stale page is
  // indistinguishable from a current one.
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's4', harness: 'opencode', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [turn('user', [{ kind: 'user', text: 'x' }])],
    summary: null,
    packet: null,
    config,
  })
  // The wording changed after a wrong answer was traced to it. "内容可能已过期" is a
  // general apology; a reader cannot act on it. What the page now says is which
  // questions it answers - it records decisions and reasoning, not current values.
  const page = fs.readFileSync(result.projectFile, 'utf8')
  assert.match(page, /不是代码现状/)
  assert.match(page, /以代码为准/)
})

test('a decision naming a concrete value is marked as recorded, not current', () => {
  // An agent answered "the --accent-text token is #2f5bbd" from a page that said so -
  // because a session proposed it. The code holds #1d5fb0. The page had no way to say
  // which of those it meant.
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's5', harness: 'opencode', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [
      turn('user', [{ kind: 'user', text: '配色' }]),
      turn('assistant', [
        {
          kind: 'assistant',
          text: '## 决策\n- 新增 `--accent-text` 令牌（亮 `#2f5bbd` / 暗 `#5b8cff`），94 处批量替换。\n',
        },
      ]),
    ],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  const line = page.split('\n').find((l) => l.includes('accent-text') && l.startsWith('- '))
  assert.ok(line, 'the decision must be on the page')
  assert.match(line, /记录值，非代码现状/)
})

test('a decision with no concrete value is not marked, because it cannot drift', () => {
  // "抽契约不抽代码" stays true whether or not anyone implemented it. Marking it would
  // make the warning noise, and a warning on every line is read on no line.
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's6', harness: 'opencode', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [
      turn('user', [{ kind: 'user', text: '方向' }]),
      turn('assistant', [{ kind: 'assistant', text: '## 决策\n- 抽契约不抽代码\n' }]),
    ],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  const line = page.split('\n').find((l) => l.includes('抽契约不抽代码') && l.startsWith('- '))
  assert.ok(line, 'the decision must be on the page')
  assert.ok(!line.includes('记录值'), 'a durable decision carries no value warning')
})

test('decisions come from plan structure, not from scratchpad narration', () => {
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's5', harness: 'opencode', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [
      turn('assistant', [
        {
          kind: 'assistant',
          text: [
            '## 技术选型',
            '- **UI 库**: NativeWind v4',
            '- **打包**: electron-builder',
          ].join('\n'),
        },
      ]),
      // Reasoning scratchpad and mid-sentence fragments must not become decisions.
      turn('assistant', [
        { kind: 'reasoning', text: 'Let me try the full paths. Then s first and list and start executing' },
        { kind: 'assistant', text: "npx isn't in PATH; I'll use the full path to npx.cmd" },
      ]),
    ],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  const section = page.slice(page.indexOf('## 已定决策')).split('\n## ')[0]

  assert.match(section, /NativeWind v4/)
  assert.match(section, /electron-builder/)
  for (const junk of ['Let me try', 's first', 'list and start', 'full path to']) {
    assert.ok(!section.includes(junk), `scratchpad noise leaked: ${junk}`)
  }
})

test('a revised decision replaces the earlier one', () => {
  // The real session planned NativeWind v5, then rewrote the plan to v4.
  // Listing both would tell the next agent to use two UI libraries at once.
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's6', harness: 'opencode', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [
      turn('assistant', [
        { kind: 'assistant', text: '## 技术选型\n- **UI 库**: NativeWind v5（Tailwind v4）' },
      ]),
      turn('assistant', [
        { kind: 'assistant', text: '## 技术选型\n- **UI 库**: NativeWind v4（Tailwind v3）' },
      ]),
    ],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  const section = page.slice(page.indexOf('## 已定决策')).split('\n## ')[0]

  assert.match(section, /NativeWind v4/, 'the newest decision must win')
  assert.ok(!section.includes('NativeWind v5'), 'the superseded decision must be gone')
})

test('tool failures are listed and prose is not mistaken for them', () => {
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's7', harness: 'opencode', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [
      turn('assistant', [
        { kind: 'tool_result', tool: 'bash', error: true, text: 'StatusCode: 404 GET /nope' },
        { kind: 'tool_result', tool: 'bash', text: 'ok' },
        { kind: 'assistant', text: 'The 404 was unrelated' },
      ]),
    ],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  assert.match(page, /404 GET \/nope/)
  assert.ok(!page.includes('- ok'), 'a successful result is not a known problem')
})

test('INDEX is rebuilt from disk, so deleted pages leave no dangling rows', () => {
  const { dir, config } = tempWiki()
  const a = writeWiki({
    session: { id: 'a', harness: 'opencode', cwd: path.join(dir, 'one'), title: 'One' },
    turns: [turn('user', [{ kind: 'user', text: 'x' }])],
    summary: null,
    packet: null,
    config,
  })
  writeWiki({
    session: { id: 'b', harness: 'claude', cwd: path.join(dir, 'two'), title: 'Two' },
    turns: [turn('user', [{ kind: 'user', text: 'y' }])],
    summary: null,
    packet: null,
    config,
  })

  let index = fs.readFileSync(a.indexFile, 'utf8')
  assert.match(index, /projects: 2/)

  fs.rmSync(a.projectFile)
  index = fs.readFileSync(writeIndex(a.root), 'utf8')
  assert.match(index, /projects: 1/)
  assert.ok(!index.includes('One'), 'a deleted page must not stay in the index')
})

test('INDEX flags projects whose directory is gone', () => {
  const { dir, config } = tempWiki()
  const gone = path.join(dir, 'vanished')
  const result = writeWiki({
    session: { id: 'c', harness: 'opencode', cwd: gone, title: 'Gone' },
    turns: [turn('user', [{ kind: 'user', text: 'x' }])],
    summary: null,
    packet: null,
    config,
  })
  assert.match(fs.readFileSync(result.indexFile, 'utf8'), /目录不存在/)
})

test('readWiki reports what exists without throwing on an empty root', () => {
  const { config } = tempWiki()
  const empty = readWiki(config)
  assert.equal(empty.index, null)
  assert.deepEqual(empty.projects, [])
})

test('an LLM summary is used when present', () => {
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's8', harness: 'opencode', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [turn('user', [{ kind: 'user', text: 'the original goal' }])],
    summary: '## 摘要\nA tight summary of the work.',
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  assert.match(page, /A tight summary of the work/)
})

test('mangled text is kept out of the page', () => {
  // A real handoff packet was pasted into a Cindy session after its encoding
  // had already been mangled in transit. Quoting it would pass the damage on.
  const { dir, config } = tempWiki()
  const mangled = '浜ゆ帴锛欵xpo 54妯睆搴旂敤璺ㄥ钩鍙版柟妗? 鏈敓鎴樿銆備互涓嬩负纭畾鎬у唴瀹癸紙浠ｇ爜鐘舵€併€佹渶杩戝璇濄€佸伐鍏疯褰曪級銆?'
  const result = writeWiki({
    session: { id: 's9', harness: 'cindy', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [
      turn('assistant', [{ kind: 'assistant', text: mangled }]),
      turn('assistant', [{ kind: 'assistant', text: '在当前项目中使用 expo 54 实现一个横屏应用' }]),
    ],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  assert.ok(!page.includes('浜ゆ帴'), 'mojibake must not reach the page')
  assert.ok(!page.includes('鐩爣'), 'mojibake must not reach the page')
  // The readable turn still makes it in.
  assert.match(page, /实现一个横屏应用/)
})

test('mangled text inside a user turn is also skipped', () => {
  const { dir, config } = tempWiki()
  const result = writeWiki({
    session: { id: 's10', harness: 'cindy', cwd: path.join(dir, 'p'), title: 'T' },
    turns: [turn('user', [{ kind: 'user', text: '鐩爣鍦ㄥ綋鍏堥」鐩腑浣跨敤expo 54瀹炵幇涓€涓í灞忓簲鐢' }])],
    summary: null,
    packet: null,
    config,
  })
  const page = fs.readFileSync(result.projectFile, 'utf8')
  assert.ok(!page.includes('鐩爣'))
})

test('a Chinese project directory produces a readable slug, not a row of underscores', () => {
  // `\w` is ASCII-only. Measured on a real project directory named
  // 新项目实施方案决策群-870f92d0-..., the slug was `__________-870f92d0-...`: every
  // Chinese project collided on `safe` and only the hash told them apart.
  const slug = projectSlug('C:/x/dialogues/新项目实施方案决策群-870f92d0-3d79')
  assert.match(slug, /新项目实施方案决策群/)
  assert.ok(!/^_+/.test(slug), `slug must not start with underscores: ${slug}`)
  assert.match(slug, /-3d79$|-[0-9a-z]+$/, 'the hash suffix still separates same-named projects')
})

test('a title carrying the truncation tail is cleaned in the page and its links', () => {
  // A title that is the session's first line arrives as `… (+8760 chars)`, which
  // reads as part of the name in the H1, the front matter and every link.
  const noisy = {
    harness: 'pi',
    id: 's1',
    title: 'A very long first line that was cut… (+8760 chars)',
    cwd: 'C:/proj',
  }
  const page = renderProjectPage({
    session: noisy,
    turns: [turn('user', [{ kind: 'user', text: 'hello' }])],
    summary: null,
    packet: null,
    previous: null,
  })
  assert.ok(!page.includes('(+8760 chars)'), 'the tail must not reach the page')
  // The H1 is the project now, not the session's first line. A session title describes a
  // task; a project page is about a project. `C:/proj` names it, and the noisy title
  // appears nowhere - which is the point this test was written to protect.
  assert.match(page, /^# proj$/m)
  assert.ok(!page.includes('A very long first line'), 'a session title is not a project name')
})

test('a session with no cwd still gets its title, because there is nothing better', () => {
  // The rule is "the project directory names the page". With no directory there is no
  // name to use, and a cleaned session title is better than a blank H1.
  const page = renderProjectPage({
    session: { harness: 'pi', id: 's2', title: 'A very long first line that was cut… (+8760 chars)', cwd: null },
    turns: [turn('user', [{ kind: 'user', text: 'hello' }])],
    summary: null,
    packet: null,
    previous: null,
  })
  assert.match(page, /^# A very long first line that was cut$/m)
  assert.ok(!page.includes('(+8760 chars)'))
})

// A project page lists the other sessions in the same project. For sessions with no
// project at all - Cindy keeps one conversation per dialogue UUID - "the same
// project" has to mean the same group the session list uses, or the page lists
// exactly one session: itself.
//
// Measured before the fix: five sessions digested into that group, and the page
// reported `sessions_merged: 3` for a run that had written five, because each write
// could only see its own page.
test('sessions with no project share one page, not one page each', () => {
  const address = (n) =>
    `C:/Users/x/AppData/Roaming/Cindy/owners/abc/dialogues/2026-12-11/0000000${n}-1111-2222-3333-44444444444${n}`
  const sessions = [1, 2, 3].map((n) => ({
    harness: 'cindy',
    id: `s${n}`,
    title: `session ${n}`,
    cwd: address(n),
  }))
  const slugs = sessions.map((s) => projectSlug(s.cwd))
  assert.deepEqual(slugs, ['unknown', 'unknown', 'unknown'], 'all three belong to one group')

  // And a real project keeps its own slug, so this did not collapse everything.
  assert.notEqual(projectSlug('/work/loop-forge'), 'unknown')
})

// A project page describes a project. Its title and summary are therefore not "the
// latest session's" - they are the best description available, and a session that
// says less must not replace one that says more.
//
// Measured on `rakko-agent`, 49 sessions: the page was titled `只说两个字：你好` and its
// summary said that instruction was unrelated to the project, because that session
// happened to be digested last. The decisions beneath it were the real content.
test('a smaller session does not retitle or re-summarise a project page', () => {
  const { dir, config } = tempWiki()
  const big = {
    harness: 'claude',
    id: 'big',
    title: 'rakko-agent',
    cwd: '/proj/rakko-agent',
  }
  const small = { harness: 'claude', id: 'small', title: '只说两个字：你好', cwd: '/proj/rakko-agent' }

  writeWiki({
    session: big,
    turns: Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      at: 1000 + i,
      parts: [{ kind: i % 2 ? 'assistant' : 'user', text: `turn ${i} about the project` }],
    })),
    summary: 'rakko-agent 是一个 Electron + React 桌面应用，当前在 Phase 3。',
    config,
  })

  writeWiki({
    session: small,
    turns: [{ role: 'user', at: 9, parts: [{ kind: 'user', text: '只说两个字：你好' }] }],
    summary: '用户要求仅回复你好两个字。',
    config,
  })

  const { projects } = readWiki(config)
  const page = fs.readFileSync(projects[0].file, 'utf8')
  assert.match(page, /^title: "rakko-agent"$/m, 'the bigger session keeps the title')
  assert.match(page, /Electron \+ React/, 'and keeps the summary')
  // The newest session's turns still appear in  - that section is about the
  // latest exchange, and hiding it would lose real content. What must not happen is
  // the greeting becoming the page's own name or summary.
  const head = page.split('## 最近对话')[0]
  assert.equal(/只说两个字/.test(head), false, 'the greeting does not title or summarise the page')
  fs.rmSync(dir, { recursive: true, force: true })
})
