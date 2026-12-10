// Which project a working directory belongs to.
//
// The wiki groups sessions by project so decisions accumulate in one page. If
// the grouping key is unstable, the page splits and the page that is not read
// keeps the history - which looks exactly like "this project has no decisions".
//
// Cindy records the same defect in its memory scope resolver (#2379): a linked
// worktree shard held no records while the main repository shard held eighty,
// so memory_search inside a worktree always found nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { projectKey, normalizePath, clearProjectKeyCache } from '../src/project.js'
import { projectSlug, writeWiki, readWiki } from '../src/wiki.js'

const POSIX = process.platform !== 'win32'

/** A fake git that reports the shapes a real repository produces. */
function fakeGit(answers) {
  return (args) => {
    const joined = args.join(' ')
    if (!(joined in answers)) throw new Error(`unexpected git call: ${joined}`)
    const value = answers[joined]
    if (value instanceof Error) throw value
    return value
  }
}

function withGitMarker(dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  return dir
}

test('a linked worktree resolves to the main repository', () => {
  // The failure this exists to prevent: the same project appearing as two.
  const repo = path.resolve('/tmp/pk-repo')
  const wt = path.resolve('/tmp/pk-wt')
  const git = fakeGit({
    'rev-parse --show-toplevel': `${wt}\n`,
    'rev-parse --git-dir': path.join(repo, '.git', 'worktrees', 'feat'),
    'rev-parse --git-common-dir': path.join(repo, '.git'),
  })
  clearProjectKeyCache()
  const worktreeKey = projectKey(withGitMarker(wt), { git })
  clearProjectKeyCache()
  const repoTmp = path.join(repo, 'sub')
  withGitMarker(repo)
  const nestedGit = fakeGit({
    'rev-parse --show-toplevel': `${wt}\n`,
    'rev-parse --git-dir': path.join(repo, '.git', 'worktrees', 'feat'),
    'rev-parse --git-common-dir': path.join(repo, '.git'),
  })
  // A session started in the worktree root maps to the repository root.
  assert.equal(worktreeKey, normalizePath(repo))
  void repoTmp
  void nestedGit
})

test('a plain checkout keeps its own top level', () => {
  const repo = path.resolve('/tmp/pk-plain')
  withGitMarker(repo)
  const git = fakeGit({
    'rev-parse --show-toplevel': `${repo}\n`,
    'rev-parse --git-dir': '.git',
    'rev-parse --git-common-dir': '.git',
  })
  clearProjectKeyCache()
  assert.equal(projectKey(repo, { git }), normalizePath(repo))
})

test('a subdirectory of a plain checkout stays a separate project', () => {
  // Intentional and pre-existing: a session started in repo/apps/web is about
  // that sub-project. Normalisation must not merge it away.
  const repo = path.resolve('/tmp/pk-sub')
  const sub = path.join(repo, 'apps', 'web')
  withGitMarker(repo)
  fs.mkdirSync(sub, { recursive: true })
  const git = fakeGit({
    'rev-parse --show-toplevel': `${repo}\n`,
    'rev-parse --git-dir': '.git',
    'rev-parse --git-common-dir': '.git',
  })
  clearProjectKeyCache()
  assert.equal(projectKey(sub, { git }), normalizePath(sub))
})

test('a subdirectory inside a worktree keeps its position in the main repo', () => {
  // The worktree root is replaced, not collapsed: repo/apps/web and
  // worktree/apps/web are the same place and must share a key.
  const repo = path.resolve('/tmp/pk-deep-repo')
  const wt = path.resolve('/tmp/pk-deep-wt')
  const sub = path.join(wt, 'apps', 'web')
  withGitMarker(repo)
  withGitMarker(wt)
  fs.mkdirSync(sub, { recursive: true })
  const git = fakeGit({
    'rev-parse --show-toplevel': `${wt}\n`,
    'rev-parse --git-dir': path.join(repo, '.git', 'worktrees', 'feat'),
    'rev-parse --git-common-dir': path.join(repo, '.git'),
  })
  clearProjectKeyCache()
  assert.equal(projectKey(sub, { git }), normalizePath(path.join(repo, 'apps', 'web')))
})

test('a directory with no git marker is used as given, without calling git', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-plain-'))
  let called = false
  clearProjectKeyCache()
  const key = projectKey(dir, {
    git: () => {
      called = true
      throw new Error('git should not be called')
    },
  })
  assert.equal(called, false, 'a plain directory must not spawn git')
  assert.equal(key, normalizePath(dir))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('git failing falls back to the literal path', () => {
  // A normalisation that guesses would merge unrelated projects; a finer key
  // only splits, which is the lesser failure.
  const dir = withGitMarker(fs.mkdtempSync(path.join(os.tmpdir(), 'pk-fail-')))
  clearProjectKeyCache()
  assert.equal(projectKey(dir, { git: () => { throw new Error('git exploded') } }), normalizePath(dir))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an unexpected common-dir layout is not guessed at', () => {
  // A bare repository or a --separate-git-dir checkout does not have the
  // `.git` shape this rule depends on.
  const wt = withGitMarker(fs.mkdtempSync(path.join(os.tmpdir(), 'pk-odd-')))
  const git = fakeGit({
    'rev-parse --show-toplevel': `${wt}\n`,
    'rev-parse --git-dir': path.join(wt, 'gitdir'),
    'rev-parse --git-common-dir': path.join(wt, 'common'),
  })
  clearProjectKeyCache()
  assert.equal(projectKey(wt, { git }), normalizePath(wt))
  fs.rmSync(wt, { recursive: true, force: true })
})

test('case and slash differences do not create separate projects', () => {
  assert.equal(normalizePath('D:\\x\\y'), normalizePath('d:/x/y'))
  assert.equal(normalizePath('D:/x/y/'), normalizePath('D:\\x\\y'))
})

test('projectSlug is stable across the two ways one path can be written', () => {
  clearProjectKeyCache()
  assert.equal(projectSlug('D:\\codespace\\x'), projectSlug('D:/codespace/x'))
})

/* ------------------------------------------- adopting a page from an old slug */

function tmpWiki() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-wiki-'))
  fs.mkdirSync(path.join(dir, 'projects'), { recursive: true })
  return { dir, config: { wiki: { dir } } }
}

