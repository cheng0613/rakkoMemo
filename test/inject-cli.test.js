// Tier B (headless CLI) injection tests.
//
// Each rule here exists because a real injection failed without it. Argument
// construction and auth detection are pure functions and are tested directly.
//
// The spawn path itself (stdin plumbing, the cwd fallback, exit-code handling) is
// deliberately not faked here: a fake CLI cannot be made spawnable with
// `shell: false` on Windows without controlling argv, which is exactly what the
// code under test owns. That path was verified against the real `claude` and
// `codex` binaries instead.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { inject, targetCapabilities, cliArgs, detectAuthFailure, B_TIER_TRAILER } from '../src/inject.js'

const baseConfig = {
  packet: { dir: '.relay/handoffs' },
  inject: {
    opencode: { enabled: false },
    claude: { enabled: false, bin: 'nope' },
    codex: { enabled: false, bin: 'nope' },
    file: { enabled: true, clipboard: false },
  },
}

test('a tier B target is reported as automatic', () => {
  const config = {
    ...baseConfig,
    inject: { ...baseConfig.inject, claude: { enabled: true, bin: 'x' }, codex: { enabled: true, bin: 'x' } },
  }
  const caps = targetCapabilities(config)
  assert.equal(caps.claude.auto, true)
  assert.equal(caps.claude.tier, 'B:cli')
  assert.equal(caps.codex.auto, true)
})

/* ------------------------------------------------------- argument building */

test('codex gets the flags it needs to run non-interactively', () => {
  const args = cliArgs('codex', null)
  assert.equal(args[0], 'exec')
  // Without this codex refuses to run outside a git repository.
  assert.ok(args.includes('--skip-git-repo-check'))
  // Without this it blocks on an approval prompt that nobody can answer.
  assert.ok(args.includes('approval_policy="never"'))
})

test('codex is pointed at a gateway without putting the key in argv', () => {
  // A key on the command line is visible to every process on the machine.
  const args = cliArgs('codex', { baseUrl: 'http://127.0.0.1:20128/v1', apiKey: 'sk-secret', model: 'm' })
  assert.ok(args.some((a) => a.includes('model_providers.sessionbus.base_url')))
  assert.ok(args.some((a) => a.includes('model="m"')))
  assert.ok(!args.some((a) => a.includes('sk-secret')), 'the key must never appear in argv')
})

test('the prompt is never placed in argv', () => {
  // A packet starts with `---` front matter, which codex's parser reads as a
  // flag and rejects with "unexpected argument". It also keeps a large packet
  // off the command line, which has a length limit on Windows.
  const args = cliArgs('codex', { baseUrl: 'http://x/v1', apiKey: 'k', model: 'm' })
  assert.ok(!args.some((a) => a.startsWith('---')))
  assert.ok(!args.some((a) => a.includes('# 交接')))
})

test('claude takes a bare -p and reads the prompt from stdin', () => {
  assert.deepEqual(cliArgs('claude', null), ['-p'])
})

/* ------------------------------------------------------------- the trailer */

test('the trailer marks the packet as context, not a task', () => {
  // Tier A injects with noReply, so the agent stays quiet. A headless CLI always
  // runs a turn, and without this note it starts working before the user speaks.
  assert.match(B_TIER_TRAILER, /不是任务指令/)
  assert.match(B_TIER_TRAILER, /不要开始动手/)
  assert.match(B_TIER_TRAILER, /等待用户指示/)
})

/* -------------------------------------------------------- auth detection */

test('a not-logged-in CLI is detected even though it exits 0', () => {
  assert.match(detectAuthFailure('Not logged in · Please run /login'), /not logged in/)
})

test('an API rejection is detected', () => {
  assert.match(
    detectAuthFailure('ERROR: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header'),
    /401/,
  )
})

test('security words inside a packet are not mistaken for an auth failure', () => {
  // A handoff packet carries the source session's text, which routinely mentions
  // things like "UnauthorizedAccess" or a 401 in a stack trace. Treating that as
  // a failed injection silently downgrades every such handoff to manual.
  const output = [
    '已接手。',
    '遇到 PSSecurityException / UnauthorizedAccess，npm.ps1 被执行策略拦截。',
    '那个接口返回 401，需要重试。',
    'HTTP 401 Unauthorized 是常见的鉴权错误。',
  ].join('\n')
  assert.equal(detectAuthFailure(output), null)
})

test('clean output is not an auth failure', () => {
  assert.equal(detectAuthFailure('已接手，等待指示。'), null)
  assert.equal(detectAuthFailure(''), null)
})

/* ----------------------------------------------------------- end to end */

test('a missing binary is reported, not thrown', async () => {
  const config = {
    ...baseConfig,
    inject: { ...baseConfig.inject, claude: { enabled: true, bin: '/nonexistent/claude' } },
  }
  const result = await inject({
    target: 'claude',
    session: { cwd: os.tmpdir(), harness: 'x', id: 'x', title: 'x' },
    markdown: '# p',
    config,
  })
  assert.equal(result.tier, 'C:file')
  assert.match(result.attempted[0].error, /binary not found/)
})
