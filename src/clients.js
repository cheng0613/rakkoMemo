// Client discovery: find agent clients that are running, before they have
// produced any session.
//
// Why this is a separate concern from manifests: a manifest describes how to
// read a harness's stored sessions. But a client can be running, listening, and
// holding an authenticated API while having no session on disk yet - or while
// keeping sessions somewhere we cannot read at all. Port scanning is the one
// signal that needs no cooperation from the harness.
//
// What this can and cannot tell you. It can tell you a process exists, what
// port it listens on, its version, and whether its HTTP surface answers. It
// cannot tell you what the agent is thinking: a 401 means "alive, wants
// credentials", not "healthy". Session state still comes from the manifests.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import net from 'node:net'

const execFileAsync = promisify(execFile)

/**
 * Process names that indicate an agent client.
 *
 * Deliberately a name list rather than a port list: ports are assigned at
 * runtime, so anything hardcoded goes stale immediately.
 */
const CLIENT_PATTERNS = [
  { match: /^opencode$/i, label: 'OpenCode' },
  { match: /^codex$/i, label: 'Codex' },
  { match: /^claude$/i, label: 'Claude Code' },
  { match: /^claude-code$/i, label: 'Claude Code' },
  { match: /^cursor$/i, label: 'Cursor' },
  { match: /^windsurf$/i, label: 'Windsurf' },
  { match: /^warp$/i, label: 'Warp' },
  { match: /^cindy$/i, label: 'Cindy' },
  { match: /^workbuddy$/i, label: 'WorkBuddy' },
  { match: /^codebuddy/i, label: 'CodeBuddy' },
  { match: /^aider$/i, label: 'Aider' },
  { match: /^zed$/i, label: 'Zed' },
]

/**
 * Processes that are never agent clients, however suggestive the name.
 *
 * `node` runs the model proxies and the sessionbus server itself, and `electron`
 * is sessionbus's own shell. Reporting them as discovered agents would be
 * noise the user has to read past every time.
 */
const IGNORED = /^(node|electron|svchost|system|lsass|conhost|csrss|smss|wininit|services|spoolsv|dwm|explorer|runtimebroker|searchhost|TextInputHost|StartMenuExperienceHost)$/i

/**
 * List listening TCP ports with the process that owns each.
 *
 * Uses the OS rather than a port scan: the OS already knows the answer, and it
 * cannot be fooled by a service that accepts connections and then hangs.
 */
export async function listListeners() {
  if (process.platform === 'win32') return listListenersWindows()
  return listListenersPosix()
}

