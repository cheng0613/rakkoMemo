// Every rule in src/title.js exists because of a shape seen in real data, and the
// point of these tests is to pin those shapes down: a rule that quietly stops
// matching is a list that quietly goes back to being unreadable.
//
// The fixtures are copied from real titles on this machine, including their
// truncation marks and the noise that follows the user's words.

import assert from 'node:assert/strict'
import test from 'node:test'

import { cleanTitle, displayTitle, fallbackTitle, TITLE_SOURCES } from '../src/title.js'

test('a title the user wrote is returned unchanged', () => {
  const r = cleanTitle('1992年8月8日出生是庚金嘛')
  assert.equal(r.title, '1992年8月8日出生是庚金嘛')
  assert.equal(r.source, TITLE_SOURCES.OWN)
})

test('an empty or whitespace title is empty, not a fallback', () => {
  for (const raw of ['', '   ', '\n\t ', null, undefined]) {
    const r = cleanTitle(raw)
    assert.equal(r.title, null)
    assert.equal(r.source, TITLE_SOURCES.EMPTY)
  }
})

test('a machine preamble is reported as machine, not stripped into a fake title', () => {
  // Stripping the tag here would leave "The user explicitly allowed additional
  // writable directories", which reads like a subject and is not one.
  const cases = [
    '<cindy-extra-writable-directories> The user explicitly allowed additional writab… (+2243 chars)',
    '<prior_task_context mode="full" from="Claude Code" to="Pi"> This conversation wa… (+4978 chars)',
    '<skill> something',
    '[UI language] System note appended each turn. This is not a user message. Do not… (+636 chars)',
    '[客户端说明] 系统追加的环境说明，不是用户消息，不要回应或复述。本轮用户在另一台电脑「chiaki的PC」… (+202600 chars)',
    '[Session fork · internal context] This conversation was forked by the user from … (+112422 chars)',
    '[Session handoff · internal context] This conversation was previously driven by …',
    '[Task delivery] Host bookkeeping, not a user message: before your final answer i…',
    '[系统] Orca Worker 已就绪，当前没有待执行任务。',
    '[/learn] Distill a reusable skill from the request below and save it as files.',
    'You are participating as yourself in a Cindy group chat. Reply to the current re…',
  ]
  for (const raw of cases) {
    const r = cleanTitle(raw)
    assert.equal(r.title, null, `should be machine: ${raw.slice(0, 40)}`)
    assert.equal(r.source, TITLE_SOURCES.MACHINE)
  }
})

test('a marker in front of real words keeps the words', () => {
  const cases = [
    ['[image] 训练内容阶段配置需要重构，新需求如下：阶段配', '训练内容阶段配置需要重构，新需求如下：阶段配', TITLE_SOURCES.MARKER],
    ['[Schedule] Osica · 整理记忆', 'Osica · 整理记忆', TITLE_SOURCES.MARKER],
    ['[Learn] frontend-design', 'frontend-design', TITLE_SOURCES.MARKER],
    ['[消息来源] 本条由任务「你可以链接我本地的codebuddy CLI嘛？」(session_id: 8a14…', '本条由任务「你可以链接我本地的codebuddy CLI嘛？」(session_id: 8a14…', TITLE_SOURCES.MARKER],
  ]
  for (const [raw, expected, source] of cases) {
    const r = cleanTitle(raw)
    assert.equal(r.title, expected)
    assert.equal(r.source, source)
  }
})

test('a plugin command keeps the request after it', () => {
  const r = cleanTitle('$opendesign /unslop 角色页面ui重构，label改为伙伴，不')
  assert.equal(r.title, '/unslop 角色页面ui重构，label改为伙伴，不')
  assert.equal(r.source, TITLE_SOURCES.COMMAND)
})

test('a command with nothing after it has no title', () => {
  const r = cleanTitle('$opendesign')
  assert.equal(r.title, null)
  assert.equal(r.source, TITLE_SOURCES.MACHINE)
})

test('a command followed by a plugin instruction block keeps only the request', () => {
  const r = cleanTitle('$opendesign /unslop 项目工作台的页面UI重构 [插件指令] 用户以 $opendesign 显式点名插件「OpenDesign」…')
  assert.equal(r.title, '/unslop 项目工作台的页面UI重构')
  assert.equal(r.source, TITLE_SOURCES.COMMAND)
})

test('text the host appended after the user’s words is removed', () => {
  const cases = [
    ['将上述内容中参与过得项目按照项目-负责的核心模块整理出来； <cindy-host-image-references> The JSON lines below… (+518 chars)', '将上述内容中参与过得项目按照项目-负责的核心模块整理出来；'],
    ['如图，当前项目应用中的UI配色要重做 <cindy-host-image-references> The JSON l… (+528 chars)', '如图，当前项目应用中的UI配色要重做'],
    ['做产品sop的审查，逐句校验 --- (Bridge note: your worker_id for tool calls … (+29 chars)', '做产品sop的审查，逐句校验'],
  ]
  for (const [raw, expected] of cases) {
    assert.equal(cleanTitle(raw).title, expected)
  }
})

