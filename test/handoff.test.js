// Tests for the handoff path: packet building, config merge, injector tiers.
// These run without touching any harness: no network, no real injection.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPacket, packetDir, pickInformativeTurns } from '../src/packet.js'
import { loadConfig, summarizerReady, DEFAULT_CONFIG } from '../src/config.js'
import { inject, targetCapabilities } from '../src/inject.js'
import { makePart } from '../src/schema.js'

const TURNS = [
  { role: 'user', at: 1, parts: [makePart('user', { text: '把登录改成 OAuth' })] },
  {
    role: 'assistant',
    at: 2,
    parts: [
      makePart('assistant', { text: '先看现有实现' }),
      makePart('tool_call', { tool: 'read', input: { path: 'auth.ts' } }),
      makePart('tool_result', { tool: 'read', text: 'export function login() {}' }),
    ],
  },
  {
    role: 'assistant',
    at: 3,
    parts: [makePart('tool_result', { tool: 'bash', text: 'boom', error: true })],
  },
]

function tempConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionbus-test-'))
  return { dir, config: { ...structuredClone(DEFAULT_CONFIG), relay: { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-data-')) }, ...overrides } }
}

test('packet contains front matter, goal and recent turns', async () => {
  const { dir, config } = tempConfig()
  const result = await buildPacket({
    session: { id: 's1', harness: 'cindy', title: 'T', cwd: dir },
    turns: TURNS,
    config,
    summarizer: null,
    target: 'opencode',
  })
  assert.match(result.markdown, /^---\nsource: cindy/)
  assert.match(result.markdown, /target: opencode/)
  assert.match(result.markdown, /## 目标\n把登录改成 OAuth/)
  assert.match(result.markdown, /## 关键 3 轮原文/)
  assert.equal(result.fallback, true)
  assert.equal(result.file, undefined)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('goal comes from the whole transcript, not just the recent tail', async () => {
  const { dir, config } = tempConfig()
  const many = [
    { role: 'user', at: 1, parts: [makePart('user', { text: '最初的真实目标' })] },
    ...Array.from({ length: 30 }, (_, i) => ({
      role: 'assistant',
      at: 2 + i,
      parts: [makePart('assistant', { text: `step ${i}` })],
    })),
  ]
  const result = await buildPacket({
    session: { id: 's2', harness: 'claude', cwd: dir },
    turns: many,
    config,
    summarizer: null,
  })
  assert.match(result.markdown, /最初的真实目标/)
  assert.doesNotMatch(result.markdown, /未确认/)
})

test('a missing working directory is reported, not silently omitted', async () => {
  const { dir, config } = tempConfig()
  const result = await buildPacket({
    session: { id: 's10', harness: 'cindy', cwd: path.join(os.tmpdir(), 'sessionbus-gone-xyz') },
    turns: TURNS,
    config,
    summarizer: null,
  })
  assert.match(result.markdown, /工作目录已不存在/)
  assert.match(result.markdown, /sessionbus-gone-xyz/)
  // No git section may be invented for a directory that is not there.
  assert.doesNotMatch(result.markdown, /## 代码状态/)
  assert.equal(result.file, undefined)
})

test('an existing working directory produces no missing-directory warning', async () => {
  const { dir, config } = tempConfig()
  const result = await buildPacket({
    session: { id: 's11', harness: 'cindy', cwd: dir },
    turns: TURNS,
    config,
    summarizer: null,
  })
  assert.doesNotMatch(result.markdown, /工作目录已不存在/)
})

test('informative turns beat a tail of pure tool output', () => {
  // The failure this guards against: the last N turns are install logs, while
  // the exchange that explains the work happened earlier.
  const turns = [
    { role: 'user', at: 1, parts: [makePart('user', { text: '把登录改成 OAuth' })] },
    { role: 'assistant', at: 2, parts: [makePart('assistant', { text: '改用 SDK 54 模板重新生成' })] },
    ...Array.from({ length: 20 }, (_, i) => ({
      role: 'assistant',
      at: 3 + i,
      parts: [
        makePart('tool_call', { tool: 'bash', input: { command: 'npm install' } }),
        makePart('tool_result', { tool: 'bash', text: 'x'.repeat(4000) }),
      ],
    })),
  ]

  const picked = pickInformativeTurns(turns, 3)
  const texts = picked.map((t) => t.parts.map((p) => p.text || '').join(''))
  assert.ok(texts.some((t) => t.includes('OAuth')), 'the goal turn must survive')
  assert.ok(texts.some((t) => t.includes('SDK 54')), 'the decision turn must survive')
  assert.equal(picked.length, 3)
  // Chronological order, so the quoted excerpt still reads as a conversation.
  assert.deepEqual(picked.map((t) => t.at), [...picked.map((t) => t.at)].sort((a, b) => a - b))
})

test('short transcripts are passed through unchanged', () => {
  const turns = [
    { role: 'user', at: 1, parts: [makePart('user', { text: 'a' })] },
    { role: 'assistant', at: 2, parts: [makePart('assistant', { text: 'b' })] },
  ]
  assert.equal(pickInformativeTurns(turns, 6).length, 2)
})

test('packet records the tool inventory and failures', async () => {
  const { dir, config } = tempConfig()
  const result = await buildPacket({
    session: { id: 's3', harness: 'cindy', cwd: dir },
    turns: TURNS,
    config,
    summarizer: null,
  })
  assert.match(result.markdown, /read×1/)
  assert.match(result.markdown, /最近的失败调用/)
})

test('packet uses the LLM summary when one is available', async () => {
  const { dir, config } = tempConfig()
  const summarizer = { summarize: async () => ({ ok: true, text: '## 目标\nLLM 写的目标' }) }
  const result = await buildPacket({
    session: { id: 's4', harness: 'cindy', cwd: dir },
    turns: TURNS,
    config,
    summarizer,
  })
  assert.equal(result.fallback, false)
  assert.match(result.markdown, /LLM 写的目标/)
  assert.doesNotMatch(result.markdown, /未生成 LLM 摘要/)
})

test('packet falls back deterministically when the summarizer fails', async () => {
  const { dir, config } = tempConfig()
  const summarizer = { summarize: async () => ({ ok: false, error: 'HTTP 401 invalid key' }) }
  const result = await buildPacket({
    session: { id: 's5', harness: 'cindy', cwd: dir },
    turns: TURNS,
    config,
    summarizer,
  })
  assert.equal(result.fallback, true)
  assert.match(result.markdown, /未生成 LLM 摘要/)
  assert.match(result.markdown, /把登录改成 OAuth/)
  assert.deepEqual(result.errors, ['HTTP 401 invalid key'])
})

test('a long transcript is truncated head-and-tail', async () => {
  const { dir, config } = tempConfig()
  config.summarizer.maxTranscriptChars = 500
  const long = Array.from({ length: 200 }, (_, i) => ({
    role: 'assistant',
    at: i,
    parts: [makePart('assistant', { text: `x${i} `.repeat(20) })],
  }))
  const result = await buildPacket({
    session: { id: 's6', harness: 'cindy', cwd: dir },
    turns: long,
    config,
    summarizer: { summarize: async () => ({ ok: false, error: 'skip' }) },
  })
  assert.equal(result.fallback, true)
  // The fallback path must not blow up on a large transcript.
  assert.ok(result.markdown.length > 0)
})

test('loadConfig returns defaults when no file exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionbus-cfg-'))
  const { config, loaded } = loadConfig(dir)
  assert.equal(loaded, false)
  assert.equal(config.inject.file.enabled, true)
  assert.deepEqual(config.summarizer.providers, [])
})

test('loadConfig merges a user file over the defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionbus-cfg-'))
  fs.writeFileSync(
    path.join(dir, 'relay.config.json'),
    JSON.stringify({ packet: { recentTurns: 2 }, inject: { opencode: { enabled: true } } }),
  )
  const { config, loaded } = loadConfig(dir)
  assert.equal(loaded, true)
  assert.equal(config.packet.recentTurns, 2)
  assert.equal(config.packet.dir, DEFAULT_CONFIG.packet.dir)
  assert.equal(config.inject.opencode.enabled, true)
  assert.equal(config.inject.opencode.port, DEFAULT_CONFIG.inject.opencode.port)
  assert.equal(config.inject.file.enabled, true)
})

test('summarizerReady rejects placeholder keys', () => {
  const withPlaceholder = {
    summarizer: { providers: [{ baseUrl: 'http://x', model: 'm', apiKey: 'PASTE_YOUR_KEY_HERE' }] },
  }
  const withReal = {
    summarizer: { providers: [{ baseUrl: 'http://x', model: 'm', apiKey: 'sk-abc' }] },
  }
  assert.equal(summarizerReady(withPlaceholder), false)
  assert.equal(summarizerReady(withReal), true)
  assert.equal(summarizerReady({ summarizer: { providers: [] } }), false)
})

test('targetCapabilities tells automatic targets from manual ones', () => {
  const base = { inject: { file: { enabled: true }, opencode: { enabled: true } } }
  const caps = targetCapabilities(base)
  assert.equal(caps.opencode.auto, true)
  // These harnesses ship no way to create a session, so a human must finish.
  for (const id of ['cindy', 'pi']) {
    assert.equal(caps[id].auto, false, `${id} cannot auto-inject`)
    assert.equal(caps[id].tier, 'C:file')
    assert.ok(caps[id].reason, `${id} must explain why`)
  }
  // B-tier targets are manual until their executable path is configured.
  assert.equal(caps.claude.auto, false)
  assert.match(caps.claude.reason, /claude/)
})

test('tier C reports itself as manual, not as a completed handoff', async () => {
  const { dir, config } = tempConfig()
  config.inject.file.clipboard = false
  const result = await inject({
    target: 'cindy',
    session: { id: 's1', harness: 'opencode', cwd: dir, title: 't' },
    markdown: '# packet',
    config,
  })
  assert.equal(result.ok, true)
  // The bug this guards: reporting ok:true with no sessionId let the UI claim
  // the handoff was injected when nothing had been launched.
  assert.equal(result.manual, true)
  assert.equal(result.sessionId, null)
  assert.match(result.nextStep, /读取/)
})

test('tier C writes only to the wiki inbox', async () => {
  const { dir, config } = tempConfig()
  config.inject.file.clipboard = false
  const result = await inject({
    target: 'something-unknown',
    session: { id: 's7', harness: 'cindy', cwd: dir },
    markdown: '# hello',
    config,
  })
  assert.equal(result.ok, true)
  assert.equal(result.tier, 'C:file')
  const file = path.join(config.relay.dir, 'wiki', 'inbox', 'LATEST.md')
  assert.ok(fs.existsSync(file))
  assert.equal(fs.readFileSync(file, 'utf8'), '# hello')
  // Nothing else in the project may be created or touched.
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('inject falls through to tier C when tier A is disabled', async () => {
  const { dir, config } = tempConfig()
  config.inject.file.clipboard = false
  config.inject.opencode.enabled = false
  const result = await inject({
    target: 'opencode',
    session: { id: 's8', harness: 'cindy', cwd: dir },
    markdown: '# x',
    config,
  })
  assert.equal(result.tier, 'C:file')
  assert.equal(result.attempted.length, 1)
  assert.match(result.attempted[0].error, /disabled/)
})

test('inject reports failure when every tier is disabled', async () => {
  const { dir, config } = tempConfig()
  config.inject.file.enabled = false
  config.inject.opencode.enabled = false
  const result = await inject({
    target: 'opencode',
    session: { id: 's9', harness: 'cindy', cwd: dir },
    markdown: '# x',
    config,
  })
  assert.equal(result.ok, false)
  assert.equal(result.tier, null)
})

test('the transcript sent to the summarizer is redacted before it leaves', async () => {
  // The bug this guards: the transcript was handed to the summarizer raw, so a
  // credential in the session was transmitted to a third-party model. Redacting
  // the packet afterwards is too late - the secret has already been sent.
  const { dir, config } = tempConfig()
  const secret = 'sk-ant-api03-aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW'
  let seen = null
  const spy = {
    summarize: async (transcript) => {
      seen = transcript
      return { ok: true, text: '## 目标\nsomething' }
    },
  }

  await buildPacket({
    session: { id: 'sec1', harness: 'cindy', cwd: dir, title: 'T' },
    turns: [
      {
        role: 'user',
        at: 1,
        parts: [
          { kind: 'user', text: 'set the key' },
          { kind: 'tool_call', tool: 'bash', input: { env: { OPENAI_API_KEY: secret } } },
          { kind: 'tool_result', tool: 'bash', text: `export TOKEN=${secret}` },
        ],
      },
    ],
    config,
    summarizer: spy,
    target: 'opencode',
  })

  assert.ok(seen, 'the summarizer must have been called')
  assert.ok(!seen.includes(secret), 'the secret must not be transmitted to the model')
  assert.match(seen, /REDACTED/, 'the transcript must carry redaction markers')
})

test('a secret the model restates is redacted out of the summary', async () => {
  // Models repeat what they are shown. The prompt does not ask for secrets to
  // be withheld, so the output is redacted as well.
  const { dir, config } = tempConfig()
  const secret = 'sk-ant-api03-aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW'
  const result = await buildPacket({
    session: { id: 'sec2', harness: 'cindy', cwd: dir, title: 'T' },
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'x' }] }],
    config,
    summarizer: { summarize: async () => ({ ok: true, text: `## 目标\nthe key is ${secret}` }) },
    target: 'opencode',
  })

  assert.ok(!result.summary.includes(secret), 'the summary must not carry the secret')
  assert.ok(!result.markdown.includes(secret), 'the packet must not carry the secret')
})

