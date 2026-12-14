// Install the MCP server into whichever agent configs exist on this machine.
//
// Why this is a first-class command rather than documentation. Every `relay_*`
// tool - search, archive, wiki, publish, subscribe - is only reachable through an
// MCP server. Without an install step the tool is present and no agent knows it,
// which is a failure that looks exactly like the tool not working: the agent simply
// never calls anything.
//
// The hard part is not writing JSON, it is writing the *right* shape. Measured on
// this machine, three different layouts exist in the wild:
//
//   Claude Code   `{ "mcpServers": { "<name>": {...} } }`   in ~/.claude.json or ~/.claude/mcp.json
//   OpenCode      `{ "mcp": { "<name>": {...} } }`           in ~/.config/opencode/opencode.json
//   others        `{ "mcp": { "servers": { "<name>": {...} } } }`
//
// Writing the wrong one produces a config that parses, is ignored, and gives no
// error - the worst outcome available. So each file is classified by which shape it
// already uses, and a file whose shape cannot be determined is reported rather than
// rewritten from a guess.
//
// Nothing here writes into a *project*. These are the user's own agent configs; the
// project-write ban is about not touching the code a user is working on.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The command that starts the MCP server, for this install. */
export function serverEntry({ nodePath = process.execPath, serverPath } = {}) {
  if (!serverPath) throw new Error('serverEntry needs serverPath')
  return {
    // Absolute node, not `node`: an agent launched from a GUI may have a PATH that
    // does not include the same node the user installed this with.
    command: nodePath,
    args: [serverPath],
    env: {},
  }
}

/**
 * Where each agent keeps its MCP config, in the order they are checked.
 *
 * A file that does not exist is skipped silently: an agent the user has not
 * installed is not a problem to report.
 */
export function configTargets(home = os.homedir()) {
  return [
    { agent: 'claude', file: path.join(home, '.claude.json'), shape: 'mcpServers' },
    { agent: 'claude', file: path.join(home, '.claude', 'mcp.json'), shape: 'mcpServers' },
    { agent: 'opencode', file: path.join(home, '.config', 'opencode', 'opencode.json'), shape: 'mcp' },
    { agent: 'codebuddy', file: path.join(home, '.codebuddy', 'mcp.json'), shape: 'mcpServers' },
    { agent: 'cursor', file: path.join(home, '.cursor', 'mcp.json'), shape: 'mcpServers' },
    // Pi uses the `mcpServers` shape, same as Claude, and looks in up to two places.
    //
    // `PI_CODING_AGENT_DIR` overrides the default `~/.pi/agent`. On this machine Cindy
    // sets it - to a path under `pi-agent-home/run-tmp/<hash>/bash-package-home` - so
    // writing only the default wrote a file no pi ever read. `pi mcp list` reported
    // "No MCP servers configured" while `~/.pi/agent/mcp.json` sat there looking right.
    //
    // Both are written. A pi launched outside Cindy reads the default; one hosted by
    // Cindy reads the override; and neither is harmed by the other being present.
    { agent: 'pi', file: path.join(home, '.pi', 'agent', 'mcp.json'), shape: 'mcpServers' },
    ...(process.env.PI_CODING_AGENT_DIR
      ? [{ agent: 'pi', file: path.join(process.env.PI_CODING_AGENT_DIR, 'mcp.json'), shape: 'mcpServers' }]
      : []),
  ]
}

/**
 * Find the server table in a parsed config.
 *
 * Returns `{ servers, path }` where `path` is the chain of keys, so the caller can
 * write back into exactly the table it read. Returning the table alone would lose
 * the information needed to put it back.
 */
export function findServerTable(parsed) {
  if (!parsed || typeof parsed !== 'object') return null
  if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
    return { servers: parsed.mcpServers, keyPath: ['mcpServers'] }
  }
  // OpenCode's `mcp` is the server table itself, unless it has a `servers` child -
  // in which case that child is the table and `mcp` also carries other settings.
  if (parsed.mcp && typeof parsed.mcp === 'object') {
    if (parsed.mcp.servers && typeof parsed.mcp.servers === 'object') {
      return { servers: parsed.mcp.servers, keyPath: ['mcp', 'servers'] }
    }
    return { servers: parsed.mcp, keyPath: ['mcp'] }
  }
  return null
}

/** Write back into the table `findServerTable` returned. */
function setServerTable(parsed, keyPath, servers) {
  let cursor = parsed
  for (const key of keyPath.slice(0, -1)) {
    if (!cursor[key] || typeof cursor[key] !== 'object') cursor[key] = {}
    cursor = cursor[key]
  }
  cursor[keyPath[keyPath.length - 1]] = servers
}

/**
 * The table to create, decided by the config's own declared schema.
 *
 * OpenCode's config carries `$schema: https://opencode.ai/config.json` and puts its
 * servers under a top-level `mcp`. That declaration is a fact about the file, not a
 * guess about it - which is the difference between this and picking a shape because
 * it seemed likely.
 */
function tableForSchema(parsed) {
  const schema = typeof parsed?.$schema === 'string' ? parsed.$schema : ''
  if (/opencode\.ai\/config/i.test(schema)) {
    return { servers: {}, keyPath: ['mcp'], create: true }
  }
  return null
}

const SERVER_NAME = 'rakko-memo'

/**
 * Plan the change for one config file, without touching it.
 *
 * Separated from the write so `--dry-run` shows exactly what would happen, and so
 * the decision is testable without a temporary home directory.
 */
