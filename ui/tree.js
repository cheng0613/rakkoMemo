// The memory tree: project -> session -> block of turns -> the messages in it.
//
// A fourth view beside the panel, the library and batch transfer, because it answers a
// fourth question: what did this conversation actually say. The panel answers "what is
// running", the library "what exists", batch "what can be moved", and this "what was
// said, in order, all of it".
//
// Two rules from the rest of this codebase apply here and are worth stating:
//
// Nothing is summarised. The reader asked for the complete conversation; a summary in
// its place is the thing this view exists to avoid. The only omission is tool output,
// and that is a switch the reader can see and flip.
//
// Every empty answer says why. "No sessions" and "could not read" are different, and
// this project has already shipped a section whose only entry was a JSON error blob.

const tree = {
  open: false,
  projects: null,
  project: null,
  projectName: null,
  sessions: null,
  session: null,
  block: 0,
  tools: false,
  search: '',
  loading: false,
  error: null,
}

function setTreeOpen(open) {
  tree.open = open
  // Only one of the four can hold the screen.
  if (open) {
    library.open = false
    settings.open = false
    batch.open = false
  }
  syncViews()
  if (open && !tree.projects) loadTreeProjects()
}

function syncTreeViews() {
  $('tree').hidden = !tree.open
  $('tree-open').textContent = tree.open ? '返回面板' : '记忆树'
  // The browser only loses the top bar once a session is open; until then the way back
  // to the project list is the tree's own first level.
  $('tree-back').hidden = !tree.session
}

async function loadTreeProjects() {
  tree.loading = true
  tree.error = null
  renderTreeNav()
  renderTreeContent()
  try {
    const data = await getJson('/api/tree/projects')
    tree.projects = data.projects ?? []
    tree.total = data.total ?? null
  } catch (err) {
    // A failed load is not an empty list. Saying so is the difference between "there is
    // nothing" and "I could not look".
    tree.error = `无法读取项目：${err.message}`
    tree.projects = null
  } finally {
    tree.loading = false
    renderTreeNav()
    renderTreeContent()
  }
}

async function loadTreeSessions(projectKey, name) {
  tree.project = projectKey
  tree.projectName = name ?? null
  tree.sessions = null
  tree.session = null
  tree.error = null
  tree.loading = true
  renderTreeNav()
  renderTreeContent()
  try {
    const data = await getJson(`/api/tree/sessions?project=${encodeURIComponent(projectKey)}`)
    tree.sessions = data.sessions ?? []
    tree.projectName = data.name ?? tree.projectName
  } catch (err) {
    tree.error = `无法读取会话：${err.message}`
  } finally {
    tree.loading = false
    renderTreeNav()
    renderTreeContent()
  }
}

async function loadTreeBlock(key, block) {
  tree.session = tree.session?.key === key ? tree.session : { key }
  tree.block = block
  tree.error = null
  tree.loading = true
  renderTreeNav()
  renderTreeContent()
  try {
    const url = `/api/tree/session?key=${encodeURIComponent(key)}&block=${block}${tree.tools ? '' : '&tools=0'}`
    const data = await getJson(url)
    tree.session = { ...tree.session, ...data, key }
  } catch (err) {
    tree.error = `无法读取这一块：${err.message}`
  } finally {
    tree.loading = false
    renderTreeNav()
    renderTreeContent()
  }
}

