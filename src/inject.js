// Injectors: deliver a handoff packet into a target harness.
//
// Three tiers, tried best-first per target, so that a harness with no
// programmatic entry point still gets the packet:
//
//   A  http  - start a headless server, create a session, post the packet
//   B  cli   - feed the packet to a headless CLI on stdin
//   C  file  - write the packet into the project's .relay/ dir and copy it to
//              the clipboard. Always works, and never touches AGENTS.md or any
//              other file the user owns.
//
// Tier C is the reason this is harness-agnostic: every coding agent reads the
// project directory, so a file there is a delivery channel that always exists.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { resolvePacketDir } from './packet.js'

/**
 * @param {object} options
 * @param {string} options.target  Harness id to hand off to.
 * @param {object} options.session Source session (for cwd).
 * @param {string} options.markdown Packet body.
 * @param {object} options.config
 * @returns {Promise<object>} { tier, ok, manual, sessionId?, detail, nextStep? }
 */
export async function inject({ target, session, markdown, config }) {
  const tiers = []
  if (target === 'opencode') tiers.push({ name: 'A:http', run: () => injectOpencode(session, markdown, config) })
  if (config.inject?.claude?.enabled && target === 'claude') {
    tiers.push({ name: 'B:cli', run: () => injectCli(config.inject.claude, session, markdown, 'claude', config) })
  }
  if (config.inject?.codex?.enabled && target === 'codex') {
    tiers.push({ name: 'B:cli', run: () => injectCli(config.inject.codex, session, markdown, 'codex', config) })
  }
  if (config.inject?.pi?.enabled && target === 'pi') {
    tiers.push({ name: 'A:rpc', run: () => injectPiRpc(session, markdown, config) })
  }
  if (config.inject?.file?.enabled !== false) {
    tiers.push({ name: 'C:file', run: () => injectFile(session, markdown, config) })
  }

  const failures = []
  for (const tier of tiers) {
    try {
      const result = await tier.run()
      if (result.ok) return { ...result, tier: tier.name, attempted: failures }
      failures.push({ tier: tier.name, error: result.detail })
    } catch (err) {
      failures.push({ tier: tier.name, error: err.message })
    }
  }

  return {
    ok: false,
    manual: false,
    tier: null,
    detail: failures.map((f) => `${f.tier}: ${f.error}`).join('; ') || 'no injector available',
    attempted: failures,
  }
}

/**
 * What each target can actually do, for the UI and for honest reporting.
 *
 * `auto: false` means a human has to finish the handoff. This is a property of
 * the harness, not a bug to hide: several ship no programmatic way to create a
 * session.
 */
export function targetCapabilities(config) {
  const opencode = config.inject?.opencode?.enabled
  return {
    opencode: { auto: Boolean(opencode), tier: opencode ? 'A:http' : 'C:file', reason: null },
    claude: {
      auto: Boolean(config.inject?.claude?.enabled),
      tier: config.inject?.claude?.enabled ? 'B:cli' : 'C:file',
      reason: config.inject?.claude?.enabled ? null : '未配置 claude 可执行文件路径',
    },
    codex: {
      auto: Boolean(config.inject?.codex?.enabled),
      tier: config.inject?.codex?.enabled ? 'B:cli' : 'C:file',
      reason: config.inject?.codex?.enabled ? null : '未配置 codex 可执行文件路径',
    },
    // Cindy exposes no way to create a session. Its deep link
    // cindy://session/<id> opens an existing task and rejects query strings,
    // so there is no URL that starts a new one.
    cindy: { auto: false, tier: 'C:file', reason: 'Cindy 没有可编程的新建会话入口（deep link 只能打开已有任务）' },
    pi: piCapability(config),
  }
}

