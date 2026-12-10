// Dashboard client. Polls the read-only API; renders sessions and transcripts.

const POLL_MS = 4000
const STATE_LABELS = {
  running: '运行中',
  active: '活跃',
  idle: '空闲',
  near_full: '上下文将满',
  quota_dead: '额度耗尽',
  stalled: '中断',
}

const state = {
  sessions: [],
  harnesses: [],
  targets: [],
  caps: {},
  clients: [],
  selected: null,
  hiddenHarnesses: new Set(),
  onlySuggested: false,
}

const $ = (id) => document.getElementById(id)

async function getJson(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status} ${url}`)
  return res.json()
}

async function poll() {
  try {
    const [health, data] = await Promise.all([getJson('/api/health'), getJson('/api/sessions')])
    state.harnesses = health.harnesses
    state.sessions = data.sessions
    state.caps = health.targets || {}
    // Any readable harness is a valid target; tier C covers the ones with no
    // programmatic entry point.
    state.targets = health.harnesses.filter((h) => h.ok).map((h) => h.id)
    $('scan').textContent = `扫描于 ${new Date(data.lastScanAt).toLocaleTimeString()}`
    renderHarnesses()
    renderSessions()
    // Client discovery is slower than the session poll, so it is fetched
    // separately and its failure must not break the dashboard.
    loadClients()
  } catch (err) {
    $('scan').textContent = `错误: ${err.message}`
  }
}

async function loadClients() {
  try {
    const data = await getJson('/api/clients')
    state.clients = data.clients || []
  } catch {
    state.clients = []
  }
  renderClients()
}

/**
 * Running agent clients, including ones sessionbus cannot read.
 *
 * A client that is listening but has no manifest is the most useful thing this
 * panel can show: it is an agent whose sessions are invisible to us.
 */
function renderClients() {
  const el = $('clients')
  if (!el) return
  el.textContent = ''
  const clients = state.clients || []
  if (clients.length === 0) return

  const head = text(`客户端 ${clients.length}`)
  head.className = 'clients-head'
  el.append(head)

  for (const client of clients) {
    const chip = document.createElement('div')
    chip.className = `chip ${client.readable ? 'ok' : 'miss'}`

    const ports = (client.probes || []).map((p) => `:${p.port}`).join(' ')
    chip.title = [
      `${client.label} v${client.version || '?'} (pid ${client.pid})`,
      client.path || '',
      '',
      ...(client.probes || []).map((p) => `:${p.port} → ${p.status ?? '---'} ${p.note}`),
      '',
      client.readable ? `可读，${client.sessions} 个会话` : 'sessionbus 无法读取它的会话',
    ]
      .filter(Boolean)
      .join('\n')

    chip.append(dot(), text(client.label), text(` ${ports}`))
    chip.querySelector('span:last-child').className = 'count'
    if (!client.readable) {
      const why = text('不可读')
      why.className = 'why'
      chip.append(why)
    }
    el.append(chip)
  }
}

function renderHarnesses() {
  const el = $('harnesses')
  el.textContent = ''
  for (const harness of state.harnesses) {
    const chip = document.createElement('div')
    chip.className = `chip ${harness.ok ? 'ok' : 'miss'}${
      state.hiddenHarnesses.has(harness.id) ? ' off' : ''
    }`
    chip.title = harness.paths.join('\n') + (harness.notes ? `\n\n${harness.notes}` : '')
    chip.append(dot(), text(harness.name), text(` ${harness.sessions}`))
    chip.querySelector('span:last-child').className = 'count'
    if (!harness.ok) {
      const why = text(harness.error || '不可读')
      why.className = 'why'
      chip.append(why)
    }
    chip.onclick = () => {
      if (state.hiddenHarnesses.has(harness.id)) state.hiddenHarnesses.delete(harness.id)
      else state.hiddenHarnesses.add(harness.id)
      renderHarnesses()
      renderSessions()
    }
    el.append(chip)
  }
}

function renderSessions() {
  const el = $('sessions')
  const visible = state.sessions.filter(
    (s) =>
      !state.hiddenHarnesses.has(s.harness) &&
      (!state.onlySuggested || s.status.handoffSuggested),
  )

  if (visible.length === 0) {
    const li = document.createElement('li')
    li.className = 'muted'
    li.textContent = state.onlySuggested ? '没有需要转接的会话。' : '没有会话。'
    el.replaceChildren(li)
    return
  }

  const items = visible.map((session) => {
    const li = document.createElement('li')
    if (session.key === state.selected) li.classList.add('sel')
    if (session.status.handoffSuggested) li.classList.add('suggest')

    const row1 = div('row1')
    const title = div('title')
    title.textContent = session.title || '(无标题)'
    title.title = session.title || ''
    const badge = span(`badge s-${session.status.state}`)
    badge.textContent = STATE_LABELS[session.status.state] || session.status.state
    row1.append(title, badge)

    const row2 = div('row2')
    const harness = span('harness')
    harness.textContent = session.engine
      ? `${session.harness}/${session.engine}`
      : session.harness
    row2.append(harness)
    if (session.status.ratio !== null && session.status.ratio !== undefined) {
      const pct = Math.round(session.status.ratio * 100)
      const meter = div('meter')
      if (pct >= 85) meter.classList.add('full')
      else if (pct >= 60) meter.classList.add('hot')
      const bar = document.createElement('i')
      bar.style.width = `${Math.min(100, pct)}%`
      meter.append(bar)
      meter.title = `${session.contextUsed} / ${session.contextLimit} tokens`
      row2.append(meter, text(`${pct}%`))
    }
    row2.append(text(ago(session.updatedAt)))
    if (session.cost) row2.append(text(`$${session.cost.toFixed(2)}`))

    li.append(row1, row2)
    li.onclick = () => select(session.key)
    return li
  })

  el.replaceChildren(...items)
}

async function select(key) {
  state.selected = key
  renderSessions()
  const el = $('detail')
  el.replaceChildren(pad('加载中…'))
  try {
    const detail = await getJson(`/api/session?key=${encodeURIComponent(key)}`)
    renderDetail(detail)
  } catch (err) {
    el.replaceChildren(pad(`无法加载: ${err.message}`))
  }
}

function renderDetail(detail) {
  const el = $('detail')
  const head = div('detail-head')
  const h2 = document.createElement('h2')
  h2.textContent = detail.title || '(无标题)'
  head.append(h2)

  const kv = div('kv')
  addKv(kv, 'harness', detail.engine ? `${detail.harness}/${detail.engine}` : detail.harness)
  addKv(kv, 'model', detail.model)
  addKv(kv, 'cwd', detail.cwd)
  addKv(kv, 'tokens', fmtTokens(detail))
  addKv(kv, 'turns', String(detail.turns.length))
  addKv(kv, 'updated', detail.updatedAt ? new Date(detail.updatedAt).toLocaleString() : null)
  head.append(kv)

  if (detail.status.reasons.length > 0) {
    const reasons = div('reasons')
    reasons.textContent = detail.status.reasons.join(' · ')
    head.append(reasons)
  }

  head.append(renderHandoffBar(detail))

  const nodes = [head]
  for (const turn of detail.turns) nodes.push(renderTurn(turn))
  if (detail.turns.length === 0) nodes.push(pad('（这个会话没有可解析的转录）'))
  el.replaceChildren(...nodes)
  el.scrollTop = 0
}

/** Target picker plus the hand-off button, and the result of the last run. */
function renderHandoffBar(detail) {
  const bar = div('handoff')
  const label = text('转接到 ')
  label.className = 'muted'

  const select = document.createElement('select')
  const ids = [...state.targets]
  // Handing back to the same harness is valid: a fresh session with room.
  if (!ids.includes(detail.harness)) ids.push(detail.harness)

  for (const target of ids) {
    const cap = state.caps[target]
    const option = document.createElement('option')
    option.value = target
    // Label the ones that need a human, so the choice is made before the
    // handoff runs, not discovered afterwards.
    option.textContent = cap && !cap.auto ? `${target}（需手动粘贴）` : `${target}（自动）`
    select.append(option)
  }

  const button = document.createElement('button')
  button.textContent = '生成交接包并注入'
  button.className = 'primary'

  // Explain the manual targets up front rather than after the fact.
  const note = div('handoff-note')
  const showNote = () => {
    const cap = state.caps[select.value]
    if (cap && !cap.auto) {
      note.textContent = `${cap.reason}。交接包会写好并复制到剪贴板，需要你在 ${select.value} 里新建会话后粘贴。`
      note.hidden = false
    } else if (cap) {
      note.textContent = `会通过 ${cap.tier} 自动新建会话并注入上下文。`
      note.hidden = false
    } else {
      note.hidden = true
    }
  }
  select.onchange = showNote

  const out = div('handoff-out')

  button.onclick = async () => {
    button.disabled = true
    out.textContent = '生成中…（有摘要器时会调用 LLM，可能需要几十秒）'
    out.className = 'handoff-out'
    try {
      const result = await runHandoff(detail.key, select.value)
      out.className = `handoff-out ${result.ok && !result.manual ? 'ok' : 'warn'}`
      out.textContent = describeHandoff(result)
    } catch (err) {
      out.className = 'handoff-out err'
      out.textContent = `失败: ${err.message}`
    } finally {
      button.disabled = false
    }
  }

  bar.append(label, select, button)
  const wrap = div('handoff-wrap')
  wrap.append(bar, note, out)
  showNote()
  return wrap
}

/**
 * Run a handoff. In the desktop shell this goes through the preload bridge,
 * which keeps the request inside the trusted main process. In a plain browser
 * it falls back to the HTTP API, so the dashboard behaves identically either way.
 */
async function runHandoff(key, target) {
  if (window.sessionbus?.handoff) return window.sessionbus.handoff(key, target)
  const res = await fetch(
    `/api/handoff?key=${encodeURIComponent(key)}&target=${encodeURIComponent(target)}`,
    { method: 'POST' },
  )
  return res.json()
}

function describeHandoff(result) {
  const lines = []
  if (result.packet) {
    lines.push(`交接包: ${result.packet.file}`)
    lines.push(result.packet.summarized ? '摘要: LLM' : '摘要: 确定性兜底（未调用 LLM）')
    for (const error of result.packet.errors || []) lines.push(`  ${error}`)
  }
  if (result.delivery) {
    const d = result.delivery
    if (d.ok && d.manual) {
      // Tier C did not start anything. Say so in the first line.
      lines.push('未自动注入：目标无法程序化新建会话。')
      lines.push(`交接包: ${d.detail}`)
    } else if (d.ok) {
      lines.push(`已注入: ${d.tier} — ${d.detail}`)
      if (d.sessionId) lines.push(`新会话: ${d.sessionId}`)
    } else {
      lines.push(`注入失败: ${d.detail}`)
    }
    if (d.nextStep) lines.push(`下一步: ${d.nextStep}`)
    for (const attempt of d.attempted || []) {
      if (!d.ok) lines.push(`  ${attempt.tier}: ${attempt.error}`)
    }
  }
  if (result.error) lines.push(`错误: ${result.error}`)
  return lines.join('\n')
}

function renderTurn(turn) {
  const wrap = div('turn')
  const head = div('turn-head')
  const role = span(`role ${turn.role}`)
  role.textContent = turn.role
  head.append(role)
  if (turn.at) head.append(text(new Date(turn.at).toLocaleString()))
  wrap.append(head)

  for (const part of turn.parts) {
    const box = div(`part ${part.kind}${part.error ? ' err' : ''}`)
    const tag = span('tag')
    tag.textContent = part.tool ? `${part.kind}:${part.tool}` : part.kind
    box.append(tag)
    const pre = document.createElement('pre')
    pre.textContent = partText(part)
    box.append(pre)
    wrap.append(box)
  }
  return wrap
}

function partText(part) {
  if (part.kind === 'tool_call') {
    try {
      return typeof part.input === 'string' ? part.input : JSON.stringify(part.input, null, 2)
    } catch {
      return String(part.input)
    }
  }
  return part.text ?? ''
}

function addKv(parent, key, value) {
  if (value === null || value === undefined || value === '') return
  const label = text(`${key} `)
  label.className = 'muted'
  const code = document.createElement('code')
  code.textContent = value
  parent.append(label, code)
}

function fmtTokens(session) {
  if (!session.contextUsed && !session.tokensTotal) return null
  const used = session.contextUsed ?? 0
  if (session.contextLimit) return `${used.toLocaleString()} / ${session.contextLimit.toLocaleString()}`
  return session.tokensTotal ? `${session.tokensTotal.toLocaleString()} total` : null
}

/* --------------------------------------------------------------- helpers */

function div(className) {
  const el = document.createElement('div')
  el.className = className
  return el
}
function span(className) {
  const el = document.createElement('span')
  el.className = className
  return el
}
function text(value) {
  return document.createTextNode(value)
}
function pad(message) {
  const el = div('muted pad')
  el.textContent = message
  return el
}
function dot() {
  return span('dot')
}

function ago(ts) {
  if (!ts) return '—'
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/* ------------------------------------------------------------------ boot */

function buildFilters() {
  const el = $('filters')
  const tag = span('tag')
  tag.textContent = '仅显示建议转接'
  tag.onclick = () => {
    state.onlySuggested = !state.onlySuggested
    tag.classList.toggle('on', state.onlySuggested)
    renderSessions()
  }
  el.append(tag)
}

$('refresh').onclick = async () => {
  await getJson('/api/refresh')
  await poll()
}

buildFilters()
poll()
setInterval(poll, POLL_MS)

/* ------------------------------------------------------- batch transfer */

/**
 * Batch transfer: choose several sessions and send each its own packet.
 *
 * Each session gets its own handoff. Merging them into one summary would throw
 * away everything that makes each session worth transferring - the packet is
 * already a compression, and compressing it again loses the detail. The server
 * enforces the same rule, so the two cannot drift.
 *
 * Two things are filtered by default, both from real data: short probe sessions,
 * and sessions that are themselves the residue of an earlier transfer. A real
 * project directory held 18 sessions of which 13 were exactly that. They stay
 * available behind a toggle rather than being deleted - hiding something the
 * user can unhide is honest; pretending it does not exist is not.
 */
const batch = {
  open: false,
  groups: [],
  selected: new Set(),
  collapsed: new Set(),
  search: '',
  source: '',
  hideNoise: true,
  hideSent: true,
  onlyExists: false,
}

async function loadCandidates() {
  const data = await getJson('/api/transfer-candidates')
  batch.groups = data.groups || []
  // A key that vanished from the data must not stay selected.
  const alive = new Set(batch.groups.flatMap((g) => g.items.map((i) => i.key)))
  for (const key of [...batch.selected]) if (!alive.has(key)) batch.selected.delete(key)
  renderBatch()
}

function visibleItems(group) {
  const needle = batch.search.trim().toLowerCase()
  return group.items.filter((item) => {
    if (batch.hideNoise && item.noise) return false
    if (batch.hideSent && item.sent) return false
    if (batch.onlyExists && !group.exists) return false
    if (batch.source && item.harness !== batch.source) return false
    if (needle) {
      const hay = `${item.title || ''} ${group.label} ${item.harness}`.toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })
}

function renderBatch() {
  const list = $('batch-groups')
  const sourceSelect = $('batch-source')

  // Source filter option list, kept in sync with what is actually present.
  const harnesses = [...new Set(batch.groups.flatMap((g) => g.harnesses))].sort()
  const current = sourceSelect.value
  if (sourceSelect.options.length - 1 !== harnesses.length) {
    sourceSelect.replaceChildren(
      Object.assign(document.createElement('option'), { value: '', textContent: '全部来源' }),
      ...harnesses.map((h) => Object.assign(document.createElement('option'), { value: h, textContent: h })),
    )
    sourceSelect.value = harnesses.includes(current) ? current : ''
  }

  const rows = []
  let shown = 0
  let hidden = 0

  for (const group of batch.groups) {
    const items = visibleItems(group)
    hidden += group.items.length - items.filter((i) => !batch.hideNoise || !i.noise).length
    if (items.length === 0) continue

    const wrap = div('group')
    const head = div('group-head')
    const collapsed = batch.collapsed.has(group.key)

    const allSelected = items.every((i) => batch.selected.has(i.key))
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = allSelected
    box.indeterminate = !allSelected && items.some((i) => batch.selected.has(i.key))
    box.onclick = (e) => {
      e.stopPropagation()
      if (box.checked) for (const i of items) batch.selected.add(i.key)
      else for (const i of items) batch.selected.delete(i.key)
      renderBatch()
    }

    const name = span('name')
    name.textContent = `${collapsed ? '▸' : '▾'} ${group.label}`
    const pathEl = span('path')
    pathEl.textContent = group.cwd || ''
    const meta = span('meta')
    meta.textContent = `${items.length} 个任务`

    head.append(box, name, pathEl)
    if (group.cwd && !group.exists) {
      const missing = span('missing')
      missing.textContent = '目录已不存在'
      head.append(missing)
    }
    head.append(meta)
    head.onclick = () => {
      if (batch.collapsed.has(group.key)) batch.collapsed.delete(group.key)
      else batch.collapsed.add(group.key)
      renderBatch()
    }
    wrap.append(head)

    if (!collapsed) {
      for (const item of items) {
        const row = div('task')
        if (item.sent) row.classList.add('sent')

        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = batch.selected.has(item.key)
        cb.onchange = () => {
          if (cb.checked) batch.selected.add(item.key)
          else batch.selected.delete(item.key)
          renderBatch()
        }

        const t = span('t')
        t.textContent = item.title || '(无标题)'
        t.title = `${item.key}\n${item.title || ''}`

        const h = span('h')
        h.textContent = item.harness
        const n = span('n')
        n.textContent = `${item.turns}轮·${ago(item.updatedAt)}`

        row.append(cb, t, h, n)
        if (item.sent) {
          const tag = span('tag sent')
          tag.textContent = `已转接→${item.sent.target}`
          tag.title = `${item.sent.at}\n${item.sent.packetFile || ''}`
          row.append(tag)
        }
        if (item.noise) {
          const tag = span('tag noise')
          tag.textContent = '疑似噪音'
          row.append(tag)
        }
        wrap.append(row)
        shown += 1
      }
    }
    rows.push(wrap)
  }

  if (rows.length === 0) list.replaceChildren(pad('没有符合条件的人任务。'))
  else list.replaceChildren(...rows)

  $('batch-summary').textContent = `${shown} 个显示${hidden > 0 ? ` · ${hidden} 个已隐藏` : ''}`

  const count = batch.selected.size
  $('batch-count').textContent = count === 0 ? '勾选要转接的任务' : `已选 ${count} 个`
  $('batch-go').disabled = count === 0
  $('batch-go').textContent = count === 0 ? '开始转接' : `逐份转接 ${count} 个`

  const target = $('batch-target')
  if (target.options.length === 0) {
    target.replaceChildren(
      ...(state.targets.length ? state.targets : ['opencode']).map((h) =>
        Object.assign(document.createElement('option'), { value: h, textContent: h }),
      ),
    )
  }
}

async function runBatch() {
  const keys = [...batch.selected]
  if (keys.length === 0) return
  const target = $('batch-target').value
  const go = $('batch-go')
  go.disabled = true
  go.textContent = '转接中…'

  let result
  try {
    const res = await fetch('/api/handoff-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys, target, skipSent: true }),
    })
    result = await res.json()
  } catch (err) {
    result = { ok: false, error: err.message, results: [] }
  }

  renderBatchResult(result, target)
  batch.selected.clear()
  await loadCandidates()
}

/** Report every outcome. A partial success must not look like a full one. */
function renderBatchResult(result, target) {
  const el = $('batch-groups')
  const box = div('batch-result')
  const head = div('line')
  head.append(
    span(result.failed ? 'bad' : 'ok'),
    text(`转接完成：${result.sent ?? 0} 成功 · ${result.skipped ?? 0} 跳过 · ${result.failed ?? 0} 失败 → ${target}`),
  )
  box.append(head)

  for (const r of result.results || []) {
    const line = div('line')
    const tone = r.ok ? 'ok' : r.skipped ? 'skip' : 'bad'
    const label = r.ok ? '✓' : r.skipped ? '–' : '✗'
    line.append(span(tone), text(`${label} ${(r.title || r.key).slice(0, 50)}`))
    if (r.tier) line.append(text(` [${r.tier}]`))
    if (r.skipped) line.append(text(` (${r.skipped})`))
    if (r.error) line.append(text(` ${r.error}`))
    box.append(line)
  }
  el.replaceChildren(box)
}

function setBatchOpen(open) {
  batch.open = open
  $('batch').hidden = !open
  document.querySelector('main').hidden = open
  $('mode').textContent = open ? '返回面板' : '批量转接'
  if (open) loadCandidates().catch((err) => {
    $('batch-groups').replaceChildren(pad(`无法加载: ${err.message}`))
  })
}

$('mode').onclick = () => setBatchOpen(!batch.open)
$('batch-search').oninput = (e) => { batch.search = e.target.value; renderBatch() }
$('batch-source').onchange = (e) => { batch.source = e.target.value; renderBatch() }
$('batch-hide-noise').onchange = (e) => { batch.hideNoise = e.target.checked; renderBatch() }
$('batch-hide-sent').onchange = (e) => { batch.hideSent = e.target.checked; renderBatch() }
$('batch-only-exists').onchange = (e) => { batch.onlyExists = e.target.checked; renderBatch() }
$('batch-go').onclick = runBatch

// Desktop shell integration: the global hotkey raises the window and focuses
// the hand-off controls; the tray can jump straight to a session.
if (window.sessionbus?.isDesktop) {
  document.body.classList.add('desktop')

  window.sessionbus.onHotkey(() => {
    if (!state.selected) return
    const button = document.querySelector('.handoff button.primary')
    button?.focus()
  })

  window.sessionbus.onSelectSession((key) => select(key))
}
