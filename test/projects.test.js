// Grouping sessions by project, and the one field that makes a row readable.
//
// Two properties matter and both are about honesty rather than formatting:
//
//   - a group must not claim an empty project is worth opening, and must not claim a
//     project with work in it is empty
//   - a preview must not stand in for a description when it is only a fragment
//
// The second is why this file is longer than the code it tests. Reading a session's
// last few turns was tried as a general preview and measured: 17 usable lines out of
// 49, against 75 of 80 for the harness's own `list_preview` field. A fragment reads
// as a description and is not one, so a session without a stored preview keeps its
// title instead.

import assert from 'node:assert/strict'
import test from 'node:test'

import { groupByProject, projectName, isAddressPath } from '../src/projects.js'
import { compact, previewFromField, PREVIEW_SOURCES } from '../src/preview.js'

const session = (over = {}) => ({
  harness: 'cindy',
  id: 'x',
  cwd: '/work/alpha',
  turnCount: 10,
  updatedAt: 1_000_000,
  ...over,
})

/* ------------------------------------------------------------- projects */

test('a project is named by its last path segment', () => {
  // The full path is unreadable in a list; the last segment is what people call the
  // folder.
  assert.equal(projectName('/work/alpha'), 'alpha')
  assert.equal(projectName('C:\\Users\\me\\Desktop\\codespace\\rakkoMemo'), 'rakkoMemo')
  assert.equal(projectName('/work/alpha/'), 'alpha')
})

test('sessions with no project are a group, not rows that vanish', () => {
  // 43 of them exist on this machine. Dropping them would hide real sessions; the
  // group says what it is.
  assert.equal(projectName('unknown'), '未归属项目的会话')
  const groups = groupByProject([session({ cwd: null }), session({ cwd: '' })])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].key, 'unknown')
  assert.equal(groups[0].sessions, 2)
})

test('turn totals come from the sessions, so a big project is comparable', () => {
  // Session count alone puts 84 shells next to 40 sessions holding 188 turns. The
  // sum is what makes the two distinguishable at a glance.
  const groups = groupByProject([
    session({ cwd: '/a', turnCount: 100 }),
    session({ cwd: '/a', turnCount: 50 }),
    session({ cwd: '/b', turnCount: 3 }),
  ])
  const a = groups.find((g) => g.key === '/a')
  assert.equal(a.sessions, 2)
  assert.equal(a.turns, 150)
})

test('a project of shells is marked empty, and one with work is not', () => {
  // This is the distinction that stops the list from inviting a reader into a
  // project that holds nothing.
  const allEmpty = groupByProject([session({ cwd: '/a', turnCount: 0 }), session({ cwd: '/a', turnCount: 0 })])
  assert.equal(allEmpty[0].state, 'empty')
  assert.equal(allEmpty[0].empty, 2)

  const mixed = groupByProject([session({ cwd: '/a', turnCount: 0 }), session({ cwd: '/a', turnCount: 5 })])
  assert.equal(mixed[0].state, 'mixed')

  const active = groupByProject([session({ cwd: '/a', turnCount: 5 })])
  assert.equal(active[0].state, 'active')
})

test('a missing turnCount is read as zero, not as NaN', () => {
  // Sessions from a manifest without a count query had `turnCount: undefined`. A NaN
  // total would sort unpredictably and display as "NaN 轮".
  const groups = groupByProject([session({ cwd: '/a', turnCount: undefined })])
  assert.equal(groups[0].turns, 0)
  assert.equal(groups[0].empty, 1)
})

test('the newest session decides the project order', () => {
  // A project touched yesterday matters more than one with more sessions but nothing
  // since March.
  const groups = groupByProject([
    session({ cwd: '/old', turnCount: 900, updatedAt: 1000 }),
    session({ cwd: '/new', turnCount: 1, updatedAt: 9000 }),
  ])
  assert.equal(groups[0].key, '/new')
})

test('age is computed once, so two rows cannot disagree about today', () => {
  const now = 10 * 86_400_000
  const groups = groupByProject([session({ cwd: '/a', updatedAt: now - 3 * 86_400_000 })], { now })
  assert.equal(groups[0].ageDays, 3)
})