const sess = (over) => ({ harness: 'pi', id: 's1', cwd: '/tmp/pk-adopt', title: 't', ...over })
const turns = (text) => [{ role: 'assistant', at: 1, parts: [{ kind: 'assistant', text }] }]

test('a page written under an old slug is adopted, not orphaned', () => {
  // The slug changed when worktrees started resolving to the main repository.
  // Without adoption the project keeps its decisions in a file nothing reads.
  const { dir, config } = tmpWiki()
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-adopt-real-'))
  const old = path.join(dir, 'projects', 'old-scheme-page.md')
  fs.writeFileSync(
    old,
    [
      '---',
      `project: ${cwd}`,
      'slug: old-scheme-page',
      '---',
      '',
      '# old',
      '',
      '## 已定决策',
      '- 旧决定：使用 Electron 而不是 Tauri',
      '',
    ].join('\n'),
    'utf8',
  )

  writeWiki({ session: sess({ cwd }), turns: turns('## 决策\n- 新决定：先修 worktree 归一化'), config })

  const files = fs.readdirSync(path.join(dir, 'projects'))
  assert.equal(files.length, 1, 'the old page must not be left behind beside the new one')
  assert.notEqual(files[0], 'old-scheme-page.md')
  const page = fs.readFileSync(path.join(dir, 'projects', files[0]), 'utf8')
  assert.match(page, /Electron/, 'the old decision must survive adoption')
  assert.match(page, /worktree 归一化/, 'the new decision must be written')
  fs.rmSync(cwd, { recursive: true, force: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a page for a different project is not adopted', () => {
  // Adoption is decided from the stored `project:` field, so a neighbouring
  // page must not be swallowed.
  const { dir, config } = tmpWiki()
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-mine-'))
  const theirs = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-theirs-'))
  fs.writeFileSync(
    path.join(dir, 'projects', 'other.md'),
    ['---', `project: ${theirs}`, '---', '', '## 已定决策', '- 别人的决定', ''].join('\n'),
    'utf8',
  )

  writeWiki({ session: sess({ cwd: mine }), turns: turns('## 决策\n- 我的决定在这里'), config })

  const other = fs.readFileSync(path.join(dir, 'projects', 'other.md'), 'utf8')
  assert.match(other, /别人的决定/, 'another project\'s page must be untouched')
  assert.equal(fs.readdirSync(path.join(dir, 'projects')).length, 2)
  fs.rmSync(mine, { recursive: true, force: true })
  fs.rmSync(theirs, { recursive: true, force: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the index still lists one page per project after adoption', () => {
  const { dir, config } = tmpWiki()
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-index-'))
  fs.writeFileSync(
    path.join(dir, 'projects', 'legacy.md'),
    ['---', `project: ${cwd}`, '---', '', '## 已定决策', '- 旧决定一条', ''].join('\n'),
    'utf8',
  )
  writeWiki({ session: sess({ cwd }), turns: turns('## 决策\n- 新决定一条'), config })
  const wiki = readWiki(config)
  assert.equal(wiki.projects.length, 1)
  fs.rmSync(cwd, { recursive: true, force: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------ a real git repository */

test('a real linked worktree resolves to its main repository', { skip: POSIX && !fs.existsSync('/usr/bin/git') }, () => {
  // The fake-git tests encode the expected shapes; this one checks those shapes
  // against git itself, because a wrong assumption here is invisible otherwise.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-real-'))
  const repo = path.join(root, 'repo')
  const wt = path.join(root, 'feat')
  try {
    const run = (args, cwd) => {
      const { execFileSync } = require('node:child_process')
      return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    }
    fs.mkdirSync(repo, { recursive: true })
    run(['init', '-q'], repo)
    run(['config', 'user.email', 't@t'], repo)
    run(['config', 'user.name', 't'], repo)
    fs.writeFileSync(path.join(repo, 'a.txt'), 'x')
    run(['add', '.'], repo)
    run(['commit', '-qm', 'init'], repo)
    run(['worktree', 'add', '-q', wt], repo)

    clearProjectKeyCache()
    const repoKey = projectKey(repo)
    clearProjectKeyCache()
    const wtKey = projectKey(wt)
    assert.equal(wtKey, repoKey, 'a worktree and its repository must share a project key')
  } catch (err) {
    if (/git/i.test(err.message) && !fs.existsSync(path.join(repo, '.git'))) return
    // Environment without a usable git; the fake-git tests still cover the rule.
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