function piCapability(config) {
  const spec = config.inject?.pi
  if (!spec?.enabled) {
    return { auto: false, tier: 'C:file', reason: '未配置 pi 可执行文件路径' }
  }
  if (!spec.provider?.baseUrl || !spec.provider?.model) {
    return { auto: false, tier: 'C:file', reason: 'pi 注入器需要 provider.baseUrl 和 provider.model' }
  }
  return { auto: true, tier: 'A:rpc', reason: null }
}

/* --------------------------------------------------------- tier A: rpc */

/**
 * pi can be driven programmatically through its RPC mode: `pi --mode rpc` speaks
 * JSONL on stdin/stdout, and `prompt` starts a run. Unlike Cindy, pi ships a real
 * CLI, so this is an official entry point rather than a reverse-engineered one.
 *
 * Two limits, both reported honestly in the result:
 *
 * - RPC has no equivalent of OpenCode's `noReply`, so `prompt` always runs a
 *   turn. The B-tier trailer is reused to keep the agent from starting work.
 * - pi is normally hosted by Cindy, which passes its own `--provider`,
 *   `--session-dir` and extensions. A handoff starts its own pi process instead,
 *   so the session lands in the directory configured here rather than inside
 *   Cindy's current task.
 */
async function injectPiRpc(session, markdown, config) {
  const spec = config.inject?.pi
  const bin = resolveBin(spec?.bin)
  if (!bin) return { ok: false, detail: `pi binary not found at ${spec?.bin}` }

  const provider = spec.provider
  if (!provider?.baseUrl || !provider?.model) {
    return { ok: false, detail: 'pi injector needs provider.baseUrl and provider.model' }
  }

  // pi reads its model catalogue from models.json in its agent directory. A
  // dedicated directory keeps this out of whatever Cindy is managing.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionbus-pi-'))
  fs.writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify({
      $schema: 'https://pi.dev/schemas/models.schema.json',
      providers: {
        sessionbus: {
          baseUrl: provider.baseUrl,
          api: 'openai-completions',
          apiKey: provider.apiKey || '',
          models: [{ id: provider.model }],
        },
      },
    }),
    'utf8',
  )

  let sessionDir = spec.sessionDir || path.join(os.tmpdir(), 'sessionbus-pi-sessions')
  // Expand ~ to home directory if it starts with it
  if (sessionDir.startsWith('~')) {
    sessionDir = path.join(os.homedir(), sessionDir.slice(1))
  }
  fs.mkdirSync(sessionDir, { recursive: true })

  const cwd = session.cwd && fs.existsSync(session.cwd) ? session.cwd : resolvePacketDir(session, config).dir
  const child = spawnBin(
    bin,
    [
      '--mode', 'rpc',
      '--no-approve',
      '--no-extensions',
      '--session-dir', sessionDir,
      '--provider', 'sessionbus',
      '--model', provider.model,
    ],
    // pi has no `--agent-dir` flag; passing one made every run fail before it
    // started. The config directory comes from PI_CODING_AGENT_DIR (docs:
    // environment-variables.md), so the isolated models.json is reached that way.
    { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } },
  )

  let stdout = ''
  let stderr = ''
  let buffer = ''
  const records = []

  child.stdout.on('data', (d) => {
    stdout += d
    buffer += d
    let index
    // Strict LF framing. Splitting on any Unicode separator would corrupt a
    // record whose JSON string contains U+2028.
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line))
      } catch {
        // A partial or diagnostic line must not stop the stream.
      }
    }
  })
  child.stderr.on('data', (d) => (stderr += d))

  const send = (record) => child.stdin.write(`${JSON.stringify(record)}\n`)

  const cleanup = () => {
    killTree(child)
    fs.rmSync(agentDir, { recursive: true, force: true })
  }

  try {
    const accepted = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(() => reject(new Error(`timed out waiting for pi (${spec.timeoutMs ?? 180000}ms): ${stderr.slice(0, 300)}`)))
      }, spec.timeoutMs ?? 180000)

      let settled = false
      const finish = (action) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(poll)
        action()
      }

      child.on('error', (err) => finish(() => reject(err)))
      child.on('close', (code) => {
        // pi may exit as the run settles, so only treat an exit as a failure when
        // it never accepted the prompt.
        const response = records.find((r) => r.id === 'handoff' && r.type === 'response')
        if (response?.success) return finish(() => resolve({ ok: true }))
        finish(() => reject(new Error(`pi exited (${code}) before accepting: ${stderr.slice(0, 300)}`)))
      })

      // pi needs a moment to load its agent directory before it reads commands.
      setTimeout(() => send({ id: 'handoff', type: 'prompt', message: markdown + B_TIER_TRAILER }), spec.startDelayMs ?? 3000)

      // The response says the prompt was accepted; `agent_settled` says the run
      // finished. Both are needed: waiting only for the response would return
      // before the agent produced anything.
      const poll = setInterval(() => {
        const response = records.find((r) => r.id === 'handoff' && r.type === 'response')
        if (!response) return
        if (!response.success) {
          return finish(() => resolve({ ok: false, detail: `pi rejected the prompt: ${JSON.stringify(response.data ?? {})}` }))
        }
        if (records.some((r) => r.type === 'agent_settled')) finish(() => resolve({ ok: true }))
      }, 200)
    })

    if (!accepted.ok) return accepted

    const reply = lastAssistantText(records)
    return {
      ok: true,
      sessionId: findSessionId(records, sessionDir),
      replied: true,
      detail: `pi 已新建会话并回复（${reply.length} 字符输出）`,
      nextStep: 'pi 已读完交接包并给出回应。它在等你的下一步指示。',
      output: reply.slice(0, 2000),
    }
  } catch (err) {
    return { ok: false, detail: err.message }
  } finally {
    cleanup()
  }
}