test('the truncation mark is dropped, since it describes the raw string', () => {
  const r = cleanTitle('我需要基于C:\\Users\\chiaki\\Desktop\\cindy\\LoopForge 这个项目进行二次开发，手先帮我分析一下这个项目，是不是分为local和… (+12 chars)')
  assert.equal(r.title, '我需要基于C:\\Users\\chiaki\\Desktop\\cindy\\LoopForge 这个项目进行二次开发，手先帮我分析一下这个项目，是不是分为local和')
  assert.ok(!r.title.includes('chars)'))
})

test('whitespace is collapsed, not preserved', () => {
  const r = cleanTitle('Runway     Incursions的配置\n\n分为配置和取消')
  assert.equal(r.title, 'Runway Incursions的配置 分为配置和取消')
})

test('cleaning is idempotent', () => {
  // A cleaned title fed back through the cleaner must not change again; otherwise
  // a re-scan would keep rewriting a title the user has already seen.
  const once = cleanTitle('[image] 训练内容阶段配置需要重构')
  const twice = cleanTitle(once.title)
  assert.equal(twice.title, once.title)
})

test('a cleaned title is never re-marked as a different source', () => {
  const once = cleanTitle('$opendesign /unslop 角色页面ui重构')
  assert.equal(cleanTitle(once.title).source, TITLE_SOURCES.OWN)
})

test('a machine fragment that is only punctuation has no title', () => {
  for (const raw of ['---', '—', '- - -', ' ']) {
    assert.equal(cleanTitle(raw).title, null)
  }
})

test('a fallback names the project directory', () => {
  assert.equal(fallbackTitle({ cwd: 'C:\\Users\\chiaki\\Desktop\\codespace\\rakkoMemo' }), 'rakkoMemo')
  assert.equal(fallbackTitle({ cwd: '/home/x/projects/loop-forge/' }), 'loop-forge')
})

test('a fallback never returns a storage address as a name', () => {
  // 116 real sessions on this machine point at Cindy's dialogue storage, where
  // the last segment is the conversation id. A UUID is not a name, and showing
  // one is worse than showing nothing because it looks chosen.
  const cases = [
    'C:/Users/chiaki/AppData/Roaming/Cindy/owners/1283f97b66383d541d33/dialogues/2026-12-11/7865fa53-e6a5-4dad-8f05-152115267f3a',
    'C:\\Users\\chiaki\\AppData\\Roaming\\Cindy\\owners\\1283f97b66383d541d33\\dialogues\\2026-12-08\\439ea61c-0bdc-470b-a3b7-c373cdcee156',
  ]
  for (const cwd of cases) {
    const got = fallbackTitle({ cwd, harness: 'cindy' })
    assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}/i.test(got), `should not be a UUID: ${got}`)
    assert.equal(got, 'cindy 会话')
  }
})

test('a fallback walks past a container directory to reach a real name', () => {
  assert.equal(
    fallbackTitle({ cwd: '/work/projects/loop-forge/sessions/1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d' }),
    'loop-forge',
  )
})

test('a numeric directory name is not a name', () => {
  assert.equal(fallbackTitle({ cwd: 'c:/Users/chiaki/CodeBuddy/20260918151404', harness: 'codebuddy' }), 'CodeBuddy')
})

test('a project name with a UUID glued on keeps the name', () => {
  // Cindy names a directory `<project>-<uuid>`. Dropping the whole segment would
  // throw away the only human word in the path.
  assert.equal(
    fallbackTitle({
      cwd: 'C:\\Users\\chiaki\\AppData\\Roaming\\Cindy\\owners\\1283f97b66383d541d33\\dialogues\\新项目实施方案决策群-870f92d0-3d79-4965-ad58-9b4865d7f291',
    }),
    '新项目实施方案决策群',
  )
})

test('a fallback without a directory names the harness', () => {
  assert.equal(fallbackTitle({ harness: 'claude' }), 'claude 会话')
  assert.equal(fallbackTitle({}), '未命名会话')
  // A path made only of storage segments has nothing usable left.
  assert.equal(fallbackTitle({ cwd: '/dialogues/2026-12-11/abcdef12-3456-7890-abcd-ef1234567890' }), '未命名会话')
})

test('displayTitle keeps the raw title and flags a fallback', () => {
  const own = displayTitle({ title: '看看这个项目', cwd: '/p/one' })
  assert.equal(own.title, '看看这个项目')
  assert.equal(own.raw, '看看这个项目')
  assert.equal(own.isFallback, false)

  const machine = displayTitle({
    title: '[UI language] System note appended each turn.',
    cwd: 'C:\\proj\\rakkoMemo',
    harness: 'pi',
  })
  assert.equal(machine.title, 'rakkoMemo')
  assert.equal(machine.raw, '[UI language] System note appended each turn.')
  assert.equal(machine.source, TITLE_SOURCES.MACHINE)
  assert.equal(machine.isFallback, true)
})

test('displayTitle never returns an empty string', () => {
  for (const session of [{}, { title: '' }, { title: null }, { title: '   ' }, null, undefined]) {
    const r = displayTitle(session)
    assert.ok(typeof r.title === 'string' && r.title.length > 0)
  }
})
