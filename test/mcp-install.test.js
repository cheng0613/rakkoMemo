// Installing the MCP server into agent configs.
//
// Every `relay_*` tool is only reachable through MCP. Without an install step the
// tools exist and no agent knows it - a failure that looks exactly like the tools
// being broken, because the agent simply never calls them.
//
// The dangerous part is not writing JSON, it is writing it in the right place. A
// server table written under the wrong key parses cleanly, is ignored, and reports
// nothing. So these tests are mostly about *refusing*:
//
//   - each known layout is written back into the key path it was read from
//   - a file with no table and no declared schema is left alone
//   - a file that is not valid JSON is left alone
//   - a file with no table but a recognised `$schema` gets one in the declared place
//   - installing twice is a no-op, not a duplicate

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { findServerTable, planInstall, installMcp, serverEntry, renderInstall, configTargets } from '../src/mcp-install.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-mcp-'))
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

const entry = serverEntry({ nodePath: 'C:/node/node.exe', serverPath: 'C:/app/apps/mcp/server.mjs' })

test('a claude-style config gets the server under mcpServers', () => {
  const home = tempHome()
  const file = path.join(home, '.claude.json')
  writeJson(file, { projects: {}, mcpServers: {} })

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'install')
  assert.ok(plan.parsed.mcpServers['rakko-memo'])
  assert.equal(plan.parsed.mcpServers['rakko-memo'].command, 'C:/node/node.exe')
})

test('an opencode-style config gets it under mcp, not mcpServers', () => {
  // Writing this one under `mcpServers` would parse and be ignored - the failure
  // mode with no error message.
  const home = tempHome()
  const file = path.join(home, 'opencode.json')
  writeJson(file, { $schema: 'https://opencode.ai/config.json', provider: {}, mcp: {} })

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'install')
  assert.ok(plan.parsed.mcp['rakko-memo'])
  assert.equal(plan.parsed.mcpServers, undefined, 'must not invent the claude shape here')
})

test('an opencode entry uses its own shape: one command array and environment', () => {
  // OpenCode's McpLocalConfig is not the Claude shape, and every difference fails
  // silently. Measured: the file looked right and parsed, and the agent still had no
  // tools - the log said `Ignoring MCP config entry without type`, and
  // `opencode mcp list` reported "No MCP servers configured".
  //
  //   command: ["node", "server.mjs"]   one array, not command + args
  //   environment: {}                  not env
  //   type: "local"                    or the entry is discarded
  const home = tempHome()
  const file = path.join(home, 'opencode.json')
  writeJson(file, { $schema: 'https://opencode.ai/config.json', provider: {}, mcp: {} })

  const plan = planInstall(file, entry)
  const written = plan.parsed.mcp['rakko-memo']

  assert.equal(written.type, 'local')
  assert.deepEqual(written.command, [entry.command, ...entry.args], 'one array, not command + args')
  assert.equal(written.args, undefined, 'opencode has no args field')
  assert.deepEqual(written.environment, {}, 'opencode spells env as environment')
  assert.equal(written.env, undefined)
  // The schema puts `enabled` on the remote config only; writing it here is noise.
  assert.equal(written.enabled, undefined)
})

test('a broken opencode entry is repaired rather than reported unchanged', () => {
  // The shape fix has to survive a re-install. Comparing only `args` would leave the
  // old entry in place and report success, because its args already matched.
  const home = tempHome()
  const file = path.join(home, 'opencode.json')
  writeJson(file, {
    $schema: 'https://opencode.ai/config.json',
    mcp: { 'rakko-memo': { command: entry.command, args: entry.args, env: {} } },
  })

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'update', 'a wrongly-shaped entry must be rewritten')
  assert.equal(plan.parsed.mcp['rakko-memo'].type, 'local')
  assert.equal(plan.parsed.mcp['rakko-memo'].args, undefined)
})

test('the claude shape does not get opencode-only keys', () => {
  // `type: local` in a `mcpServers` entry is an unknown field at best.
  const home = tempHome()
  const file = path.join(home, 'claude.json')
  writeJson(file, { mcpServers: {} })

  const plan = planInstall(file, entry)
  const written = plan.parsed.mcpServers['rakko-memo']
  assert.equal(written.type, undefined)
  assert.equal(written.enabled, undefined)
  assert.equal(written.command, entry.command)
})

test('a nested mcp.servers table is written back where it was found', () => {
  const home = tempHome()
  const file = path.join(home, 'nested.json')
  writeJson(file, { mcp: { servers: {}, other: 1 } })

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'install')
  assert.ok(plan.parsed.mcp.servers['rakko-memo'])
  assert.equal(plan.parsed.mcp.other, 1, 'sibling settings survive')
})

test('a file with no table and no schema is left alone', () => {
  const home = tempHome()
  const file = path.join(home, 'unknown.json')
  writeJson(file, { some: 'other', config: true })

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'skip')
  assert.match(plan.reason, /no mcp table/)
})

test('an opencode file with no mcp table gets one, because its $schema says where', () => {
  const home = tempHome()
  const file = path.join(home, 'fresh-opencode.json')
  writeJson(file, { $schema: 'https://opencode.ai/config.json', provider: {} })

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'install')
  assert.ok(plan.parsed.mcp['rakko-memo'], 'the declared schema is a fact, not a guess')
  assert.deepEqual(plan.parsed.provider, {}, 'existing settings survive')
})

test('a config that is not valid JSON is never rewritten', () => {
  const home = tempHome()
  const file = path.join(home, 'broken.json')
  fs.writeFileSync(file, '{ not json', 'utf8')

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'skip')
  assert.match(plan.reason, /not valid JSON/)
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json', 'the broken file is untouched')
})

