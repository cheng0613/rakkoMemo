// A session page is the compression, rendered so a human and an agent can read
// it. What these tests pin is not the formatting but the things a reader must
// never be misled about:
//
//   - a claim must name the turns it rests on, so it can be checked
//   - a part the model failed on must appear as failed, not vanish
//   - a page must never be written for a session that has no compression, since
//     an empty page reads as "processed, nothing there"
//   - the page must say it describes a finished conversation, not current code

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  renderSessionPage,
  writeSessionPage,
  readSessionPage,
  listSessionPages,
  sessionPagePath,
  sessionPageDir,
} from '../src/session-page.js'

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-page-'))
  return { dir, config: { relay: { dir }, wiki: { dir: path.join(dir, 'wiki') }, archive: { dir: path.join(dir, 'archive') } } }
}

const session = (over = {}) => ({
  harness: 'cindy',
  id: '75ba7d5e',
  title: '把会话转接到另一个 Agent',
  cwd: 'C:/Users/chiaki/proj',
  ...over,
})

/** What `compressSession` returns, in the shape the cache stores. */
const compression = (over = {}) => ({
  overview: '这个会话在讨论跨 Harness 的会话转接。',
  parts: [
    { index: 0, startTurn: 0, endTurn: 11, turns: 12, chars: 900, text: '第一段：确定了只读源数据库。' },
    { index: 1, startTurn: 12, endTurn: 29, turns: 18, chars: 1200, text: '第二段：实现了归档写入。' },
  ],
  failures: [],
  covered: 30,
  totalTurns: 30,
  compressedChars: 2100,
  originalChars: 51000,
  compressedAt: '2026-12-10T00:00:00.000Z',
  ...over,
})

test('each segment names the turns it rests on', () => {
  const text = renderSessionPage({ session: session(), compressed: compression(), archive: { turns: 30 } })
  // Turn numbers are shown 1-based because that is what relay_archive takes. The
  // segment TEXT is no longer printed - a page inlining every part was 100-136 KB on
  // this machine - but the ranges still have to be there, because they are how a
  // reader asks for the stretch it wants.
  assert.match(text, /第 1–12 轮/)
  assert.match(text, /第 13–30 轮/)
  assert.equal(text.includes('第一段'), false, 'segment text stays in the cache, not on the page')
})

test('the overview is rendered as its own section, before the segment index', () => {
  const text = renderSessionPage({ session: session(), compressed: compression() })
  const overviewAt = text.indexOf('## 总览')
  const indexAt = text.indexOf('## 分段目录')
  assert.ok(overviewAt > 0)
  assert.ok(indexAt > 0)
  assert.ok(overviewAt < indexAt, 'the overview must come first: it is what the page is about')
})

test('a single-part session prints its part, because the part IS the page', () => {
  // The index exists to tell a reader which stretch to fetch. With one part there is
  // nothing to choose between, so listing a table of one row would be ceremony.
  const one = compression({
    overview: null,
    parts: [{ index: 0, startTurn: 0, endTurn: 9, turns: 10, chars: 400, text: '唯一的正文。' }],
  })
  const text = renderSessionPage({ session: session(), compressed: one })
  assert.match(text, /唯一的正文/)
  assert.equal(text.includes('## 分段目录'), false)
})

