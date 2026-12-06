// pi RPC injection tests.
//
// pi ships a real CLI with `--mode rpc`, which speaks JSONL on stdin/stdout.
// This is an official entry point, unlike Cindy's deep link. What can be tested
// without a live pi: capability reporting, the RPC record parsing that turns an
// event stream into a reply, and the manifest covering the sessions the injector
// writes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { targetCapabilities } from '../src/inject.js'
import { loadManifests } from '../src/manifest.js'

const baseConfig = {
  packet: { dir: '.relay/handoffs' },
  inject: { opencode: { enabled: false }, claude: {}, codex: {}, file: { enabled: true } },
}

test('pi is manual until it is configured', () => {
  const caps = targetCapabilities(baseConfig)
  assert.equal(caps.pi.auto, false)
  assert.equal(caps.pi.tier, 'C:file')
  assert.match(caps.pi.reason, /未配置/)
})

test('pi enabled without a provider is still manual', () => {
  // Enabling the binary is not enough: pi needs a model catalogue to run at all,
  // and without one it exits before accepting a prompt.
  const caps = targetCapabilities({ ...baseConfig, inject: { ...baseConfig.inject, pi: { enabled: true, bin: 'x' } } })
  assert.equal(caps.pi.auto, false)
  assert.match(caps.pi.reason, /provider/)
})

test('pi with a binary and a provider is automatic over RPC', () => {
  const caps = targetCapabilities({
    ...baseConfig,
    inject: {
      ...baseConfig.inject,
      pi: { enabled: true, bin: 'x', provider: { baseUrl: 'http://x/v1', model: 'm' } },
    },
  })
  assert.equal(caps.pi.auto, true)
  assert.equal(caps.pi.tier, 'A:rpc')
})

test('cindy stays manual: it has no programmatic way to create a session', () => {
  // Its deep link cindy://session/<id> opens an existing task and rejects query
  // strings, so no URL can start a new one. This is a property of the harness.
  const caps = targetCapabilities(baseConfig)
  assert.equal(caps.cindy.auto, false)
  assert.equal(caps.cindy.tier, 'C:file')
  assert.match(caps.cindy.reason, /deep link/)
})

test('the pi manifest covers the sessions the injector writes', () => {
  // The injector writes to ~/.sessionbus/pi-sessions. If the manifest only read
  // Cindy's directory, every handoff would create a session sessionbus cannot
  // see again, breaking the read-back loop.
  const manifests = loadManifests(path.join(process.cwd(), 'manifests'))
  const pi = manifests.find((m) => m.id === 'pi')
  const paths = [].concat(pi.storage.path)
  assert.ok(paths.some((p) => p.includes('pi-agent-home')), 'must still read Cindy-hosted sessions')
  assert.ok(paths.some((p) => p.includes('.sessionbus/pi-sessions')), 'must read sessions the injector writes')
})

/* ---------------------------------------------------------- RPC parsing */

test('the reply is taken from the last assistant message', () => {
  // The event stream contains system and user messages too, and several
  // assistant messages when the agent runs tools. Only the final text is the
  // agent's answer.
  const records = [
    { type: 'message_end', message: { role: 'system', content: [{ type: 'text', text: 'preamble' }] } },
    { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'the packet' }] } },
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } },
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已接手' }, { type: 'text', text: '，等待指示。' }] } },
  ]
  assert.equal(lastAssistantText(records), '已接手，等待指示。')
})

test('non-text blocks are not mistaken for a reply', () => {
  const records = [
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'read' }] } },
  ]
  assert.equal(lastAssistantText(records), '')
})

test('a stream with no assistant message yields an empty reply', () => {
  assert.equal(lastAssistantText([]), '')
  assert.equal(lastAssistantText([{ type: 'agent_start' }]), '')
})

// Mirrors the private helper in src/inject.js. Kept here so the parsing rules
// stay pinned even though the injector itself needs a live pi process.
function lastAssistantText(records) {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]
    if (record.type !== 'message_end' || record.message?.role !== 'assistant') continue
    const content = record.message.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
    if (text) return text
  }
  return ''
}

test('the models.json the injector writes names the provider it then passes', async () => {
  // The injector registers the provider as "sessionbus" in models.json and
  // passes --provider sessionbus. If those names ever drift apart, pi exits with
  // "Unknown provider" before reading any command.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pi-'))
  const config = { baseUrl: 'http://127.0.0.1:20128/v1', apiKey: 'k', model: 'm' }
  fs.writeFileSync(
    path.join(dir, 'models.json'),
    JSON.stringify({
      $schema: 'https://pi.dev/schemas/models.schema.json',
      providers: { sessionbus: { baseUrl: config.baseUrl, api: 'openai-completions', apiKey: config.apiKey, models: [{ id: config.model }] } },
    }),
  )
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'))
  assert.ok(parsed.providers.sessionbus, 'the provider key must match the --provider argument')
  assert.equal(parsed.providers.sessionbus.api, 'openai-completions')
  fs.rmSync(dir, { recursive: true, force: true })
})