async function listListenersWindows() {
  // PowerShell is the only reliable way to map port -> process on Windows.
  // Get-NetTCPConnection beats netstat because it exposes OwningProcess directly.
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Get-NetTCPConnection -State Listen | ForEach-Object {
  $p = Get-Process -Id $_.OwningProcess
  if ($p) {
    $v = ''
    try { $v = (Get-Item $p.Path).VersionInfo.ProductVersion } catch {}
    [PSCustomObject]@{
      port = $_.LocalPort
      pid = $_.OwningProcess
      name = $p.ProcessName
      path = $p.Path
      version = $v
    }
  }
} | ConvertTo-Json -Compress -Depth 3
`.trim()

  const { stdout } = await execFileAsync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: 30000 },
  )
  return parseJsonRows(stdout)
}

async function listListenersPosix() {
  // `lsof -iTCP -sTCP:LISTEN -P -n` gives port -> pid -> command in one call.
  const { stdout } = await execFileAsync('lsof', ['-iTCP', '-sTCP:LISTEN', '-P', '-n'], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30000,
  })
  const rows = []
  const seen = new Set()
  for (const line of stdout.split('\n').slice(1)) {
    const m = line.match(/^(\S+)\s+(\d+)\s+.*TCP\s+\S*:(\d+)\s+\(LISTEN\)/)
    if (!m) continue
    const port = Number(m[3])
    if (seen.has(port)) continue
    seen.add(port)
    rows.push({ port, pid: Number(m[2]), name: m[1], path: null, version: null })
  }
  return rows
}

function parseJsonRows(stdout) {
  const text = stdout.trim()
  if (!text) return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  // ConvertTo-Json emits a bare object for a single row.
  return Array.isArray(parsed) ? parsed : [parsed]
}

/** Identify an agent client from a process name, or null if it is not one. */
export function clientLabel(processName) {
  const name = String(processName || '')
  if (!name || IGNORED.test(name)) return null
  for (const { match, label } of CLIENT_PATTERNS) {
    if (match.test(name)) return label
  }
  return null
}

/**
 * Probe an HTTP endpoint for a status-code fingerprint.
 *
 * Only the status code is kept. A response body from an authenticated API could
 * contain configuration, so it is never stored or logged.
 */
async function fingerprint(port, path, timeoutMs = 2500) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: controller.signal })
    return res.status
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Classify what a status code says about a service.
 *
 * Kept deliberately honest: these describe the HTTP surface, not the agent's
 * health. Conflating the two would be the easiest way to make this tool lie.
 */
export function classifyStatus(status) {
  if (status === null) return { kind: 'no-http', note: '端口在听，但不是 HTTP' }
  if (status === 401 || status === 403) return { kind: 'auth', note: '存活，需要鉴权' }
  if (status === 404) return { kind: 'alive', note: '存活，此路径不存在' }
  if (status === 400) return { kind: 'alive', note: '存活，非 REST 或要求特定协议' }
  if (status >= 200 && status < 300) return { kind: 'open', note: '存活，此路径可访问' }
  if (status >= 300 && status < 400) return { kind: 'alive', note: '存活，重定向' }
  return { kind: 'alive', note: `存活（HTTP ${status}）` }
}

/**
 * Discover running agent clients.
 *
 * @param {object} [options]
 * @param {boolean} [options.probe=true] Fetch an HTTP status fingerprint.
 * @param {number} [options.timeoutMs=2500] Per-probe timeout.
 * @returns {Promise<{ clients: Array<object>, listeners: number, error: string|null }>}
 */
export async function discoverClients({ probe = true, timeoutMs = 2500 } = {}) {
  let listeners
  try {
    listeners = await listListeners()
  } catch (err) {
    return { clients: [], listeners: 0, error: err.message }
  }

  // Group by process: one client commonly listens on several ports, and a list
  // of ports per client is more useful than the same client repeated.
  const byProc = new Map()
  for (const row of listeners) {
    const label = clientLabel(row.name)
    if (!label) continue
    const key = `${row.name}:${row.pid}`
    if (!byProc.has(key)) {
      byProc.set(key, {
        label,
        process: row.name,
        pid: row.pid,
        path: row.path || null,
        version: row.version || null,
        ports: [],
      })
    }
    const entry = byProc.get(key)
    if (!entry.ports.includes(row.port)) entry.ports.push(row.port)
    if (!entry.version && row.version) entry.version = row.version
    if (!entry.path && row.path) entry.path = row.path
  }

  const clients = [...byProc.values()].sort((a, b) => a.label.localeCompare(b.label))

  if (probe) {
    await Promise.all(
      clients.map(async (client) => {
        client.probes = await Promise.all(
          client.ports.map(async (port) => {
            const status = await fingerprint(port, '/', timeoutMs)
            return { port, status, ...classifyStatus(status) }
          }),
        )
      }),
    )
  }

  for (const client of clients) client.ports.sort((a, b) => a - b)

  return { clients, listeners: listeners.length, error: null }
}

/**
 * Correlate discovered clients with the harnesses sessionbus can read.
 *
 * A client running with no readable sessions is the interesting case: it means
 * either the harness has not started a session yet, or its storage is in a
 * format no manifest covers.
 */
export function correlate(clients, harnessStatus = []) {
  const readable = new Map(harnessStatus.map((h) => [h.id, h]))
  return clients.map((client) => {
    // Match on the label, which is a display name, against harness ids and names.
    const harness = [...readable.values()].find(
      (h) => h.id.toLowerCase() === client.process.toLowerCase() || h.name.toLowerCase() === client.label.toLowerCase(),
    )
    return {
      ...client,
      harness: harness ? harness.id : null,
      readable: Boolean(harness?.ok),
      sessions: harness?.sessions ?? null,
    }
  })
}

/** True if a port is open. Used to tell "no listener" from "listener, no HTTP". */
export function portOpen(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
    socket.connect(port, '127.0.0.1')
  })
}