test('headings inside the model\'s output are demoted, not promoted to page sections', () => {
  // Measured on a real session: the overview opened with its own `## 目标`, printed
  // at page level, so `## 总览` looked empty and `## 目标` looked like the page's own
  // structure. A reader cannot tell which headings describe the conversation.
  const withHeadings = compression({
    overview: '## 目标\n\n评估两个项目的可行性。\n\n## 脉络\n\n1. 起点',
  })
  const text = renderSessionPage({ session: session(), compressed: withHeadings })

  const lines = text.split('\n')
  const overviewIndex = lines.indexOf('## 总览')
  assert.ok(overviewIndex > -1)
  // The next non-empty line must be content, not another page-level heading.
  const next = lines[overviewIndex + 1]
  assert.equal(next, '', 'a blank line separates the section heading from content')
  assert.ok(
    !/^##\s/.test(lines[overviewIndex + 2]),
    `the overview's own headings must not be at page level: ${lines[overviewIndex + 2]}`,
  )
  // And they are still present, just deeper.
  assert.match(text, /^#### 目标$/m)
  assert.match(text, /^#### 脉络$/m)
})

test('a demoted heading never becomes an empty line', () => {
  // Checked through the overview, which is what the page prints now. The rule is
  // about how model output is demoted wherever it appears, so where the text lives
  // does not change what is being tested.
  const deep = compression({ overview: '### 深层标题\n正文' })
  const text = renderSessionPage({ session: session(), compressed: deep })
  // ### -> #####, still a heading.
  assert.match(text, /^##### 深层标题$/m)
})

test('a hash inside a fenced block is content, not a heading', () => {
  // A pasted shell comment starts with `#`. Demoting it would corrupt the block.
  const fenced = compression({ overview: '```sh\n# 安装依赖\nnpm i\n```' })
  const text = renderSessionPage({ session: session(), compressed: fenced })
  assert.match(text, /^# 安装依赖$/m, 'the shell comment must stay exactly as written')
  assert.ok(!/^### 安装依赖$/m.test(text))
})

test('a part the model failed on is named as failed, not silently dropped', () => {
  const failed = compression({
    parts: [
      { index: 0, startTurn: 0, endTurn: 9, turns: 10, chars: 500, text: 'ok' },
      { index: 1, startTurn: 10, endTurn: 19, turns: 10, chars: 500, text: null, error: 'gateway timeout' },
    ],
  })
  const text = renderSessionPage({ session: session(), compressed: failed })
  assert.match(text, /未概括的片段/)
  assert.match(text, /第 11 轮起/)
  assert.match(text, /gateway timeout/)
})

test('a page is not rendered when there is no compression at all', () => {
  assert.equal(renderSessionPage({ session: session(), compressed: null }), null)
  // An empty compression is the same case: nothing to say is not a page.
  assert.equal(renderSessionPage({ session: session(), compressed: { parts: [] } }), null)
})

test('the page says it describes a past conversation, not current code', () => {
  const text = renderSessionPage({ session: session(), compressed: compression() })
  // The same defect the project page guards against: a stale page read as a
  // current one. This sentence is the guard.
  assert.match(text, /不是代码现状/)
  assert.match(text, /relay_archive/)
})

test('coverage is reported, so a reader can see what was not compressed', () => {
  const text = renderSessionPage({
    session: session(),
    compressed: compression({ covered: 20 }),
    archive: { turns: 44 },
  })
  assert.match(text, /\*\*覆盖\*\*/)
  assert.match(text, /44 轮/)
  assert.match(text, /已概括 20 轮/)
})

test('front matter carries the identity a reader needs to find the archive', () => {
  const text = renderSessionPage({ session: session(), compressed: compression() })
  assert.match(text, /^harness: cindy$/m)
  assert.match(text, /^session: 75ba7d5e$/m)
  assert.match(text, /^project: C:\/Users\/chiaki\/proj$/m)
  assert.match(text, /^turns: \d+$/m)
})

test('writing a page creates it under sessions/pages, apart from handoff packets', () => {
  const { config } = tempConfig()
  const written = writeSessionPage(config, { session: session(), compressed: compression() })
  assert.ok(written)
  assert.equal(written.file, sessionPagePath(config, session()))
  // The packets live in `sessions/`; pages must not be mixed in with them.
  assert.equal(path.basename(path.dirname(written.file)), 'pages')
  assert.ok(fs.existsSync(written.file))
})

test('nothing is written when there is nothing to render', () => {
  const { config } = tempConfig()
  const written = writeSessionPage(config, { session: session(), compressed: null })
  assert.equal(written, null)
  assert.deepEqual(listSessionPages(config), [])
})

test('a written page reads back, and lists by key', () => {
  const { config } = tempConfig()
  writeSessionPage(config, { session: session(), compressed: compression() })
  const read = readSessionPage(config, session())
  assert.ok(read)
  // The overview is what the page carries now; the segments are indexed by range.
  assert.match(read.text, /这个会话在讨论跨 Harness 的会话转接/)
  assert.match(read.text, /第 1–12 轮/)

  const list = listSessionPages(config)
  assert.deepEqual(list, ['cindy_75ba7d5e'])
})

test('an id with path characters cannot escape the page directory', () => {
  const { config } = tempConfig()
  const hostile = session({ id: '../../etc/passwd' })
  const file = sessionPagePath(config, hostile)
  assert.equal(path.dirname(file), sessionPageDir(config))
})

test('a credential in the compression is redacted before it reaches the disk', () => {
  const { config } = tempConfig()
  const leaky = compression({
    overview: '密钥是 sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  const written = writeSessionPage(config, { session: session(), compressed: leaky })
  const text = fs.readFileSync(written.file, 'utf8')
  assert.ok(!text.includes('sk-ant-api03-AAAA'), 'the raw key must not be on disk')
})

test('the same session id under two harnesses produces two pages', () => {
  const { config } = tempConfig()
  writeSessionPage(config, { session: session({ harness: 'cindy' }), compressed: compression() })
  writeSessionPage(config, { session: session({ harness: 'pi' }), compressed: compression() })
  assert.deepEqual(listSessionPages(config).sort(), ['cindy_75ba7d5e', 'pi_75ba7d5e'])
})
