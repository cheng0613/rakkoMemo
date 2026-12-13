// Wiki accumulation across sessions.
//
// The page used to be overwritten on every handoff. It survived as a snapshot
// of the most recent handoff, so a project built across many sessions kept
// forgetting: a decision made three sessions ago vanished the moment another
// session touched the same directory. The page looked current and was narrower
// than one conversation.
//
// A second defect surfaced while fixing this: the decision extractor counted
// whitespace-separated tokens, so almost every Chinese decision was rejected as
// "too short". Both are covered here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeWiki, readWiki, renderProjectPage } from '../src/wiki.js'

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-wiki-merge-'))
  return { dir, config: { wiki: { dir } } }
}

const session = (over) => ({ harness: 'pi', id: 'ses_1', cwd: 'D:\\proj', title: 'work', ...over })
const turns = (text) => [{ role: 'assistant', at: 1, parts: [{ kind: 'assistant', text }] }]

function projectFile(config) {
  const dir = path.join(config.wiki.dir, 'projects')
  return path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.md')))
}

function section(markdown, title) {
  const start = markdown.indexOf(`## ${title}`)
  if (start === -1) return null
  const rest = markdown.slice(start + title.length + 3)
  const end = rest.search(/\n## /)
  return (end === -1 ? rest : rest.slice(0, end)).trim()
}

/* -------------------------------------------------------- accumulation */

test('decisions from an earlier session survive a later one', () => {
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 桌面壳使用 Electron 而不是 Tauri'), config })
  writeWiki({ session: session({ id: 'ses_2' }), turns: turns('## 决策\n- 持久化改用 Postgres 以便多机共享'), config })

  const page = fs.readFileSync(projectFile(config), 'utf8')
  const decisions = section(page, '已定决策')
  assert.match(decisions, /Electron/, 'the first session\'s decision must survive')
  assert.match(decisions, /Postgres/, 'the second session\'s decision must be added')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an updated statement replaces the older wording instead of duplicating', () => {
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 数据库用 SQLite'), config })
  writeWiki({ session: session({ id: 'ses_2' }), turns: turns('## 决策\n- 数据库用 SQLite'), config })
  const decisions = section(fs.readFileSync(projectFile(config), 'utf8'), '已定决策')
  const count = (decisions.match(/SQLite/g) || []).length
  assert.equal(count, 1, 'the same decision must not appear twice')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the number of merged sessions is recorded', () => {
  // Otherwise an accumulated page is indistinguishable from one session's work.
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 第一个决定的完整描述'), config })
  writeWiki({ session: session({ id: 'ses_2' }), turns: turns('## 决策\n- 第二个决定的完整描述'), config })
  const page = fs.readFileSync(projectFile(config), 'utf8')
  assert.match(page, /sessions_merged: 2/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a bigger session replaces the summary, and a smaller one does not', () => {
  // The rule changed, and the reason is worth recording. It used to be "the newest
  // summary wins", which is right when a handoff is a deliberate act on one session.
  // `digest` writes the same page dozens of times, so "newest" became "whichever was
  // in the batch": rakko-agent's page for 48 sessions was summarised as
  // "只回复两个字：你好" because that session ran last.
  //
  // Now the summary follows the LARGEST session - the one with the most to say about
  // the project - and a smaller one cannot overwrite it.
  const { dir, config } = tmpConfig()
  writeWiki({
    session: session({ id: 'ses_1', turnCount: 200 }),
    turns: turns('## 决策\n- 一个决定的完整描述'),
    summary: '大会话的状态',
    config,
  })
  writeWiki({
    session: session({ id: 'ses_2', turnCount: 2 }),
    turns: turns('## 决策\n- 另一个决定的描述'),
    summary: '小会话的状态',
    config,
  })
  let page = fs.readFileSync(projectFile(config), 'utf8')
  assert.match(page, /大会话的状态/)
  assert.ok(!/小会话的状态/.test(page), 'a smaller session must not speak for the project')

  // And a genuinely larger one does replace it.
  writeWiki({
    session: session({ id: 'ses_3', turnCount: 500 }),
    turns: turns('## 决策\n- 第三个决定的描述'),
    summary: '最大的会话',
    config,
  })
  page = fs.readFileSync(projectFile(config), 'utf8')
  assert.match(page, /最大的会话/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('pending work is not accumulated', () => {
  // A task finished in the newest session must not linger because an older page
  // listed it as outstanding.
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 未完成\n- 完成登录页'), config })
  writeWiki({ session: session({ id: 'ses_2' }), turns: turns('## 决策\n- 登录页已完成并验证'), config })
  const page = fs.readFileSync(projectFile(config), 'utf8')
  const pending = section(page, '未完成')
  assert.ok(pending === null || !pending.includes('完成登录页'), 'finished work must not persist as pending')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a first write has no merge header', () => {
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 一个决定的完整描述'), config })
  const page = fs.readFileSync(projectFile(config), 'utf8')
  assert.ok(!/sessions_merged/.test(page), 'the first write is not a merge')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a hand-edited page is merged, not discarded', () => {
  // The page is the record. Someone adding a line by hand must not have it
  // silently deleted by the next handoff.
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 一个决定的完整描述'), config })
  const file = projectFile(config)
  const edited = fs.readFileSync(file, 'utf8').replace('## 已定决策', '## 已定决策\n- 手工添加的决定，不能丢')
  fs.writeFileSync(file, edited, 'utf8')

  writeWiki({ session: session({ id: 'ses_2' }), turns: turns('## 决策\n- 第二个决定的完整描述'), config })
  const page = fs.readFileSync(file, 'utf8')
  assert.match(page, /手工添加的决定/, 'a hand-added decision must survive')
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------ Chinese decision text */

test('a Chinese decision is not rejected for being "too short"', () => {
  // The old gate counted whitespace tokens: "数据库使用 SQLite" is two, and every
  // short Chinese decision was dropped, emptying the section silently.
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 数据库使用 SQLite'), config })
  const decisions = section(fs.readFileSync(projectFile(config), 'utf8'), '已定决策')
  assert.ok(decisions, 'the section must exist')
  assert.match(decisions, /SQLite/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a short Chinese filler line is still rejected', () => {
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 好的'), config })
  const page = fs.readFileSync(projectFile(config), 'utf8')
  const decisions = section(page, '已定决策')
  assert.ok(decisions === null || !decisions.includes('好的'), 'filler must not become a decision')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an English fragment is still rejected', () => {
  // The Chinese fix must not loosen the rule that keeps "s first" out.
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## Decisions\n- s first'), config })
  const page = fs.readFileSync(projectFile(config), 'utf8')
  const decisions = section(page, '已定决策')
  assert.ok(decisions === null || !/s first/.test(decisions))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a plan heading counts as a decision heading', () => {
  // `## Plan:` is common in long sessions and was not recognised at all.
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## Plan\n- 桌面壳使用 Electron'), config })
  const decisions = section(fs.readFileSync(projectFile(config), 'utf8'), '已定决策')
  assert.match(decisions, /Electron/)
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ---------------------------------------------------------- rendering */

test('a page keeps the staleness warning even after merging', () => {
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 一个决定'), config })
  writeWiki({ session: session({ id: 'ses_2' }), turns: turns('## 决策\n- 另一个决定'), config })
  // The wording changed when a wrong answer was traced to it: the page now says which
  // questions it answers rather than that it is old. It must survive a merge too - a
  // second session appends to a page and could drop the warning.
  const page = fs.readFileSync(projectFile(config), 'utf8')
  assert.match(page, /不是代码现状/)
  assert.match(page, /以代码为准/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a missing working directory is still flagged when merging', () => {
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1', cwd: `C:\\gone-${Date.now()}` }), turns: turns('## 决策\n- 一个决定'), config })
  writeWiki({ session: session({ id: 'ses_2', cwd: `C:\\gone-${Date.now()}` }), turns: turns('## 决策\n- 另一个决定'), config })
  assert.match(fs.readFileSync(projectFile(config), 'utf8'), /工作目录已不存在/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('readWiki still lists the accumulated page once', () => {
  const { dir, config } = tmpConfig()
  writeWiki({ session: session({ id: 'ses_1' }), turns: turns('## 决策\n- 一个决定'), config })
  writeWiki({ session: session({ id: 'ses_2' }), turns: turns('## 决策\n- 另一个决定'), config })
  const wiki = readWiki(config)
  assert.equal(wiki.projects.length, 1, 'one page per project, not one per session')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('renderProjectPage without a previous page still works', () => {
  // The merge path must not be required.
  const page = renderProjectPage({ session: session({}), turns: turns('## 决策\n- 一个决定的完整描述'), summary: null })
  assert.match(page, /# /)
  assert.match(page, /已定决策/)
})
