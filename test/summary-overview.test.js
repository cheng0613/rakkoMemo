// The page must carry the overview, not forty copies of the chunk headings.
//
// Measured on `css-pilot-course-review` before the fix: the page's summary was 11,717
// characters of stitched parts - `本段内容 / 决策 / 失误与返工 / 离题内容 / 产物`
// repeated once per chunk - while the compression on disk held an 11,177 character
// overview with a `## 未完成` section naming three open items.
//
// The page lost because `pickLonger` compared lengths, and a stitched list is always
// longer than the overview it was made from. So the one section the memory layer exists
// to answer was the one the page could not show.

import test from 'node:test'
import assert from 'node:assert/strict'

import { renderProjectPage } from '../src/wiki.js'

const SESSION = { id: 'aaa', harness: 'pi', cwd: 'C:/proj', turnCount: 349, updatedAt: 1_700_000_000_000 }

const OVERVIEW = `## 目标
完成字典页迁移。

## 脉络
1. 只读排查（第 1 段）。

## 已定决策
- 用 keep-alive 保留列表状态。

## 未完成
1. 字典数据页是否真正能打开从未在运行时验证（第 18 段）。
2. 详情页内刷新不发请求的问题根因未确认（第 21 段）。

## 应忽略的内容
无。`

/** Four chunks of the same five headings, which is what a fallback summary is. */
function chunkList(n = 4) {
  return Array.from({ length: n })
    .map(
      (_, i) => `## 本段内容
第 ${i + 1} 段发生的事，写得比 overview 更啰嗦一些。

## 决策
- 决策 ${i + 1}

## 失误与返工
- 返工 ${i + 1}

## 离题内容
无

## 产物
- 文件 ${i + 1}.vue`,
    )
    .join('\n\n')
}

function render(summary, previous) {
  const page = renderProjectPage({
    session: SESSION,
    turns: [],
    summary,
    packet: null,
    previous,
    sessionPages: [],
  })
  return typeof page === 'string' ? page : page.body
}

/** The text under the first heading named `未完成`, at whatever level it sits. */
function pendingSection(text) {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => /^#{2,6}\s*未完成\s*$/.test(l))
  if (at === -1) return null
  const level = lines[at].match(/^#+/)[0].length
  const out = []
  for (let i = at + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+)\s/)
    if (m && m[1].length <= level) break
    out.push(lines[i])
  }
  return out.join('\n').trim()
}

test('an overview replaces a longer chunk list', () => {
  // The exact shape of the failure: prior is longer, incoming is the overview.
  const prior = render(chunkList(11))
  assert.ok(prior.length > 0)
  const page = render(OVERVIEW, prior)

  assert.ok(pendingSection(page), 'the page has a 未完成 section')
  assert.match(pendingSection(page), /从未在运行时验证/, 'and it is the overview content')
  assert.equal(
    (page.match(/^#{2,6}\s*本段内容\s*$/gm) || []).length,
    0,
    'the repeated chunk headings are gone',
  )
})

test('a chunk list does not displace an overview already on the page', () => {
  // The reverse direction: a later digest whose overview failed must not downgrade a
  // page that already has one. Losing 未完成 silently is the failure mode.
  const prior = render(OVERVIEW)
  const page = render(chunkList(20), prior)
  assert.ok(pendingSection(page), '未完成 survived')
  assert.match(pendingSection(page), /从未在运行时验证/)
})

test('between two overviews the longer one wins', () => {
  const shorter = '## 目标\n短。\n\n## 未完成\n1. 一件。\n'
  const longer = '## 目标\n长一些的目标说明。\n\n## 未完成\n1. 第一件。\n2. 第二件。\n'
  const page = render(longer, render(shorter))
  assert.match(pendingSection(page), /第二件/)
})

test('between two chunk lists the longer one wins, as before', () => {
  // Within one kind the old rule still holds: more chunks describe more of the project.
  const page = render(chunkList(6), render(chunkList(2)))
  assert.equal((page.match(/^#{2,6}\s*本段内容\s*$/gm) || []).length, 6)
})