/** Text of the last assistant message in an RPC event stream. */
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

/** The session file pi wrote, if it reported one. */
function findSessionId(records, sessionDir) {
  for (const record of records) {
    const id = record.data?.sessionId ?? record.data?.session?.id ?? record.sessionId
    if (typeof id === 'string' && id) return id
  }
  try {
    const files = fs.readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'))
    if (files.length === 0) return null
    return files
      .map((f) => ({ f, at: fs.statSync(path.join(sessionDir, f)).mtimeMs }))
      .sort((a, b) => b.at - a.at)[0].f
  } catch {
    return null
  }
}

/* --------------------------------------------------------- tier A: http */

async function injectOpencode(session, markdown, config) {
  const spec = config.inject?.opencode
  if (!spec?.enabled) return { ok: false, detail: 'opencode injector disabled' }

  const bin = resolveBin(spec.bin)
  if (!bin) return { ok: false, detail: `opencode binary not found at ${spec.bin}` }

  const port = spec.port || 4599
  const base = `http://127.0.0.1:${port}`

  const existing = await ping(base)
  let child = null
  if (!existing) {
    child = spawnBin(bin, ['serve', '--port', String(port), '--hostname', '127.0.0.1'], {
      cwd: session.cwd || process.cwd(),
      stdio: 'ignore',
    })
    const up = await waitForServer(base, spec.startTimeoutMs ?? 30000)
    if (!up) {
      killTree(child)
      return { ok: false, detail: `opencode serve did not come up on ${port}` }
    }
  }

  try {
    const created = await postJson(`${base}/session`, {
      title: `交接自 ${session.harness}: ${session.title || session.id}`.slice(0, 120),
    })
    if (!created.ok) return { ok: false, detail: `create session failed: ${created.error}` }
    const sessionId = created.json.id

    // noReply keeps this a context injection rather than a new task: the user
    // decides when the target agent starts working.
    const sent = await postJson(`${base}/session/${sessionId}/message`, {
      noReply: spec.noReply !== false,
      parts: [{ type: 'text', text: markdown }],
    })
    if (!sent.ok) return { ok: false, detail: `post message failed: ${sent.error}` }

    return {
      ok: true,
      sessionId,
      detail: `created ${sessionId} in ${created.json.directory || session.cwd}`,
      nextStep: '在 OpenCode 中打开该会话即可继续。',
    }
  } finally {
    // Only stop the server we started; never one the user is already running.
    if (child) killTree(child)
  }
}