/** The left column: projects, or one project's sessions, or one session's blocks. */
function renderTreeNav() {
  const nav = $('tree-nav')
  const rows = []

  const crumb = []
  if (tree.project) crumb.push(tree.projectName ?? tree.project)
  if (tree.session?.key) crumb.push(tree.session.session?.title ?? tree.session.key)
  $('tree-crumb').textContent = crumb.join(' › ')

  if (tree.loading && !tree.projects && !tree.sessions) {
    nav.replaceChildren(pad('读取中…'))
    return
  }
  if (tree.error) {
    nav.replaceChildren(pad(tree.error))
    return
  }

  // Level 3: the blocks of the open session. Reached by opening a session, so it
  // replaces the session list rather than nesting three deep in a narrow column.
  if (tree.session?.counts || tree.session?.blocks) {
    const count = tree.session.blocks ?? 0
    const range = tree.session.block
    for (let i = 0; i < count; i++) {
      const row = document.createElement('button')
      row.type = 'button'
      row.className = `tree-row block${i === tree.block ? ' on' : ''}`
      const from = i * 50 + 1
      const to = Math.min(from + 49, Number.MAX_SAFE_INTEGER)
      row.textContent = range && i === tree.block ? `第 ${range.from}–${range.to} 轮` : `第 ${from}–${to} 轮`
      row.onclick = () => loadTreeBlock(tree.session.key, i)
      rows.push(row)
    }
    nav.replaceChildren(...(rows.length ? rows : [pad('这个会话没有轮次')]))
    return
  }

  // Level 2: one project's sessions.
  if (tree.project) {
    if (!tree.sessions) {
      nav.replaceChildren(pad('读取中…'))
      return
    }
    if (tree.sessions.length === 0) {
      nav.replaceChildren(pad('这个项目没有会话'))
      return
    }
    const q = tree.search.trim().toLowerCase()
    for (const s of tree.sessions) {
      if (q && !`${s.title ?? ''} ${s.harness} ${s.key}`.toLowerCase().includes(q)) continue
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'tree-row session'
      const title = document.createElement('span')
      title.className = 'tree-title'
      title.textContent = s.title || s.key
      const meta = document.createElement('span')
      meta.className = 'muted tree-meta'
      // Turns and blocks, not a summary: these are counted, so they cannot be wrong the
      // way a description can.
      meta.textContent = `${s.harness} · ${s.turns} 轮 · ${s.blocks} 块`
      row.append(title, meta)
      row.onclick = () => loadTreeBlock(s.key, 0)
      rows.push(row)
    }
    nav.replaceChildren(...(rows.length ? rows : [pad('没有匹配的会话')]))
    return
  }

  // Level 1: projects.
  if (!tree.projects) {
    nav.replaceChildren(pad(tree.loading ? '读取中…' : '还没有加载'))
    return
  }
  const q = tree.search.trim().toLowerCase()
  for (const p of tree.projects) {
    if (q && !`${p.name} ${p.key}`.toLowerCase().includes(q)) continue
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'tree-row project'
    const title = document.createElement('span')
    title.className = 'tree-title'
    title.textContent = p.name
    const meta = document.createElement('span')
    meta.className = 'muted tree-meta'
    meta.textContent = `${p.sessions} 会话 · ${p.turns} 轮`
    row.append(title, meta)
    row.onclick = () => loadTreeSessions(p.key, p.name)
    rows.push(row)
  }
  nav.replaceChildren(...(rows.length ? rows : [pad(tree.projects.length ? '没有匹配的项目' : '没有任何项目')]))
}

/** The right column: the messages of the open block, or a hint about what to do. */
function renderTreeContent() {
  const box = $('tree-content')

  if (tree.error) {
    box.replaceChildren(pad(tree.error))
    return
  }
  if (tree.loading && tree.session?.key && !tree.session.messages) {
    box.replaceChildren(pad('读取这一块…'))
    return
  }

  const s = tree.session
  if (!s?.messages) {
    box.replaceChildren(
      pad('选一个项目，再选一个会话。原文按 50 轮一块载入。'),
    )
    return
  }

  const head = div('tree-head')
  const h = document.createElement('h2')
  h.textContent = s.session?.title || s.session?.key || '会话'
  const meta = div('muted tree-head-meta')
  // Read against declared, because they are not always equal and the difference is real:
  // the largest session on this machine declares 13,141 turns and 13,088 are readable.
  const declared = s.session?.turnsDeclared ?? 0
  const read = s.session?.turnsRead ?? 0
  meta.textContent = [
    s.session?.harness,
    declared === read ? `${read} 轮` : `读到 ${read} 轮（声明 ${declared}）`,
    s.block ? `本块 ${s.block.from ?? '—'}–${s.block.to ?? '—'}` : '',
    s.counts ? `${s.counts.messages} 条消息${s.counts.tools ? `，其中 ${s.counts.tools} 条工具` : ''}` : '',
    tree.tools ? '' : '（工具输出已隐藏）',
  ]
    .filter(Boolean)
    .join(' · ')
  head.append(h, meta)

  const list = div('tree-messages')
  for (const m of s.messages) {
    const row = div(`tree-msg kind-${m.kind}`)
    const label = span('tree-msg-role')
    label.textContent = m.tool ? `${m.role} · ${m.tool}` : m.role ?? m.kind
    row.append(label)
    const body = document.createElement('pre')
    body.className = 'tree-msg-text'
    body.textContent = m.text ?? ''
    row.append(body)
    if (m.error) row.classList.add('bad')
    list.append(row)
  }
  if (s.messages.length === 0) {
    list.append(pad('这一块没有消息。'))
  }

  box.replaceChildren(head, list)
}

$('tree-open').onclick = () => setTreeOpen(!tree.open)
$('tree-search').oninput = (e) => {
  tree.search = e.target.value
  renderTreeNav()
}
$('tree-tools').onchange = (e) => {
  tree.tools = e.target.checked
  // Re-fetch rather than filter locally: the server decides what a block contains, and
  // two filters would drift.
  if (tree.session?.key) loadTreeBlock(tree.session.key, tree.block)
}
$('tree-back').onclick = () => {
  tree.session = null
  renderTreeNav()
  renderTreeContent()
}