test('the packet reports how many credentials it removed', async () => {
  const { dir, config } = tempConfig()
  const secret = 'sk-ant-api03-aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW'
  const result = await buildPacket({
    session: { id: 'sec3', harness: 'cindy', cwd: dir, title: 'T' },
    turns: [
      { role: 'assistant', at: 1, parts: [{ kind: 'assistant', text: `key ${secret}` }] },
      { role: 'assistant', at: 2, parts: [{ kind: 'tool_result', tool: 'bash', text: `token ${secret}` }] },
    ],
    config,
    summarizer: null,
    target: 'opencode',
  })

  assert.ok(result.redactions >= 2, `expected redactions, got ${result.redactions}`)
  assert.ok(result.redactedKinds.includes('api-key'))
  assert.ok(!result.markdown.includes(secret))
})

test('pi with provider enabled routes to A:rpc tier (not C:file fallback)', async () => {
  // This verifies P1 from the handoff plan: when config.inject.pi is properly
  // enabled with a provider, the inject() function tries A:rpc before falling
  // back to C:file. This test does not actually run pi; it checks that:
  // 1. When pi is not reachable, A:rpc is still attempted first
  // 2. The fallback to C:file works (injectFile always succeeds with manual: true)
  const baseConfig = structuredClone(DEFAULT_CONFIG)
  baseConfig.inject.pi = {
    enabled: true,
    bin: 'pi-binary-not-found', // Will fail, tier must still be tried
    provider: { baseUrl: 'http://localhost:5000/v1', model: 'some-model' },
  }

  const session = { id: 'test-pi-tier', harness: 'claude', title: 'Test' }
  const result = await inject({
    target: 'pi',
    session,
    markdown: '## Test\nSome content',
    config: baseConfig,
  })

  // When pi fails but file is enabled, the result should be ok (via C:file) but manual.
  assert.equal(result.ok, true, 'inject should succeed via C:file fallback')
  assert.equal(result.manual, true, 'C:file result is always manual')
  assert.equal(result.tier, 'C:file', 'tier should be C:file after pi fails')

  // Crucially, A:rpc was attempted first (shown in attempted list).
  assert.ok(result.attempted && result.attempted.length > 0, 'should have attempted A:rpc')
  assert.equal(result.attempted[0].tier, 'A:rpc', 'A:rpc must be tried first for pi')
  assert.match(result.attempted[0].error, /binary not found/, 'should show why A:rpc failed')
})

test('custom inbox paths resolve from the data directory, including legacy installs', () => {
  const { dir, config } = tempConfig()
  config.wiki.dir = dir
  config.packet.dir = '.relay/handoffs'
  assert.equal(packetDir(config), path.join(dir, 'inbox'))
  config.packet.dir = 'custom'
  assert.equal(packetDir(config), path.join(config.relay.dir, 'custom'))
  config.packet.dir = dir
  assert.equal(packetDir(config), dir)
})