test('a missing config is skipped silently, not reported as an error', () => {
  const home = tempHome()
  const plan = planInstall(path.join(home, 'does-not-exist.json'), entry)
  assert.equal(plan.action, 'skip')
  assert.equal(plan.reason, 'not present')
})

test('installing twice changes nothing the second time', () => {
  const home = tempHome()
  const file = path.join(home, '.claude.json')
  writeJson(file, { mcpServers: {} })

  const first = installMcp({ entry, home, targets: [{ agent: 'claude', file }] })
  assert.equal(first[0].action, 'install')
  const afterFirst = fs.readFileSync(file, 'utf8')

  const second = installMcp({ entry, home, targets: [{ agent: 'claude', file }] })
  assert.equal(second[0].action, 'unchanged')
  assert.equal(fs.readFileSync(file, 'utf8'), afterFirst, 'a second install must not rewrite the file')
})

test('an entry pointing at a different server path is updated, not duplicated', () => {
  const home = tempHome()
  const file = path.join(home, '.claude.json')
  writeJson(file, {
    mcpServers: { 'rakko-memo': { command: 'C:/old/node.exe', args: ['C:/old/server.mjs'] } },
  })

  const plan = planInstall(file, entry)
  assert.equal(plan.action, 'update')
  assert.equal(plan.parsed.mcpServers['rakko-memo'].command, 'C:/node/node.exe')
  assert.equal(Object.keys(plan.parsed.mcpServers).length, 1, 'one entry, not two')
})

test('a dry run writes nothing', () => {
  const home = tempHome()
  const file = path.join(home, '.claude.json')
  writeJson(file, { mcpServers: {} })
  const before = fs.readFileSync(file, 'utf8')

  const results = installMcp({ entry, home, targets: [{ agent: 'claude', file }], dryRun: true })
  assert.equal(results[0].action, 'install')
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a dry run must not touch the file')
})

test('other servers in the same table are preserved', () => {
  const home = tempHome()
  const file = path.join(home, '.claude.json')
  writeJson(file, { mcpServers: { other: { command: 'x', args: [] } } })

  installMcp({ entry, home, targets: [{ agent: 'claude', file }] })
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.ok(after.mcpServers.other, 'an unrelated server must not be dropped')
  assert.ok(after.mcpServers['rakko-memo'])
})

test('findServerTable reports the key path it found, so the write goes back there', () => {
  assert.deepEqual(findServerTable({ mcpServers: {} }).keyPath, ['mcpServers'])
  assert.deepEqual(findServerTable({ mcp: {} }).keyPath, ['mcp'])
  assert.deepEqual(findServerTable({ mcp: { servers: {} } }).keyPath, ['mcp', 'servers'])
  assert.equal(findServerTable({ provider: {} }), null)
})

test('the default targets cover the agents that exist, and nothing else', () => {
  // PI_CODING_AGENT_DIR is read from the environment, and a developer's own value would
  // otherwise leak a real path into this assertion. The override is tested below.
  const saved = process.env.PI_CODING_AGENT_DIR
  delete process.env.PI_CODING_AGENT_DIR
  try {
    const targets = configTargets('/home/x')
    const files = targets.map((t) => t.file.replace(/\\/g, '/'))
    assert.ok(files.some((f) => f.endsWith('.claude.json')))
    assert.ok(files.some((f) => f.includes('opencode')))
    assert.ok(files.some((f) => f.includes('.pi/agent')), 'pi is a target')
    // No project paths: these are user-level agent configs only.
    assert.ok(files.every((f) => f.startsWith('/home/x/') || f.startsWith('/home/x\\')))
  } finally {
    if (saved !== undefined) process.env.PI_CODING_AGENT_DIR = saved
  }
})

test('PI_CODING_AGENT_DIR adds a second pi target', () => {
  // Cindy hosts pi and sets this variable, pointing at a directory under
  // `pi-agent-home/run-tmp/<hash>/bash-package-home`. Writing only `~/.pi/agent/mcp.json`
  // produced a file no hosted pi ever read: `pi mcp list` said "No MCP servers
  // configured" while it sat there looking right.
  const saved = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = '/hosted/pi-home'
  try {
    const files = configTargets('/home/x').map((t) => t.file.replace(/\\/g, '/'))
    assert.ok(files.some((f) => f.includes('.pi/agent')), 'the default stays')
    assert.ok(files.some((f) => f.startsWith('/hosted/pi-home')), 'the override is added')
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = saved
  }
})

test('the report says what happened per file, including refusals', () => {
  const home = tempHome()
  const ok = path.join(home, '.claude.json')
  const bad = path.join(home, 'broken.json')
  writeJson(ok, { mcpServers: {} })
  fs.writeFileSync(bad, 'nope', 'utf8')

  const results = installMcp({ entry, home, targets: [{ agent: 'claude', file: ok }, { agent: 'other', file: bad }] })
  const text = renderInstall(results)
  assert.match(text, /已写入/)
  assert.match(text, /broken\.json/)
  assert.match(text, /not valid JSON/)
})

test('serverEntry uses an absolute node path', () => {
  // An agent launched from a GUI can have a PATH that does not contain the node
  // this tool was installed with, so a bare `node` would fail to start the server.
  const e = serverEntry({ nodePath: 'C:/abs/node.exe', serverPath: 'C:/abs/server.mjs' })
  assert.equal(e.command, 'C:/abs/node.exe')
  assert.deepEqual(e.args, ['C:/abs/server.mjs'])
  assert.throws(() => serverEntry({}), /serverPath/)
})
