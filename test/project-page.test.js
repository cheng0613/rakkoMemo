// The project page the panel reads.
//
// The panel's project screen is only as honest as this parser. Three things it must
// not do, each of which was a real defect found by reading a real page:
//
//   - read the wrong copy of a section. A page carries `## 已定决策` and the summary's
//     demoted `###### 已定决策`. Taking the first match read the summary's copy and
//     reported 20 decisions where the page's own section held 62.
//   - lose 未完成. It is written as a numbered list inside the summary, so a parser
//     that only looks for bullets under a `## ` heading reports zero open items for a
//     page that lists seven.
//   - turn a segment number into a turn number. `（第 3 段）` is not `（第 3 轮）`:
//     `relay_archive` takes a turn, so presenting one as the other sends a reader to
//     the wrong place.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readProjectPage, listProjectPages } from '../src/project-page.js'
import { projectSlug } from '../src/wiki.js'

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-project-page-'))
  const root = path.join(dir, 'wiki')
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true })
  return { dir, config: { relay: { dir }, wiki: { dir: root } }, root }
}

const CWD = '/work/demo'

/** A page shaped like the ones `writeWiki` actually produces. */
const PAGE = `---
project: ${CWD}
slug: demo-abc
updated: 2026-12-14T07:54:39.942Z
source_harness: cindy
source_session: s1
earlier_session: s0
sessions_merged: 2
title: "demo"
page_turns: 7190
---

# demo

> 本页记的是**会话里讨论过、定过的**，不是代码现状。内容可能已过期。

## 摘要

###### 目标

把交接做成无痛的。（第 1–11 段）

###### 已定决策

- 摘要里的一条决策。（第 2 段）
- 与页面自有段重复的一条。（第 1 段）

###### 未完成

1. 第一件没做完的事。（第 8 段）
2. 第二件没做完的事。（第 3 段）

###### 应忽略的内容

- 一条噪音。（第 3 段）

## 已定决策

- 页面自有的一条，带轮次和会话。（第 247 轮 · \`cindy:s0\` · 2026-12-11）
- 与页面自有段重复的一条。（第 1 段）

## 会话页

每个会话的压缩详情单独成页。

- [cindy:s1 — 第一个会话](pages/cindy_s1.md) · 208 轮
- [pi:s2 — 第二个会话](pages/pi_s2.md) · 400 轮
`

function writePage(config, root, text = PAGE, name = `${projectSlug(CWD)}.md`) {
  fs.writeFileSync(path.join(root, 'projects', name), text, 'utf8')
}

test('a project with no page is null, not an empty project', () => {
  const { config } = tempConfig()
  assert.equal(readProjectPage(CWD, config), null)
  assert.deepEqual(listProjectPages(config), [])
})

test('the page own decision section wins over the summary copy', () => {
  const { config, root } = tempConfig()
  writePage(config, root)
  const page = readProjectPage(CWD, config)
  // Two of its own, plus the summary's one that is not a duplicate.
  assert.equal(page.decisions.length, 3)
  assert.equal(page.decisions[0].text, '页面自有的一条，带轮次和会话。')
  assert.equal(page.decisions[0].turn, 247)
  assert.equal(page.decisions[0].session, 'cindy:s0')
})

test('未完成 is read from the summary numbered list', () => {
  const { config, root } = tempConfig()
  writePage(config, root)
  const page = readProjectPage(CWD, config)
  assert.equal(page.pending.length, 2)
  assert.equal(page.pending[0].text, '第一件没做完的事。')
})

test('a segment number is never reported as a turn', () => {
  const { config, root } = tempConfig()
  writePage(config, root)
  const page = readProjectPage(CWD, config)
  const fromSegment = page.pending[0]
  assert.equal(fromSegment.turn, null)
  assert.equal(fromSegment.block, '8')
})

test('the goal, the ignored list and the session pages come back', () => {
  const { config, root } = tempConfig()
  writePage(config, root)
  const page = readProjectPage(CWD, config)
  assert.match(page.goal, /把交接做成无痛的/)
  assert.equal(page.ignored.length, 1)
  assert.equal(page.sessionPages.length, 2)
  assert.deepEqual(page.sessionPages[0], {
    key: 'cindy:s1',
    title: '第一个会话',
    file: 'pages/cindy_s1.md',
    turns: 208,
  })
  assert.equal(page.title, 'demo')
  assert.equal(page.sessions, 2)
  assert.equal(page.stale, true)
})

test('the list counts what the page says, and says which item is next', () => {
  const { config, root } = tempConfig()
  writePage(config, root)
  const [row] = listProjectPages(config)
  assert.equal(row.open, 2)
  assert.equal(row.decisions, 3)
  assert.equal(row.next, '第一件没做完的事。')
})

test('a page with no front matter project field is left out of the list', () => {
  const { config, root } = tempConfig()
  writePage(config, root, '# 无归属\n\n## 已定决策\n\n- 一条\n', 'orphan.md')
  assert.deepEqual(listProjectPages(config), [])
})