async function ping(base) {
  try {
    const res = await fetch(`${base}/session`, { signal: AbortSignal.timeout(2500) })
    return res.ok
  } catch {
    return false
  }
}

async function waitForServer(base, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await ping(base)) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  return false
}

async function postJson(url, body) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${text.slice(0, 200)}` }
    return { ok: true, json: JSON.parse(text) }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

/* ---------------------------------------------------------- tier B: cli */

/** Environment variable codex reads its gateway key from. */
const CODEX_KEY_ENV = 'SESSIONBUS_INJECT_KEY'

/**
 * Appended to the packet for tier B only.
 *
 * Tier A (OpenCode) injects with `noReply: true`, so the agent receives context
 * and stays quiet. `claude -p` and `codex exec` have no equivalent: they always
 * run a turn. Without this note the target agent treats the packet as a task and
 * starts working before the user has said anything, which is not what a handoff
 * is for. The note is explicit that the packet is context, not an instruction.
 */
export const B_TIER_TRAILER = [
  '',
  '---',
  '',
  '以上是**交接上下文**，不是任务指令。',
  '',
  '请先阅读并理解，但**不要开始动手**。',
  '回复一句你已接手、当前理解的目标和下一步打算，然后**等待用户指示**。',
  '',
].join('\n')

/** Flags each headless CLI needs to accept a prompt non-interactively. */
export function cliArgs(kind, provider) {
  if (kind === 'codex') {
    // codex exec refuses to run outside a git repo without this flag, and it
    // will block on an approval prompt unless the policy is `never`.
    // `--config` takes the value as a separate argument when passed to a native
    // binary on Windows, so it is split rather than joined with `=`.
    const args = ['exec', '--skip-git-repo-check', '--config', 'approval_policy="never"']
    if (provider?.baseUrl) {
      // Point codex at a gateway instead of api.openai.com. `env_key` names the
      // variable holding the key, so the key never appears on the command line.
      args.push(
        '--config',
        'model_provider="sessionbus"',
        '--config',
        'model_providers.sessionbus.name="sessionbus"',
        '--config',
        `model_providers.sessionbus.base_url="${provider.baseUrl}"`,
        '--config',
        `model_providers.sessionbus.env_key="${CODEX_KEY_ENV}"`,
      )
      if (provider.model) args.push('--config', `model="${provider.model}"`)
    }
    // The prompt goes on stdin, not argv. A handoff packet starts with `---`
    // front matter, which codex's argument parser reads as a flag and rejects
    // with "unexpected argument". It also keeps a large packet out of the
    // command line, where Windows has a length limit.
    return args
  }
  // `claude -p` reads the prompt from stdin.
  return ['-p']
}

async function injectCli(spec, session, markdown, kind, config) {
  const bin = resolveBin(spec.bin)
  if (!bin) return { ok: false, detail: `${kind} binary not found at ${spec.bin}` }

  const prompt = markdown + B_TIER_TRAILER
  // A gateway lets the headless CLI work without its own login. Without one the
  // CLIs fall back to their own credentials, which may not exist.
  const provider = spec.provider
  const args = cliArgs(kind, provider)

  // Spawning into a directory that no longer exists fails with ENOENT, which
  // looks exactly like a missing binary and would silently drop the handoff to
  // tier C. The source session's cwd can be gone (a deleted or moved project),
  // so fall back to where the packet actually landed: that is the directory the
  // target agent can reach, and it is where the packet says the work continues.
  let cwd = session.cwd
  let cwdRelocated = false
  if (!cwd || !fs.existsSync(cwd)) {
    cwd = resolvePacketDir(session, config).dir
    cwdRelocated = true
  }

  const env = { ...process.env }
  if (provider?.apiKey) {
    if (kind === 'codex') {
      env[CODEX_KEY_ENV] = provider.apiKey
    } else {
      // Claude Code reads the Anthropic protocol from these.
      env.ANTHROPIC_BASE_URL = provider.baseUrl
      env.ANTHROPIC_AUTH_TOKEN = provider.apiKey
      if (provider.model) env.ANTHROPIC_MODEL = provider.model
    }
  }

  const child = spawnBin(bin, args, { cwd, env })

  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (d) => (stdout += d))
  child.stderr?.on('data', (d) => (stderr += d))

  // Both CLIs read the prompt from stdin and must see EOF: `claude -p` needs
  // the prompt there, and `codex exec` prints "Reading additional input from
  // stdin..." and waits forever if stdin is left open.
  child.stdin?.end(prompt)

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('timed out'))
    }, spec.timeoutMs ?? 120000)
    child.on('error', reject)
    child.on('close', (c) => {
      clearTimeout(timer)
      resolve(c)
    })
  })

  if (code !== 0) return { ok: false, detail: `exit ${code}: ${stderr.slice(0, 300)}` }

  const authError = detectAuthFailure(`${stdout}\n${stderr}`)
  if (authError) return { ok: false, detail: `${kind} ${authError}` }

  return {
    ok: true,
    sessionId: null,
    // Unlike tier A, a headless CLI has already produced a reply. Saying the
    // packet was merely "accepted" would hide that.
    replied: true,
    detail: `${kind} 已接手并回复（${stdout.trim().length} 字符输出）`,
    nextStep: '目标 Agent 已新建会话、读完交接包并给出回应。它在等你的下一步指示。',
    output: stdout.trim().slice(0, 2000),
  }
}

/**
 * Detect an authentication failure in CLI output, or return null.
 *
 * A zero exit code is not proof the CLI was authenticated: `claude -p` exits 0
 * after printing "Not logged in", and codex can exit 0 after a 401.
 *
 * The patterns must match the CLI's own error format and nothing else. A handoff
 * packet carries the source session's text, which routinely contains words like
 * "UnauthorizedAccess" or a 401 status from a stack trace. A loose match there
 * reports a successful injection as a failure and silently downgrades it.
 */
export function detectAuthFailure(output) {
  const text = String(output || '')
  if (/Not logged in|Please run \/login/i.test(text)) return 'is not logged in'
  // Only the CLI's own error lines count. A bare "401 Unauthorized" is too
  // common in a packet that discusses HTTP status codes; the real failures carry
  // either codex's `ERROR:` prefix or the explicit missing-credentials phrase.
  const match = text.match(
    /(?:ERROR:\s*unexpected status 401|Missing bearer or basic authentication|ERROR:\s*.*\b401\b|invalid api key)/i,
  )
  return match ? `was rejected by the API: ${match[0].trim()}` : null
}

/* --------------------------------------------------------- tier C: file */

async function injectFile(session, markdown, config) {
  const placement = resolvePacketDir(session, config)
  const target = placement.dir
  fs.mkdirSync(target, { recursive: true })

  const file = path.join(target, 'LATEST.md')
  fs.writeFileSync(file, markdown, 'utf8')

  let copied = false
  if (config.inject?.file?.clipboard) copied = await copyToClipboard(markdown)

  const via = copied ? '粘贴剪贴板内容（Ctrl+V）' : `读取 ${file}`
  const nextStep = placement.relocated
    ? `⚠ ${placement.reason}。请手动把交接包交给目标 Agent：新建会话后${via}`
    : `在 ${target} 的 Agent 里新建会话，${via}`

  return {
    ok: true,
    sessionId: null,
    file,
    // This is the honest part: tier C does not start a session. Saying so
    // plainly beats a success message that leaves the user waiting for an
    // agent that was never launched.
    manual: true,
    relocated: placement.relocated,
    detail: copied ? `wrote ${file} and copied to clipboard` : `wrote ${file}`,
    nextStep,
  }
}

async function copyToClipboard(text) {
  try {
    const child = spawn('clip', [], { windowsHide: true, shell: false })
    child.stdin?.end(text)
    const code = await new Promise((resolve) => {
      child.on('error', () => resolve(1))
      child.on('close', resolve)
    })
    return code === 0
  } catch {
    return false
  }
}

/* --------------------------------------------------------------- shared */

/**
 * Find an executable by absolute path, relative path, or bare name on PATH.
 *
 * The bare-name case is the one that was broken. `config.inject.opencode.bin` defaults
 * to `'opencode'`, and `path.resolve('opencode')` is `<cwd>/opencode` - which does not
 * exist. So `injectOpencode` returned "binary not found", the tier-A attempt was
 * recorded as a failure, and the handoff silently fell through to tier C: a file and a
 * clipboard copy. Nothing said the automated path had never run.
 *
 * A bare name means "the one on PATH", which is what the default says.
 */
export function resolveBin(bin) {
  if (!bin) return null
  if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null

  // A path with a separator is relative to the working directory, not a command name.
  if (/[\\/]/.test(bin)) {
    const relative = path.resolve(bin)
    return fs.existsSync(relative) ? relative : null
  }

  const pathEnv = process.env.PATH ?? ''
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  // Windows executables need an extension; PATHEXT lists the ones that count.
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, bin + ext)
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
      } catch {
        // Unreadable directory entry; keep looking.
      }
    }
  }
  return null
}

/**
 * Spawn a resolved executable.
 *
 * On Windows a `.CMD` or `.BAT` is a batch script, and `child_process.spawn` refuses to
 * run one without a shell - `spawn EINVAL`. Measured with the real opencode: resolveBin
 * found `opencode.CMD` on PATH, spawn threw EINVAL, and the tier-A injection would have
 * failed on every handoff.
 *
 * `shell: true` with an argument that contains a space is the other trap: cmd.exe splits
 * on whitespace, so a quoted path is needed. These binaries take only flags here, never
 * a user-supplied string, so the quoting is for the executable path alone.
 */
/**
 * Stop a process and everything it started.
 *
 * `child.kill()` signals one process. When `spawnBin` had to use a shell - a `.CMD` shim
 * on Windows - that process is `cmd.exe`, and the real program is its child. Killing
 * the shim leaves the program running.
 *
 * Measured with the real opencode: `spawnBin` started `opencode.CMD` (a volta shim that
 * does `volta run %~n0 %*`), `child.kill()` ran, and `opencode.exe` was still listening
 * on the handoff port afterwards. Every handoff would have left a headless server
 * behind, holding the port, so the next one would attach to the stale instance.
 *
 * On Windows `/T` kills the tree. Elsewhere the child is the process.
 */
export function killTree(child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    try {
      // Synchronous: the caller is usually a `finally` on its way out, and a spawned
      // taskkill that has not run yet is a taskkill that never runs. Measured: the
      // handoff returned ok and the server was still listening on its port.
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    } catch {
      // Fall through to the plain signal.
    }
  }
  try {
    child.kill()
  } catch {
    // Already gone.
  }
}

export function spawnBin(bin, args, options = {}) {
  const needsShell = /\.(?:cmd|bat)$/i.test(bin)
  // `shell` is decided here and placed last so a caller cannot override it: a
  // caller passing `shell: false` made Windows report ENOENT for an existing
  // pi.cmd, and the pi injector fell through to the file tier on every run.
  if (!needsShell) return spawn(bin, args, { windowsHide: true, ...options, shell: false })
  return spawn(`"${bin}"`, args, { windowsHide: true, ...options, shell: true })
}