test('a session with no timestamp does not claim to be brand new', () => {
  // `lastAt: null` and `ageDays: null`, rather than 0, which would sort it to the top
  // as if it had just been touched.
  const groups = groupByProject([session({ cwd: '/a', updatedAt: undefined })])
  assert.equal(groups[0].lastAt, null)
  assert.equal(groups[0].ageDays, null)
})

test('grouping empty input is an empty list, not a crash', () => {
  assert.deepEqual(groupByProject([]), [])
  assert.deepEqual(groupByProject(null), [])
})

test('a dialogue UUID is an address, not a project', () => {
  // 47 of 97 "projects" on this machine were Cindy dialogue UUIDs, each holding one or
  // two sessions. Splitting one agent's conversations into 47 unmemorisable groups is
  // worse than the single group they belong to.
  assert.equal(isAddressPath('C:/Users/x/AppData/Roaming/Cindy/owners/1283/dialogues/2026-12-11/7865fa53-e6a5-4dad-8f05-152115267f3a'), true)
  assert.equal(isAddressPath('/work/sessions/1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d'), true)
  assert.equal(isAddressPath('c:/Users/x/CodeBuddy/20260918151404'), true)
  assert.equal(isAddressPath('/x/dialogues/2026-12-11'), true)
})

test('a real project under a dated parent is still a project', () => {
  // Only the last stretch is examined. Refusing a project because an ancestor
  // happens to be a date would drop real work.
  assert.equal(isAddressPath('/work/2026-01-01-run/rakkoMemo'), false)
  assert.equal(isAddressPath('C:\\Users\\me\\Desktop\\codespace\\rakkoMemo'), false)
  assert.equal(isAddressPath('/work/loop-forge'), false)
})

test('an address path joins the unassigned group rather than making a project', () => {
  const groups = groupByProject([
    session({ cwd: '/x/dialogues/2026-12-11/7865fa53-e6a5-4dad-8f05-152115267f3a' }),
    session({ cwd: null }),
  ])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].key, 'unknown')
  assert.equal(groups[0].sessions, 2)
})

/* -------------------------------------------------------------- preview */

test('a stored preview is used as it is, and its role is kept', () => {
  const preview = previewFromField('修好了，已部署。这次的原因是按钮被静默禁用', 'assistant')
  assert.equal(preview.source, PREVIEW_SOURCES.REPLY)
  assert.match(preview.text, /修好了/)
})

test('a user-role preview is labelled as the user speaking', () => {
  // The two read differently to a person: one is what they asked, the other is what
  // came of it.
  const preview = previewFromField('把侧边栏改成可折叠', 'user')
  assert.equal(preview.source, PREVIEW_SOURCES.USER)
})

test('an absent or blank stored preview is null, so the title is used', () => {
  // Null rather than an empty string: the caller has to be able to tell "no preview"
  // from "a preview that happens to be blank", because only the first falls back.
  for (const value of [null, undefined, '', '   ', '\n\n']) {
    assert.equal(previewFromField(value), null)
  }
})

test('a preview is one line and bounded', () => {
  // A reply that opens with a list would otherwise render as its first item and hide
  // the rest, which says less than a truncated sentence.
  const preview = previewFromField('- one\n- two\n- three', 'assistant')
  assert.equal(preview.text.includes('\n'), false, 'newlines are flattened')
  // List markers are stripped along with the rest of the markup: in one line they
  // read as stray dashes, and the reader wants the words.
  assert.equal(preview.text, 'one two three')
  assert.equal(previewFromField('x'.repeat(300), 'assistant').text.length, 81, '80 characters plus the ellipsis')
})

test('markdown and links are stripped, because a row is one line of words', () => {
  // Measured: 2 of 47 stored previews were nothing but markup, and a long file URL
  // filled the row while saying less than the words around it.
  assert.equal(compact('**已定**：抽契约'), '已定：抽契约')
  assert.equal(compact('## 先分清三种'), '先分清三种')
  assert.equal(compact('[查看稿件](<C:/Users/x/very/long/path.html>)'), '')
  assert.equal(compact('已完成。 [稿件](<C:/x/y.html>)'), '已完成。')
  assert.equal(compact('| a | b |'), 'a b')
})

test('the ellipsis appears only when something was cut', () => {
  assert.equal(compact('short', 20), 'short')
  assert.equal(compact('x'.repeat(30), 20), `${'x'.repeat(20)}…`)
})