export function planInstall(file, entry, { name = SERVER_NAME } = {}) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { file, action: 'skip', reason: 'not present' }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return { file, action: 'skip', reason: `not valid JSON (${err.message}) - left alone` }
  }

  let found = findServerTable(parsed)
  if (!found) {
    // No table yet. This is the normal state of a freshly installed agent, so
    // refusing outright would mean the tool never reaches new installs.
    //
    // But *where* to create it cannot be guessed: a table written in the wrong
    // place parses fine, is ignored, and reports nothing. So it is created only
    // when the file itself says which layout it is, via its `$schema`.
    found = tableForSchema(parsed)
    if (!found) {
      return { file, action: 'skip', reason: 'no mcp table and no recognised $schema - left alone' }
    }
  }


/**
 * Reshape our entry into the one OpenCode's schema accepts.
 *
 * Its `McpLocalConfig` is not the Claude shape, and the differences are all silent:
 *
 *   command: ["node", "server.mjs"]    one array, not command + args
 *   environment: {}                   not `env`
 *   type: "local"                     required, or the entry is ignored
 *
 * Getting it wrong produced a config that parses, loads, and is discarded with a log
 * line - `Ignoring MCP config entry without type` - so the tools simply did not exist.
 * Measured: an agent asked to call `relay_status` answered "我没有 relay_status 这个工具",
 * and `opencode mcp list` said "No MCP servers configured" while the file sat there
 * looking correct.
 *
 * `enabled` is deliberately not written: the schema puts it on the remote config only.
 */
function opencodeEntry(entry) {
  const command = [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])]
  return { type: 'local', command, environment: { ...(entry.env ?? {}) } }
}

/**
 * Is this the OpenCode shape?
 *
 * Its servers live at a top-level `mcp` whose entries need `type` and `enabled`; the
 * other agents use `mcpServers` with a bare command object. Detected from the key path
 * the file already uses rather than from the agent's name, so a config moved elsewhere
 * still gets the right envelope.
 */
function keyPathIsOpencode(found) {
  return found?.keyPath?.length === 1 && found.keyPath[0] === 'mcp'
}

  const existing = found.servers[name]
  // OpenCode validates its config against a schema that requires `type` and `enabled`
  // on every MCP server. Writing only `command/args/env` produces a file that fails to
  // load with "Missing key mcp.<name>.enabled" - the agent refuses to start, and the
  // message names the server this tool added.
  //
  // Measured: `opencode models` failed outright after an install, with the config in
  // exactly the shape this function used to produce.
  const desired = keyPathIsOpencode(found) ? opencodeEntry(entry) : entry
  if (existing && sameEntry(existing, desired)) {
    return { file, action: 'unchanged', reason: 'already installed' }
  }

  const nextServers = { ...found.servers, [name]: desired }
  setServerTable(parsed, found.keyPath, nextServers)
  return { file, action: existing ? 'update' : 'install', parsed, reason: null }
}

/**
 * Two entries are the same when they invoke the same thing.
 *
 * Both shapes are compared: our own `command` + `args`, and OpenCode's single
 * `command` array. Reading only `args` would treat every OpenCode entry as unchanged
 * after a fix to the shape itself - the install would report success and leave the
 * broken file in place.
 */
function sameEntry(a, b) {
  if (!a || typeof a !== 'object') return false
  // A shape difference is a difference. Without this the repair is a no-op: an entry
  // carrying our `command` + `args` and one carrying OpenCode's single `command` array
  // invoke the same binary, so a value-only comparison calls them equal and leaves the
  // broken file in place.
  if (Array.isArray(a.command) !== Array.isArray(b.command)) return false
  if ((a.type ?? null) !== (b.type ?? null)) return false
  const flatten = (e) => [e.command, ...(Array.isArray(e.args) ? e.args : [])].flat()
  const aa = flatten(a)
  const bb = flatten(b)
  if (aa.length !== bb.length) return false
  return aa.every((v, i) => v === bb[i])
}

/**
 * Install into every config that exists.
 *
 * Each file is written atomically. A half-written agent config is worse than an
 * uninstalled one: the agent fails to start, and the message points at a parse
 * error rather than at this tool.
 */
export function installMcp({ entry, home = os.homedir(), targets = configTargets(home), dryRun = false } = {}) {
  const results = []
  for (const target of targets) {
    const plan = planInstall(target.file, entry)
    results.push({ agent: target.agent, ...plan })
    if (dryRun) continue
    if (plan.action !== 'install' && plan.action !== 'update') continue
    const tmp = `${target.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(plan.parsed, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, target.file)
  }
  return results
}

/** Human-readable report, for the CLI. */
export function renderInstall(results, { dryRun = false } = {}) {
  const lines = []
  const changed = results.filter((r) => r.action === 'install' || r.action === 'update')
  if (changed.length === 0) {
    lines.push('没有可写入的 MCP 配置。')
    const skipped = results.filter((r) => r.action === 'skip' && r.reason !== 'not present')
    for (const s of skipped) lines.push(`  跳过 ${s.file}: ${s.reason}`)
    if (results.every((r) => r.reason === 'not present' || r.action === 'unchanged')) {
      lines.push('已检查的位置：')
      for (const r of results) lines.push(`  ${r.action === 'unchanged' ? '✓' : '·'} ${r.file}`)
    }
    return lines.join('\n')
  }
  lines.push(dryRun ? '将要写入（--dry-run）：' : '已写入：')
  for (const r of changed) lines.push(`  ${r.action === 'install' ? '+' : '~'} ${r.file}  (${r.agent})`)
  const unchanged = results.filter((r) => r.action === 'unchanged')
  for (const r of unchanged) lines.push(`  = ${r.file} 已经是最新的`)
  const skipped = results.filter((r) => r.action === 'skip' && r.reason !== 'not present')
  for (const s of skipped) lines.push(`  ! ${s.file}: ${s.reason}`)
  return lines.join('\n')
}
