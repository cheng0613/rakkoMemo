// Dashboard client. Polls the read-only API; renders sessions and transcripts.

import { renderMarkdown } from './markdown.js'
import { markTurns } from './transcript.js'
import { classifySources, emptyCase } from './empty-state.js'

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
  // null shows everything. Set by the filter tags above the list.
  listFilter: null,
  detailView: 'transcript',
  // Layer rows already fetched, keyed by session key. The detail view is
  // re-rendered on every view toggle, and a layer snapshot does not change
  // between those - refetching it would be a request per click.
  stageRows: new Map(),
  // What the user picked to send. Lives in state because it is added from the
  // transcript and from the map, which are different renderers.
  tray: [],
  trayOpen: false,
  // Whether the settings view holds the screen. Declared with the rest of the
  // view state because `syncViews` reads it, and a `const` further down would be
  // in the temporal dead zone when the first view opens.
  settings: { open: false },
  // False until the first /api/health response arrives. An empty `harnesses` before
  // that means "not loaded", and the empty screen must not read it as "this install
  // has no manifests".
  healthLoaded: false,
  // Grouping. Two levels, and the list shows whichever is current.
  //
  // 580 sessions over 97 projects is not a list to scan; it is a list to narrow. The
  // first level names the projects - session count, turn total, how long ago - and
  // reading it opens nothing, so it costs nothing (measured 0ms for all 580). The
  // second level is one project's sessions, which is where a transcript gets read
  // for a status and where the cost lives.
  projects: [],
  projectsLoadedAt: null,
  // What the wiki page says about each project, keyed by the same key the project
  // list groups by. Loaded with the project list because it is a few small files,
  // and a row that only says "21 个会话" makes the reader open it to find out what
  // the project is even about.
  pages: new Map(),
  // The open project's page, as parsed by /api/project. Null until it arrives, and
  // null for a project with no page - which the screen says rather than showing an
  // empty page.
  projectPage: null,
  projectPageKey: null,
  projectPageError: null,
  // null shows the project list; a project key shows that project's sessions.
  openProject: null,
  // Sessions of the open project, with the total so the list can say "50 of 84"
  // rather than implying the project ends at the page.
  projectSessions: [],
  projectTotal: 0,
  // Folding state per group, remembered across re-renders so a reader who opened the
  // empty sessions does not have to open them again on the next poll.
  folds: new Set(),
}

const $ = (id) => document.getElementById(id)

async function getJson(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status} ${url}`)
  return res.json()
}

/**
 * Fill in statuses after the list is already on screen.
 *
 * Status needs each session's last few turns, which is 1.8 s for one project of 84
 * sessions - so it does not travel with the list. The rows appear first and gain
 * their badge a moment later.
 *
 * Two rules keep this honest:
 *
 *   - a row with no status is drawn without a badge. It is not drawn as 空闲.
 *     "We have not looked yet" and "nothing is happening" are different claims, and
 *     only one of them is true at that moment.
 *   - a status is only accepted if the session has not moved since the request. A
 *     reply that arrives after the session changed describes a conversation that no
 *     longer exists, and putting it on screen would be worse than leaving it blank.
 */
async function fillStatuses(sessions) {
  const pending = sessions.filter((s) => !s.status).map((s) => s.key)
  if (pending.length === 0) return
  const asked = pending.slice(0, 60)
  try {
    const data = await getJson(`/api/session-status?keys=${encodeURIComponent(asked.join(','))}`)
    const statuses = data.statuses || {}
    let changed = false
    // Both lists: the flat poll list and the open project's page. A session can be in
    // either - the same object is not shared, so each has to be filled.
    for (const session of [...state.sessions, ...state.projectSessions]) {
      const status = statuses[session.key]
      if (!status) continue
      // Only if the row is still showing the same session state it was asked about.
      if (state.statusAskedAt?.[session.key] !== session.updatedAt) continue
      if (session.status) continue
      session.status = status
      changed = true
    }
    if (changed) {
      // Repaint whichever list is showing. Calling `renderSessions` while the project
      // list is up is what replaced 97 projects with a column of sessions.
      if (state.openProject !== null) renderSessions()
      // The welcome pane counts unanswered sessions, so it changes when a status
      // arrives even though no session did.
      renderWelcome()
    }
  } catch {
    // A failed status fill leaves rows without badges, which the renderer already
    // handles. It must not replace the list with an error.
  }
}

async function poll() {
  try {
    const [health, data] = await Promise.all([getJson('/api/health'), getJson('/api/sessions')])
    // Compared before assignment: `sessionsChanged` needs the previous list, and
    // reading it after `state.sessions` is overwritten would compare the new list
    // with itself and always answer "unchanged".
    const changed = sessionsChanged(data.sessions)

    // The layer row is a snapshot, and a poll can change what is true about it:
    // an archive is written, a transfer recorded. Expiring the whole cache on
    // each poll would make the row refetch every 4 seconds for no reason, so
    // only sessions whose record actually changed are dropped.
    const previous = new Map((state.sessions || []).map((s) => [`${s.harness}:${s.id}`, s.updatedAt]))
    state.harnesses = health.harnesses
    state.healthLoaded = true
    state.sessions = data.sessions
    state.caps = health.targets || {}
    // Indexed once rather than scanning the whole session list per cached key:
    // a few hundred sessions times a few cached rows is already noticeable, and
    // this runs on every poll.
    const nowUpdated = new Map(state.sessions.map((s) => [`${s.harness}:${s.id}`, s.updatedAt]))
    for (const key of [...state.stageRows.keys()]) {
      if (!nowUpdated.has(key) || nowUpdated.get(key) !== previous.get(key)) state.stageRows.delete(key)
    }
    // Any readable harness is a valid target; tier C covers the ones with no
    // programmatic entry point.
    //
    // Order by what the choice costs the user, not by scan order: a target that
    // injects on its own is the reason this button exists, and leaving them mixed
    // in with ones that require a paste meant the cheapest path was the hardest
    // to find. Targets whose capability is unknown stay in the list - they are
    // still valid - but they sort after the ones we can describe.
    state.targets = health.harnesses
      .filter((h) => h.ok)
      .map((h) => h.id)
      .sort((a, b) => rankTarget(a) - rankTarget(b) || a.localeCompare(b))
    $('scan').textContent = `扫描于 ${new Date(data.lastScanAt).toLocaleTimeString()}`
    // The settings button carries the failure count now that the source rows live
    // inside it. Without this, a harness that stopped parsing would be invisible
    // unless someone opened the screen - which is the last thing a healthy-looking
    // header should be able to hide.
    const bad = health.harnesses.filter((h) => !h.ok).length
    const settingsButton = $('settings-open')
    settingsButton.textContent = bad > 0 ? `设置 · ${bad} 个来源读不到` : '设置'
    settingsButton.classList.toggle('warn', bad > 0)
    settingsButton.title = bad > 0
      ? `${bad} 个来源不可读：${health.harnesses.filter((h) => !h.ok).map((h) => h.id).join(', ')}`
      : '来源、目标能力、模型与存储'
    // Rebuilding the list means re-creating ~5700 DOM nodes and letting the
    // browser lay them out again. On a quiet machine the sessions do not change
    // between polls, so most of that work produced an identical result - it was
    // the difference between a responsive panel and a visibly stuttering one.
    // The welcome pane counts from the same list, so it refreshes with it. It is
    // cheap - three filters over an array already in memory - and leaving it stale
    // would make the right pane disagree with the left one beside it.
    if (changed) {
      // Only repaint the list that is actually on screen. `renderSessions` draws the
      // flat list, so calling it while the project list is showing replaced the
      // projects with sessions - which is what the first screenshot of this change
      // showed: "按项目 · 0 个" above a column of sessions.
      if (state.openProject !== null) renderSessions()
      renderWelcome()
      // The grouping is derived from the same scan, so it moves when the sessions do.
      // Not on a timer of its own: that would be a second opinion about the same
      // facts, and the two would disagree between polls.
      loadProjects()
    }
    // Recorded before asking, so `fillStatuses` can drop an answer that arrives
    // after the session moved.
    state.statusAskedAt = {
      ...(state.statusAskedAt || {}),
      ...Object.fromEntries([...data.sessions, ...state.projectSessions].map((s) => [s.key, s.updatedAt])),
    }
    fillStatuses(data.sessions)
    // Client discovery is slower than the session poll, so it is fetched
    // separately and its failure must not break the dashboard.
  } catch (err) {
    $('scan').textContent = `错误: ${err.message}`
  }
}

/**
 * Running agent clients, including ones rakko-memo cannot read.
 *
 * A client that is listening but has no manifest is the most useful thing this
 * panel can show: it is an agent whose sessions are invisible to us.
 */
/**
 * Did anything the list actually shows change since the last render?
 *
 * Compares a cheap fingerprint per session rather than the objects themselves:
 * the poll builds fresh objects every time, so identity comparison would always
 * report a change and defeat the purpose.
 *
 * Only the fields `renderSessions` reads are fingerprinted. Including anything
 * else (cost, tokens, a timestamp that ticks) would make this return true on
 * every poll and the skip would never happen.
 */
function sessionsChanged(next) {
  const previous = state.sessions || []
  if (previous.length !== next.length) return true
  for (let i = 0; i < next.length; i += 1) {
    const a = previous[i]
    const b = next[i]
    if (!a) return true
    if (a.key !== b.key) return true
    if (a.title !== b.title) return true
    // A status arriving is a change: the row grows a badge where it had none.
    if (Boolean(a.status) !== Boolean(b.status)) return true
    if (a.status?.state !== b.status?.state) return true
    if (a.status?.ratio !== b.status?.ratio) return true
    if (a.status?.handoffSuggested !== b.status?.handoffSuggested) return true
    // The badge shows this instead of the state, so a change to it must re-render
    // even when the state itself has not moved.
    if (a.status?.unanswered !== b.status?.unanswered) return true
    if (a.status?.interrupted !== b.status?.interrupted) return true
    // The turn count is shown only for a duplicated title, but it is still read by
    // the row, so a session that grew must repaint even when nothing else moved.
    if (a.turnCount !== b.turnCount) return true
    if (a.updatedAt !== b.updatedAt) return true
  }
  return false
}

/**
 * The project list - the first thing on the left.
 *
 * Deliberately not a session list. 580 rows cannot be scanned, and the largest group
 * on this machine is the one with no project at all, so a flat list buries the
 * projects a reader recognises under rows they cannot name.
 *
 * Every number here comes from `/api/projects`, which aggregates objects already in
 * memory: no transcript is opened and no model is called, so opening the app costs a
 * request and nothing else.
 *
 * `state` decides the label, and it is named by the server rather than inferred here:
 * a project of 84 sessions holding 0 turns invites a reader in and then has nothing,
 * so it says 空 rather than "84 个会话".
 */
function renderProjects() {
  const el = $('sessions')
  el.replaceChildren()
  const projects = state.projects || []

  if (projects.length === 0) {
    const li = document.createElement('li')
    li.className = 'muted'
    li.textContent = state.projectsLoadedAt ? '没有项目。' : '正在读取项目…'
    el.append(li)
    return
  }

  // Sessions with no working directory are their own group and sort last: it is a
  // real group of 43, but it is not a project anyone recognises, so it should not
  // sit above `css-pilot-course-review`.
  const ordered = [
    ...projects.filter((p) => p.key !== 'unknown'),
    ...projects.filter((p) => p.key === 'unknown'),
  ]

  for (const project of ordered) {
    const li = document.createElement('li')
    li.className = 'project'
    if (project.key === state.openProject) li.classList.add('sel')

    const row1 = div('row1')
    const name = div('title')
    name.textContent = project.name
    name.title = project.key
    row1.append(name)

    // The state is the label, because it is the thing a reader needs: 84 sessions
    // with nothing in them and 84 with 20,252 turns look identical by count.
    if (project.state === 'empty') {
      const tag = span('badge s-idle')
      tag.textContent = '空'
      tag.title = '这个项目的会话都没有消息'
      row1.append(tag)
    } else if (project.state === 'mixed' && project.empty > 0) {
      const tag = span('badge s-idle')
      tag.textContent = `${project.empty} 个空`
      tag.title = '组内有一部分会话没有消息，展开后可以折叠'
      row1.append(tag)
    }
    li.append(row1)

    // What the wiki page says about it, when there is one. Counts come from the page
    // file, so they are what the page says rather than a second opinion.
    const page = state.pages.get(project.key)
    if (page) {
      const now = div('project-now')
      // Rendered, not set as text: the page writes `code` and **bold**, and a row
      // showing literal asterisks reads as broken rather than as a quotation.
      inlineMarkdown(now, page.next ?? '页面没有记下未完成的事')
      li.append(now)
    }

    const row2 = div('row2')
    const meta = span('harness')
    meta.textContent = `${project.sessions} 个会话`
    row2.append(meta)
    if (project.turns > 0) row2.append(text(`${project.turns.toLocaleString()} 轮`))
    if (project.ageDays !== null) {
      row2.append(text(project.ageDays === 0 ? '今天' : `${project.ageDays} 天前`))
    }
    if (page) {
      const open = span('chip open')
      open.textContent = `${page.open} 项未完成`
      open.title = '来自该项目的 wiki 页面'
      row2.append(open)
      const dec = span('chip')
      dec.textContent = `${page.decisions} 条决策`
      row2.append(dec)
      if (page.cwdMissing) {
        const gone = span('chip gone')
        gone.textContent = '目录已不存在'
        row2.append(gone)
      }
    } else if (state.projectsLoadedAt) {
      // Said rather than left blank: a project with no page is one nothing has been
      // handed off from, which is a different thing from a project with nothing open.
      const none = span('chip')
      none.textContent = '还没有项目页'
      none.title = '把它的会话交给一个 Agent 之后，这里会出现项目页'
      row2.append(none)
    }
    li.append(row2)

    li.onclick = () => openProject(project.key)
    el.append(li)
  }
}

/**
 * Open one project: fetch its sessions and show them.
 *
 * The fetch is what reads transcripts - for statuses - so it is per project and
 * bounded by a page. 84 sessions of one project take 1.7s of status work; a page of
 * 50 costs a third of that, and the rest arrives when the reader asks for it.
 */
async function openProject(key) {
  state.openProject = key
  // Opening a project shows the project, not whatever session was open before: the
  // reader asked "where does this project stand", and a stale transcript on the right
  // would answer a different question.
  state.selected = null
  state.projectSessions = []
  state.projectTotal = 0
  state.listFilter = null
  state.projectPage = null
  state.projectPageError = null
  state.projectPageKey = key
  renderProjects()
  buildFilters()
  const li = document.createElement('li')
  li.className = 'muted'
  li.textContent = '正在读取会话…'
  $('sessions').replaceChildren(li)
  // The project page is what the right-hand pane shows while the list loads, so it
  // starts now rather than after the sessions: it is one small file.
  loadProjectPage(key)
  renderProjectPage()

  try {
    const data = await getJson(`/api/sessions?cwd=${encodeURIComponent(key)}&limit=50`)
    state.projectSessions = data.sessions || []
    state.projectTotal = data.total ?? state.projectSessions.length
    renderSessions()
    fillStatuses(state.projectSessions)
  } catch (err) {
    const failed = document.createElement('li')
    failed.className = 'muted'
    failed.textContent = `读不到这个项目: ${err.message}`
    $('sessions').replaceChildren(failed)
  }
}

/**
 * Fetch the next page of the open project.
 *
 * Appended rather than replaced: the reader scrolled to the bottom to get here, and
 * putting them back at the top of a list they had already read would lose their
 * place. Statuses for the new rows arrive separately, as they do for the first page.
 */
async function loadMoreSessions() {
  if (state.openProject === null) return
  if (state.loadingMore) return
  state.loadingMore = true
  try {
    const offset = state.projectSessions.length
    const data = await getJson(
      `/api/sessions?cwd=${encodeURIComponent(state.openProject)}&limit=50&offset=${offset}`,
    )
    const added = data.sessions || []
    // The server may return nothing if the project shrank between requests; appending
    // an empty array is harmless and the button will stop being drawn.
    state.projectSessions = [...state.projectSessions, ...added]
    state.projectTotal = data.total ?? state.projectTotal
    renderSessions()
    fillStatuses(added)
  } catch {
    // Leave the button in place so the reader can try again, and say so in the bar
    // rather than replacing the list they are reading.
    $('scan').textContent = '载入更多失败'
  } finally {
    state.loadingMore = false
  }
}

/** Back to the project list. */
function closeProject() {
  state.openProject = null
  state.projectSessions = []
  state.projectTotal = 0
  state.listFilter = null
  state.projectPage = null
  state.projectPageKey = null
  state.projectPageError = null
  renderProjects()
  buildFilters()
  // The right pane held the project page; going back a level puts the project list's
  // own summary back rather than leaving another project's page on screen.
  renderWelcome()
}

/**
 * Load the project list.
 *
 * Separate from `poll` because it does not change every four seconds: the grouping is
 * derived from the same scan, so it refreshes when the sessions do and not on a timer
 * of its own.
 */
async function loadProjects() {
  try {
    const data = await getJson('/api/projects')
    const had = (state.projects || []).length
    state.projects = data.projects || []
    state.pages = new Map((data.pages || []).map((p) => [p.key, p]))
    state.projectsLoadedAt = Date.now()
    if (state.openProject === null) {
      renderProjects()
      // The bar states how many projects there are, so it has to be redrawn when that
      // number arrives - otherwise it says "按项目 · 0 个" above 97 of them.
      if (had !== state.projects.length) buildFilters()
    }
  } catch {
    state.projects = []
    renderProjects()
  }
}

/**
 * Read one project's wiki page.
 *
 * Three outcomes are kept apart, because they mean different things and one
 * "unavailable" would hide which: the page exists and is shown; no page has been
 * written for this project yet; or the request failed.
 */
async function loadProjectPage(key) {
  const asked = key
  try {
    const { page } = await getJson(`/api/project?cwd=${encodeURIComponent(key)}`)
    // The reader may have opened another project while this was in flight.
    if (state.projectPageKey !== asked) return
    state.projectPage = page
    state.projectPageError = null
  } catch (err) {
    if (state.projectPageKey !== asked) return
    state.projectPage = null
    state.projectPageError = /^404/.test(String(err.message)) ? 'none' : String(err.message)
  }
  // Only repaint the pane if it is still showing the project rather than a session
  // the reader opened in the meantime.
  if (!state.selected) renderProjectPage()
}

function renderSessions() {
  const el = $('sessions')
  const now = Date.now()
  // The list is split by age rather than ranked by "needs attention", because the
  // data has no such rank: the newest unanswered session was five days old and the
  // newest suggested handoff was eleven. What the data does have is a small recent
  // set (12 sessions in a week) and a large archive (450 older than a month).
  const passes = (s) => {
    switch (state.listFilter) {
      case 'recent':
        return s.updatedAt && now - s.updatedAt < RECENT_MS
      case 'unanswered':
        return Boolean(s.status?.unanswered) && !s.status?.interrupted
      case 'archive':
        return s.updatedAt && now - s.updatedAt >= ARCHIVE_MS
      default:
        return true
    }
  }
  // Two sources, one renderer. An open project has its own paged list; otherwise the
  // flat list from the poll.
  const source = state.openProject !== null ? state.projectSessions : state.sessions
  const visible = source.filter((s) => !state.hiddenHarnesses.has(s.harness) && passes(s))

  if (visible.length === 0) {
    const li = document.createElement('li')
    li.className = 'muted'
    // Say what was searched rather than only that nothing was found: "没有会话" in
    // the recent filter means something different from the same words in archive.
    li.textContent =
      state.listFilter === 'recent'
        ? '最近一周没有会话。'
        : state.listFilter === 'unanswered'
          ? '没有没回复的会话。'
          : state.listFilter === 'archive'
            ? '没有一个月以上的归档。'
            : '没有会话。'
    el.replaceChildren(li)
    return
  }

  // Folding, before anything is built.
  //
  // On this machine 96 sessions have no messages and 159 have under five turns. In a
  // project of 84, most of which are probes, that is the difference between a list
  // that fits on a screen and one that does not. They are folded, not dropped: the
  // count is shown and one click expands it, because a row that silently vanishes is
  // a row the reader cannot account for.
  const empty = visible.filter((s) => !s.turnCount)
  const short = visible.filter((s) => s.turnCount > 0 && s.turnCount < 5)
  const rest = visible.filter((s) => s.turnCount >= 5)
  const shown = [...(state.folds.has('empty') ? [] : empty), ...(state.folds.has('short') ? [] : short), ...rest]

  // Which titles repeat, so a row can show what distinguishes it.
  //
  // On this machine four sessions are all called `rakkoMemo`, and the row showed
  // only `27s / 6m / 1h / 1p` - times, which are the least useful difference between
  // two sessions of the same project. Turn counts differ by an order of magnitude
  // (400 turns versus 2), so they are shown when the title alone is ambiguous.
  const titleCounts = new Map()
  for (const session of shown) titleCounts.set(session.title, (titleCounts.get(session.title) || 0) + 1)

  const items = shown.map((session) => {
    const li = document.createElement('li')
    if (session.key === state.selected) li.classList.add('sel')
    if (session.status?.handoffSuggested) li.classList.add('suggest')

    const row1 = div('row1')
    const title = div('title')
    // A session whose own title is machine text is shown by its project instead.
    // The marker matters: without it the list implies the harness named this
    // session, when in fact there was no name to show and this is the folder it
    // ran in. The full raw title stays in the tooltip rather than being thrown
    // away, so the original is still recoverable from the list itself.
    title.textContent = session.title || '(无标题)'
    if (session.titleIsFallback) {
      title.classList.add('fallback')
      const note = span('title-note')
      note.textContent = '无标题'
      note.title = session.titleRaw || ''
      title.append(note)
    }
    title.title = session.titleIsFallback
      ? `${session.title}\n原始标题: ${session.titleRaw || '(空)'}`
      : session.title || ''
    // A preview, when the harness stored one, as a second line under the title.
    //
    // Not a replacement for the title: the title is what the user called the session,
    // the preview is how it ended. Four sessions here are titled `rakkoMemo` and three
    // `新项目实施方案决策群`, and the preview is what tells them apart -
    // `核实完了：我们所有 harness 数据库都是只读打开的` is a subject, `rakkoMemo` is not.
    //
    // Only when the harness stored one. Deriving it from the transcript was tried and
    // measured: 17 usable lines of 49, against 45 of 47 from the stored field. A
    // fragment is worse than nothing because it reads as a description.
    const previewLine = session.preview
      ? (() => {
          const line = div('preview')
          line.textContent = session.preview
          // `reply` means the agent wrote it, `user` means it is the last thing the
          // user asked. Worth saying, because one answers "what came of this" and the
          // other "what was I asking".
          line.title = session.previewSource === 'user' ? `最后一句你说的话：${session.preview}` : `最后一条回复：${session.preview}`
          return line
        })()
      : null

    // No status yet means no badge, not a guess.
    //
    // The list is rendered before statuses arrive - that is what keeps it at 2ms
    // instead of 1.8 s. A row awaiting its status is drawn without a badge rather
    // than with 空闲: "not looked at yet" and "nothing happening" are different
    // claims, and only one of them is true at that moment.
    const badge = session.status ? span(`badge s-${session.status.state}`) : null
    // "空闲" and "中断" both hide the thing that matters, which is whether the
    // last thing you said ever got an answer. The state is about the harness; this
    // is about the conversation. A session that stopped mid-work reads as idle
    // otherwise, which is how 87 of them went unnoticed.
    if (badge) {
      if (session.status.unanswered) {
        badge.textContent = session.status.interrupted ? '你停的' : '没回复'
        badge.classList.add('unanswered')
        badge.title = session.status.interrupted
          ? '你按了停止，不算未完成'
          : '会话最后一句是你说的话，没有被回答'
      } else {
        badge.textContent = STATE_LABELS[session.status.state] || session.status.state
      }
    }
    if (badge) row1.append(title, badge)
    else row1.append(title)

    const row2 = div('row2')
    const harness = span('harness')
    harness.textContent = session.engine
      ? `${session.harness}/${session.engine}`
      : session.harness
    row2.append(harness)
    if (session.status?.ratio !== null && session.status?.ratio !== undefined) {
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
    // Only when the title is shared: otherwise the turn count is noise next to a
    // title that already says which session this is.
    if ((titleCounts.get(session.title) || 0) > 1 && session.turnCount) {
      row2.append(text(`${session.turnCount} 轮`))
    }
    row2.append(text(ago(session.updatedAt)))
    if (session.cost) row2.append(text(`$${session.cost.toFixed(2)}`))

    // A Save button on the row itself.
    //
    // The MCP tool exists and works, but it needs the agent to decide to call it. In
    // practice that means a session is kept only when an agent happens to think of it,
    // and the user's own judgement - "this one is worth not losing" - has no way in.
    // This is that way: one click, no agent involved, the transcript on disk.
    //
    // Shown only once the status is known, because the button and the status share the
    // second line and a row without a status already has less to say. A saved session
    // shows what it is, so the button cannot be pressed twice without knowing.
    if (session.status) {
      if (session.kept) {
        const kept = span('kept-tag')
        kept.textContent = '已保存'
        kept.title = '原文已存进 rakko-memo，其他 Agent 读不到'
        row2.append(kept)
      } else {
        const save = document.createElement('button')
        save.className = 'row-save'
        save.textContent = '保存'
        save.title = '把原文存进 rakko-memo。不会让其他 Agent 读到。'
        save.onclick = (event) => {
          // The row's own click opens the session; saving must not do both.
          event.stopPropagation()
          saveSession(session, save)
        }
        row2.append(save)
      }
    }

    // Title, then what it came to, then the metadata. The preview sits between so the
    // eye reads "what is this / how did it go / when" in one pass.
    if (previewLine) li.append(row1, previewLine, row2)
    else li.append(row1, row2)
    li.onclick = () => select(session.key)
    return li
  })

  const foldRow = (count, label, key) => {
    const li = document.createElement('li')
    li.className = 'fold'
    const btn = document.createElement('button')
    btn.textContent = state.folds.has(key) ? `收起 ${count} 个${label}` : `${count} 个${label} · 展开`
    btn.onclick = () => {
      if (state.folds.has(key)) state.folds.delete(key)
      else state.folds.add(key)
      renderSessions()
    }
    li.append(btn)
    return li
  }

  const head = []
  if (empty.length > 0) head.push(foldRow(empty.length, '空会话（没有消息）', 'empty'))
  if (short.length > 0) head.push(foldRow(short.length, '短会话（少于 5 轮）', 'short'))
  // "50 of 84", and a way to get the rest.
  //
  // A page of 50 costs 336ms of status work; the whole project costs 1.7s. So the
  // first page arrives quickly and the rest is fetched when asked for - which also
  // means a reader who never scrolls past the first page never pays for it.
  if (state.openProject !== null && state.projectTotal > shown.length) {
    const more = document.createElement('li')
    more.className = 'fold'
    const btn = document.createElement('button')
    btn.textContent = `已显示 ${shown.length} / ${state.projectTotal} 个 · 载入更多`
    btn.onclick = () => loadMoreSessions()
    more.append(btn)
    head.push(more)
  }

  el.replaceChildren(...head, ...items)
}

/**
 * One decision or pending item, with the provenance the page wrote for it.
 *
 * The provenance is rendered as a coordinate the reader can act on - `cindy:0c26… ·
 * 第 247 轮` - because "第 5 段" cannot be looked up: `relay_archive` takes a turn,
 * not a segment. When the page only names a segment, that is what is shown, and the
 * tooltip says a segment is not a turn.
 */
function renderItem(item, { numbered = false } = {}) {
  const li = document.createElement('li')
  const body = div('item-t')
  inlineMarkdown(body, item.text)
  li.append(body)
  const prov = []
  if (item.session) prov.push(item.session)
  if (item.turn !== null && item.turn !== undefined) prov.push(`第 ${item.turn} 轮`)
  else if (item.block) prov.push(`第 ${item.block} 段`)
  if (item.at) prov.push(new Date(item.at).toLocaleDateString('zh-CN'))
  if (prov.length > 0) {
    const where = span('prov')
    where.textContent = prov.join(' · ')
    if (item.turn === null && item.block) {
      where.title = '页面上写的是「第 N 段」，不是轮次；查原文要用该会话的分段目录换算'
    }
    li.append(where)
  }
  if (numbered) li.classList.add('todo-item')
  return li
}

/** `code` and **bold** only - the same grammar the page renderer uses. */
function inlineMarkdown(parent, raw) {
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)/g
  let last = 0
  let match
  while ((match = pattern.exec(String(raw)))) {
    if (match.index > last) parent.append(text(String(raw).slice(last, match.index)))
    if (match[1]) {
      const code = document.createElement('code')
      code.textContent = match[1].slice(1, -1)
      parent.append(code)
    } else {
      const strong = document.createElement('strong')
      strong.textContent = match[2].slice(2, -2)
      parent.append(strong)
    }
    last = match.index + match[0].length
  }
  if (last < String(raw).length) parent.append(text(String(raw).slice(last)))
}

function sectionHead(title, count, action = null) {
  const head = div('sect-h')
  const h = document.createElement('h2')
  h.textContent = title
  head.append(h)
  if (count !== null) {
    const c = span('c')
    c.textContent = count
    head.append(c)
  }
  if (action) head.append(action)
  return head
}

/**
 * The project page: what this project is doing, what is open, what was decided.
 *
 * The design called it a status card, and the reason is worth keeping: this is the
 * page a reader opens to answer "where does this project stand", so it leads with
 * the open items rather than with history. A session page is a narrative and is read
 * once; this is state and is read every time.
 *
 * Every line comes from the page file. A section the page does not have says so -
 * it is not filled with a plausible sentence, which is the failure this project has
 * already paid for once.
 */
function renderProjectPage() {
  const el = $('detail')
  el.classList.remove('map-mode')
  const page = div('page')
  const project = (state.projects || []).find((p) => p.key === state.openProject)

  const crumb = div('crumb')
  const back = document.createElement('a')
  back.textContent = '项目'
  back.onclick = () => closeProject()
  crumb.append(back, text('/'), text(project?.name ?? state.openProject ?? ''))
  page.append(crumb)

  const h1 = document.createElement('h1')
  h1.textContent = project?.name ?? state.openProject ?? '项目'
  page.append(h1)

  if (state.projectPageError === 'none' || (!state.projectPage && state.projectsLoadedAt && !state.projectPageKey)) {
    const empty = div('now-card')
    const p = document.createElement('p')
    p.textContent = '这个项目还没有项目页。'
    const why = document.createElement('p')
    why.className = 'muted'
    why.textContent =
      '项目页在会话被交给一个 Agent 时生成：归档原文、压缩、写成 wiki 页并合并到项目。没有交接过，就没有项目页。'
    empty.append(p, why)
    page.append(empty)
    el.replaceChildren(page)
    return
  }
  if (state.projectPageError) {
    page.append(pad(`读不到项目页: ${state.projectPageError}`))
    el.replaceChildren(page)
    return
  }
  if (!state.projectPage) {
    el.replaceChildren(pad('读取项目页…'))
    return
  }

  const data = state.projectPage

  if (data.stale) {
    const warn = div('page-warn')
    warn.textContent = '这一页记的是会话里讨论过、定过的事，不是代码现状。具体数值一律以代码为准。'
    page.append(warn)
  }

  if (data.goal) {
    const lead = document.createElement('p')
    lead.className = 'lead'
    inlineMarkdown(lead, data.goal)
    page.append(lead)
  }

  const meta = div('meta')
  const kv = (label, value) => {
    const s = span('kv')
    const b = document.createElement('b')
    b.textContent = value
    s.append(text(`${label} `), b)
    return s
  }
  if (project) {
    if (project.ageDays !== null) meta.append(kv('最后活动', project.ageDays === 0 ? '今天' : `${project.ageDays} 天前`))
    meta.append(kv('', `${project.turns.toLocaleString()} 轮`))
    meta.append(kv('', `${project.sessions} 个会话`))
  }
  if (data.updatedAt) meta.append(kv('页面更新于', new Date(data.updatedAt).toLocaleDateString('zh-CN')))
  page.append(meta)

  // 接下来做什么 - first, because it is the question the page exists to answer.
  const open = div('sect')
  open.append(sectionHead('接下来做什么', `${data.pending.length} 项`))
  if (data.pending.length === 0) {
    open.append(pad('页面上没有记下未完成的事。'))
  } else {
    const ol = document.createElement('ol')
    ol.className = 'todo'
    for (const item of data.pending) ol.append(renderItem(item, { numbered: true }))
    open.append(ol)
  }
  page.append(open)

  const dec = div('sect')
  const toTree = document.createElement('span')
  toTree.className = 'act'
  toTree.textContent = '去记忆树挑原文 →'
  toTree.onclick = () => setTreeOpen(true)
  dec.append(sectionHead('已定决策', `${data.decisions.length} 条`, toTree))
  if (data.decisions.length === 0) {
    dec.append(pad('页面上没有记下决策。'))
  } else {
    const ul = document.createElement('ul')
    ul.className = 'dec'
    for (const item of data.decisions) ul.append(renderItem(item))
    dec.append(ul)
  }
  page.append(dec)

  if (data.ignored.length > 0) {
    const ig = div('sect')
    ig.append(sectionHead('应忽略的内容', `${data.ignored.length} 条`))
    const ul = document.createElement('ul')
    ul.className = 'dec'
    for (const item of data.ignored) ul.append(renderItem(item))
    ig.append(ul)
    page.append(ig)
  }

  // The sessions that made this page. Clicking one opens its own page, which is the
  // narrative of that one conversation.
  const tl = div('sect')
  tl.append(sectionHead('会话时间线', `${data.sessionPages.length} 个`))
  if (data.sessionPages.length === 0) {
    tl.append(pad('页面上没有列出会话页。'))
  } else {
    const ul = document.createElement('ul')
    ul.className = 'tl'
    for (const s of data.sessionPages) {
      const li = document.createElement('li')
      const t = span('t')
      t.textContent = s.title
      const r = span('r')
      r.textContent = s.turns ? `${s.turns} 轮` : s.key
      const open2 = document.createElement('button')
      open2.className = 'link'
      open2.textContent = '会话页'
      open2.onclick = () => {
        state.detailView = 'page'
        select(s.key)
      }
      li.append(t, r, open2)
      ul.append(li)
    }
    tl.append(ul)
  }
  page.append(tl)

  const foot = div('page-foot')
  foot.textContent = data.file
  page.append(foot)

  el.replaceChildren(page)
  el.scrollTop = 0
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
  if (detail.titleIsFallback) {
    h2.classList.add('fallback')
    h2.title = detail.titleRaw ? `原始标题: ${detail.titleRaw}` : ''
  }
  head.append(h2)

  const kv = div('kv')
  addKv(kv, 'harness', detail.engine ? `${detail.harness}/${detail.engine}` : detail.harness)
  addKv(kv, 'model', detail.model)
  addKv(kv, 'cwd', detail.cwd)
  addKv(kv, 'tokens', fmtTokens(detail))
  addKv(kv, 'turns', String(detail.turns.length))
  addKv(kv, 'updated', detail.updatedAt ? new Date(detail.updatedAt).toLocaleString() : null)
  // Where this session sits across archive / compression / wiki / transfer.
  // Fetched lazily and never awaited by the render: a detail view must not wait
  // on a filesystem sweep, and the row appears when it arrives.
  addStageRow(kv, detail.key || state.selected)
  head.append(kv)

  if (detail.status.reasons.length > 0) {
    const reasons = div('reasons')
    reasons.textContent = detail.status.reasons.join(' · ')
    head.append(reasons)
  }

  head.append(renderHandoffBar(detail))

  // A map answers a different question than the transcript: what is the shape of
  // this session. It is a view toggle rather than a separate screen because it
  // is about the session already selected.
  const viewBar = div('viewbar')
  // `page` is the markdown rakko-memo wrote about this session. It was generated
  // all along and never reachable from here - the only way to read the artefact
  // this tool produces was to open the folder.
  for (const [id, label] of [['transcript', '转录'], ['map', '导图'], ['page', '会话页']]) {
    const button = document.createElement('button')
    button.textContent = label
    button.className = state.detailView === id ? 'on' : ''
    button.onclick = () => {
      state.detailView = id
      renderDetail(detail)
    }
    viewBar.append(button)
  }
  head.append(viewBar)

  if (state.detailView === 'page') {
    el.classList.remove('map-mode')
    const holder = div('page-holder')
    holder.append(pad('读取会话页…'))
    el.replaceChildren(head, holder)
    loadSessionPage(detail.key || state.selected, holder)
    return
  }

  if (state.detailView === 'map') {
    // The class gives `#detail` a definite height so the SVG has something real
    // to fit into; without it markmap crops its own drawing.
    el.classList.add('map-mode')
    const holder = div('map-holder')
    holder.append(pad('加载导图…'))
    el.replaceChildren(head, holder)
    renderMap(detail.key || state.selected, holder)
    return
  }
  el.classList.remove('map-mode')

  const nodes = [head]
  // The index is the turn's position, which is what `relay_archive(around=...)`
  // takes. Passing it through is what lets a picked fragment name its turn.
  for (const m of markTurns(detail.turns)) {
    nodes.push(renderTurn(m.turn, m.index, m.folded))
  }
  if (detail.turns.length === 0) nodes.push(pad('（这个会话没有可解析的转录）'))
  el.replaceChildren(...nodes)
  el.scrollTop = 0
}


/**
 * Show the page written about this session.
 *
 * Three outcomes are kept distinct, because they mean different things and a
 * single "not available" would hide which: the page exists and is shown; the page
 * has not been written yet (no archive, no compression, so nothing to summarise);
 * or the page exists but the request failed.
 *
 * The "not written yet" case says what would write it, since the answer is a
 * handoff and that is a thing the reader can do from this screen.
 */
async function loadSessionPage(key, holder) {
  try {
    const data = await getJson(`/api/session-page?key=${encodeURIComponent(key)}`)
    const wrap = div('page-body')
    wrap.append(renderMarkdown(data.text))
    const foot = div('page-foot')
    const file = span('muted')
    file.textContent = data.file
    foot.append(file)
    wrap.append(foot)
    holder.replaceChildren(wrap)
  } catch (err) {
    if (/^404/.test(String(err.message))) {
      const empty = div('page-empty')
      const h = document.createElement('p')
      h.textContent = '这个会话还没有会话页。'
      const why = document.createElement('p')
      why.className = 'muted'
      why.textContent =
        '会话页由交接时生成：归档原文、压缩、写成 wiki 页。把它交给一个 Agent，回来这里就能看到。'
      empty.append(h, why)
      holder.replaceChildren(empty)
      return
    }
    holder.replaceChildren(pad(`读不到会话页: ${err.message}`))
  }
}

/* ------------------------------------------------------------- mind map */

/**
 * Wait until the element has a usable size.
 *
 * Not requestAnimationFrame: a hidden window never paints, so frames never fire
 * and the map would never be created at all. Polling the element's own size is
 * independent of whether anything is being drawn, and resolves as soon as layout
 * has given the element a width.
 */
function whenSized(el, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    const check = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) return resolve(true)
      if (Date.now() - started > timeoutMs) return resolve(false)
      setTimeout(check, 30)
    }
    check()
  })
}

/**
 * Draw a session as a mind map.
 *
 * Rendering is markmap, not hand-rolled SVG. The first version drew the tree
 * itself - layout, curves, folding, zoom, pan - which is several hundred lines
 * of code doing badly what a maintained library does well. Markmap is the
 * specialised tool for this: 13k stars, MIT, and it already solves the awkward
 * parts (text measurement, collision-free rows, animated folding, gestures).
 *
 * Markmap consumes Markdown, so the tree is converted to nested headings and
 * bullets. That is not a workaround: it is the format markmap is designed
 * around, and it means the same structure can be copied out as text.
 *
 * The compressed nodes carry the turn range they cover. Clicking one opens the
 * original conversation beside the map, because a summary you cannot check is a
 * claim rather than a summary.
 */
async function renderMap(key, holder) {
  let data
  try {
    data = await getJson(`/api/mindmap?key=${encodeURIComponent(key)}`)
  } catch (err) {
    holder.replaceChildren(pad(`无法加载导图: ${err.message}`))
    return
  }
  if (!data?.root) {
    holder.replaceChildren(pad('这个会话没有可生成导图的数据。'))
    return
  }

  // id → turn range, so a click can open the original without walking the tree.
  const ranges = new Map()
  // id → node, so a click can find the subtree without walking the tree per click
  // and without relying on markmap's internal path strings.
  const nodesById = new Map()
  const indexRanges = (n) => {
    if (n.id) nodesById.set(String(n.id), n)
    if (Array.isArray(n.range)) ranges.set(n.id, n.range)
    for (const c of n.children ?? []) indexRanges(c)
  }
  indexRanges(data.root)

  const drawer = div('map-drawer')
  drawer.hidden = true
  const mapBox = div('map-canvas')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'mindmap')
  mapBox.append(svg)
  // A toolbar under the canvas, the way a graph or mind-map viewer has one.
  // Centring and searching are the two things a reader actually does on a tree
  // larger than the window; zoom is included because the wheel shortcut is not
  // discoverable.
  const bar = div('map-bar')
  const mapMain = div('map-main')
  mapMain.append(mapBox, bar)
  holder.replaceChildren(mapMain, drawer)

  let Markmap
  try {
    Markmap = await import('markmap-view')
  } catch (err) {
    holder.replaceChildren(pad(`导图组件未加载: ${err.message}`))
    return
  }

  // Wait for the SVG to have a real size before markmap measures anything.
  //
  // markmap measures node text with getBoundingClientRect against the container.
  // Creating the view while the panel was still unlaid-out made every measurement
  // collapse to the fallback width, so each node's box was sized for text that
  // was never measured - and the real text then overflowed and was clipped. Two
  // frames is enough for layout to commit, and it is the difference between a
  // readable map and a row of cut-off boxes.
  await whenSized(svg)

  const mm = Markmap.Markmap.create(svg, {
    // Deep levels start folded: a real session has hundreds of leaves, and a map
    // that opens fully expanded is a wall of text rather than a shape.
    initialExpandLevel: 3,
    duration: 260,
    colorFreezeLevel: 2,
    // maxWidth is deliberately NOT set.
    //
    // It looked like a sensible way to wrap long labels, but in this version it
    // sizes the label element to maxWidth while the surrounding foreignObject
    // keeps the unwrapped width - so every node's text overflowed its own box and
    // was clipped to a sliver. Nodes read as half-drawn. The default (0, no
    // wrapping) lets the box fit the text, which is what a map wants anyway:
    // wrapping a label into two lines makes a node look like two nodes.
  })

  const markdown = treeToMarkdown(data.root, ranges)
  const { Transformer } = await import('markmap-lib')
  const transformer = new Transformer()
  const { root } = transformer.transform(markdown)
  await mm.setData(root)

  // Picking a branch: a modifier-click (or the toolbar toggle) on a node adds
  // that node and everything under it to the tray.
  //
  // A plain click is markmap's own "fold this node", which is a reading gesture
  // and must keep working - that is why picking needs a modifier rather than
  // taking over the click.
  //
  // `pickMode` is declared before the handler that reads it, and the button's own
  // handler is attached after `bar.replaceChildren` below, because the button
  // does not exist yet at this point.
  let pickMode = false
  // Registered in the capture phase, so it runs before markmap's own click
  // handling and before the "open the original turns" listener further down.
  // Without that, picking a branch would also fold the node and open the drawer.
  svg.addEventListener(
    'click',
    (event) => {
      if (!pickMode && !event.altKey) return
      const holder = event.target.closest?.('.markmap-node')
      if (!holder) return
      const idEl = holder.querySelector('.nid')
      const id = idEl?.textContent?.trim()
      const node = id ? nodesById.get(id) : null
      if (!node) return
      event.preventDefault()
      event.stopPropagation()
      const branch = branchToText(node)
      // The turn range comes from the node itself when it has one; a sub-branch
      // often does not, in which case the excerpt is attributed to the session
      // but not to specific turns - which the tray shows as absent, not guessed.
      const range = Array.isArray(node.range) ? rangeToTurns(node.range) : []
      trayAdd({ kind: 'branch', text: branch, turns: range, label: node.label })
    },
    true,
  )

  // Fit once the layout has actually settled.
  //
  // A single delayed `fit()` was not enough: markmap measures text inside the
  // container, and until that measurement lands the viewBox is computed from
  // guesses. Fitting too early crops the drawing - which is what made the map
  // look like it was cut off at the edges.
  //
  // `fit()` is therefore called after the render promise resolves, again after
  // the animation finishes, and once on the first resize - the last one covers
  // the case where the panel was still 0px wide when the map was created.
  // Fit only when fitting stays readable.
  //
  // fit() scales the whole tree until it is visible. A real session produces a
  // tree several times taller than the panel, so fitting shrank the text to about
  // 0.4x and every label became a smear - the map looked broken although nothing
  // was clipped. When the tree is that much bigger than the view, showing all of
  // it is not the useful thing; reading it and panning is.
  //
  // So fit is applied only while the resulting scale stays readable. Otherwise the
  // drawing keeps its natural size, which is what the user expects from a map.
  //
  // The retry matters: markmap fills in state.rect after layout, and on the first
  // attempt it is still zero. Returning without retrying left the map permanently
  // unfitted behind a "loading" placeholder.
  const MIN_READABLE_SCALE = 0.85
  let attempts = 0
  const fitIfReadable = () => {
    attempts += 1
    try {
      const rect = mm.state?.rect
      const box = svg.getBoundingClientRect()
      const contentW = rect ? rect.x2 - rect.x1 : 0
      const contentH = rect ? rect.y2 - rect.y1 : 0

      // Layout has not happened yet: try again, and give up after a few tries
      // rather than looping forever.
      if (!contentW || !contentH || !box.width || !box.height) {
        if (attempts < 12) setTimeout(fitIfReadable, 150)
        return
      }

      const scale = Math.min(box.width / contentW, box.height / contentH)
      if (scale >= MIN_READABLE_SCALE) {
        mm.fit()
      } else {
        // Too large to fit legibly. Scroll to the root instead of leaving the
        // view wherever markmap happened to centre it: the tree grows both ways
        // from the root, so an unpositioned view can open on a corner with the
        // subject off screen. fit() is still reachable from the toolbar.
        try {
          mm.centerNode(mm.state?.data)
        } catch {
          /* centring is a convenience */
        }
      }
    } catch {
      /* fit is cosmetic; a failure must not break the view */
    }
  }
  requestAnimationFrame(fitIfReadable)

  // ---- toolbar ---------------------------------------------------------
  //
  // Centring and searching are what a reader does on a tree bigger than the
  // window. Without them the only way back to the root is to drag blindly, and
  // the only way to find a node is to fold and unfold until it appears.
  //
  // markmap exposes centerNode(node) and its d3 zoom; no extra dependency is
  // needed for either action.

  /** The markmap datum for a node, so centring does not need its DOM node. */
  const findDatum = (node) => {
    const all = []
    const walk = (n) => {
      all.push(n)
      for (const c of n.children ?? []) walk(c)
    }
    walk(mm.state?.data ?? {})
    return all.find((n) => n?.payload?.content && String(n.payload.content).includes(node.label))
  }

  const centerOnRoot = () => {
    try {
      mm.fit()
    } catch {
      /* nothing to centre on yet */
    }
  }

  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'map-search'
  searchInput.placeholder = '搜索节点…'
  searchInput.setAttribute('aria-label', '搜索导图节点')

  const searchCount = span('map-hits')
  searchCount.textContent = ''

  /**
   * Highlight matches and jump to the first one.
   *
   * Matching is on the rendered label, which is what the reader sees. Folding is
   * not touched: opening every branch to reveal a hit would undo the reader's own
   * arrangement of the tree.
   */
  const runSearch = (raw) => {
    const needle = String(raw || '').trim().toLowerCase()
    const nodes = [...svg.querySelectorAll('.markmap-node')]
    for (const n of nodes) n.classList.remove('mm-hit', 'mm-hit-current')

    if (!needle) {
      searchCount.textContent = ''
      return
    }
    const hits = nodes.filter((n) => (n.textContent || '').toLowerCase().includes(needle))
    for (const n of hits) n.classList.add('mm-hit')
    if (hits.length > 0) hits[0].classList.add('mm-hit-current')
    searchCount.textContent = hits.length === 0 ? '无匹配' : `${hits.length} 处`

    if (hits.length > 0) {
      const label = (hits[0].textContent || '').replace(/原文.*$/, '').trim()
      const datum = findDatum({ label })
      try {
        if (datum) mm.centerNode(datum)
      } catch {
        /* centring is a convenience; a miss must not clear the results */
      }
    }
  }

  searchInput.addEventListener('input', (e) => runSearch(e.target.value))
  searchInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    // Enter cycles to the next hit, which is what a reader expects from a search
    // field on a large graph.
    const hits = [...svg.querySelectorAll('.markmap-node.mm-hit')]
    if (hits.length < 2) return
    const current = hits.findIndex((n) => n.classList.contains('mm-hit-current'))
    const next = hits[(current + 1) % hits.length]
    for (const n of hits) n.classList.remove('mm-hit-current')
    next.classList.add('mm-hit-current')
    const label = (next.textContent || '').replace(/原文.*$/, '').trim()
    try {
      const datum = findDatum({ label })
      if (datum) mm.centerNode(datum)
    } catch {
      /* ignore */
    }
  })

  const zoom = (factor) => () => {
    try {
      mm.zoom?.scaleBy?.(svg, factor)
    } catch {
      /* zoom is a convenience */
    }
  }

  const button = (label, title, onClick) => {
    const b = document.createElement('button')
    b.textContent = label
    b.title = title
    b.onclick = onClick
    return b
  }

  bar.replaceChildren(
    button('居中', '回到根节点并适应画布', centerOnRoot),
    button('＋', '放大', zoom(1.25)),
    button('－', '缩小', zoom(0.8)),
    // Picking a branch needs an explicit mode. A plain click is already markmap's
    // "fold this node" and the existing "show the original turns" gesture; taking
    // it over for picking would break both.
    (() => {
      const b = button('选分支', '打开后点任意节点，把它和它下面的一切加入上下文', () => {})
      b.className = 'map-pick'
      return b
    })(),
    searchInput,
    searchCount,
  )

  // Wired after the toolbar exists: the button is created by the call above.
  const mapPickButton = bar.querySelector('.map-pick')
  if (mapPickButton) {
    mapPickButton.onclick = () => {
      pickMode = !pickMode
      mapPickButton.classList.toggle('on', pickMode)
      mapBox.classList.toggle('pick-mode', pickMode)
    }
  }

  svg.addEventListener('click', (event) => {
    const target = event.target.closest('.markmap-node')
    if (!target) return
    // The hidden id span is part of `textContent`, so it is stripped before the
    // label is matched or shown. Left in, the drawer's title read `... n12`.
    const label = (target.textContent || '').replace(/n\d+$/, '').trim()
    const hit = [...ranges.entries()].find(([, range]) => label.includes(`原文 ${range[0]}–${range[1]}`))
    if (hit) openOriginal(label.replace(/原文.*$/, '').trim(), hit[1])
  })

  async function openOriginal(nodeLabel, range) {
    drawer.hidden = false
    drawer.replaceChildren(pad(`载入第 ${range[0]}–${range[1]} 轮原文…`))
    try {
      const detail = await getJson(`/api/session?key=${encodeURIComponent(key)}`)
      const turns = (detail.turns || []).slice(range[0], range[1] + 1)
      const head = div('drawer-head')
      const title = document.createElement('strong')
      title.textContent = `${nodeLabel} · 第 ${range[0]}–${range[1]} 轮原文`
      const close = document.createElement('button')
      close.textContent = '关闭'
      close.onclick = () => {
        drawer.hidden = true
      }
      head.append(title, close)
      drawer.replaceChildren(head, ...turns.map(renderTurn))
      drawer.scrollTop = 0
    } catch (err) {
      drawer.replaceChildren(pad(`无法读取原文: ${err.message}`))
    }
  }
}

/**
 * Convert the tree to nested Markdown.
 *
 * Headings carry the first two levels and bullets carry the rest: that is how
 * markmap decides node weight and initial folding, so the shape of the document
 * is the shape of the map.
 *
 * Detail is appended in parentheses rather than on its own line, because a
 * multi-line node in markmap splits into two nodes.
 */
function treeToMarkdown(root, ranges) {
  const lines = []
  const detailOf = (n) => {
    const range = ranges.get(n.id)
    const bits = [n.detail, range ? `原文 ${range[0]}–${range[1]}` : null].filter(Boolean)
    // A long detail line widens the node just as a long label does.
    const text = bits.join(' · ')
    return text ? ` (${text.length > 60 ? `${text.slice(0, 60)}…` : text})` : ''
  }
  // Every node carries its id in a hidden span.
  //
  // The obvious way to find out which node was clicked is markmap's own
  // `data-path`, but that is an internal string derived from `state`, and any
  // guess at its format breaks silently: the wrong branch would be picked and
  // look correct. An id written into the node itself is unambiguous, and the
  // span is hidden so the map reads the same as before.
  const idMark = (n) => `<span class="nid">${n.id}</span>`

  // The root is the widest node and sets the whole layout's left margin. A
  // session title is usually the user's first message, which is a sentence and
  // not a name - capped hard here, and the full text stays in the transcript.
  lines.push(`# ${clean(root.label, 24)}${detailOf(root)}${idMark(root)}`)
  lines.push('')

  const emit = (n, depth) => {
    const indent = '  '.repeat(Math.max(0, depth - 1))
    // Depth 1 becomes a heading; everything below is a bullet.
    if (depth === 1) {
      lines.push(`## ${clean(n.label)}${detailOf(n)}${idMark(n)}`)
      lines.push('')
    } else {
      lines.push(`${indent}- ${clean(n.label)}${detailOf(n)}${idMark(n)}`)
    }
    for (const child of n.children ?? []) emit(child, depth + 1)
    if (depth === 1 && (n.children ?? []).length > 0) lines.push('')
  }
  for (const branch of root.children ?? []) emit(branch, 1)

  return lines.join('\n')
}

/**
 * Make a label safe and short enough to be one node.
 *
 * Length matters, not just formatting. A session's title is often the user's
 * entire first message, and markmap gives a node the full width its text asks
 * for - one node stretched to thousands of pixels and pushed the rest of the
 * tree off screen. A node is a signpost; the full text lives in the transcript.
 */
function clean(raw, max = 72) {
  // `raw`, not `text`: `text()` is the module helper for making a text node. This
  // one never calls it, so it worked - but two names for one thing is how the bug
  // in `renderMarkdown` happened, and this is the same shape.
  const flat = String(raw ?? '')
    .replace(/[`*_\[\]#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}



/**
 * Render what a handoff would include.
 *
 * A list, not a form. Each line says what a section is and how big it is, and the
 * parts that are left out are shown too - an excerpt that silently drops 394 turns
 * is the thing a reader most needs to know before pressing send.
 */
function renderOutline(outline) {
  const wrap = div('outline')
  const head = div('outline-head')
  head.textContent = `这份交接包会包含 ${outline.turns} 轮里的以下内容：`
  wrap.append(head)

  const list = document.createElement('ul')
  for (const section of outline.sections) {
    const li = document.createElement('li')
    const name = document.createElement('b')
    name.textContent = section.label
    const detail = span('muted')
    detail.textContent = section.detail
    li.append(name, detail)
    if (section.pending) {
      const pending = span('badge')
      pending.textContent = '生成时才有'
      li.append(pending)
    }
    list.append(li)
  }
  wrap.append(list)

  for (const item of outline.omitted ?? []) {
    const li = div('outline-omit')
    li.textContent = `${item.label}：${item.detail}`
    wrap.append(li)
  }
  return wrap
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
    const option = document.createElement('option')
    option.value = target
    // Label the ones that need a human, so the choice is made before the
    // handoff runs, not discovered afterwards.
    // An unknown capability is NOT "automatic".
    //
    // `cap` is undefined for a harness that has no entry in `targetCapabilities` -
    // codebuddy, on this machine. The old label read `cap && !cap.auto ? manual :
    // automatic`, so missing information fell through to "自动": the one claim that
    // would make a user expect a session to appear on its own. Unknown has to read
    // as unknown.
    option.textContent = targetLabel(target)
    select.append(option)
  }

  const button = document.createElement('button')
  button.textContent = '生成交接包并注入'
  button.className = 'primary'

  // Explain the manual targets up front rather than after the fact.
  const note = div('handoff-note')
  const showNote = () => {
    const cap = state.caps[select.value]
    if (!cap) {
      note.textContent = `还不知道 ${select.value} 能不能自动接手：没有它的注入配置。会按粘贴处理。`
      note.hidden = false
    } else if (!cap.auto) {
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

  // Explain what is about to be SENT, not just how it will be delivered.
  //
  // The bar used to describe the mechanism ("会通过 B:cli 自动新建会话并注入上下文")
  // and nothing about the content, so the only way to learn that a 400-turn session
  // becomes a six-turn excerpt was to hand it over and read the result. What is
  // shown here is the packet's shape and what is left out, with no choices to
  // assemble: the parts are derived, so the honest thing is to show them rather
  // than ask about them.
  const out = div('handoff-out')

  const peek = document.createElement('button')
  peek.textContent = '看看要送什么'
  peek.onclick = async () => {
    peek.disabled = true
    out.className = 'handoff-out'
    out.textContent = '读取中…'
    try {
      const { outline } = await getJson(`/api/packet-outline?key=${encodeURIComponent(detail.key)}`)
      out.replaceChildren(renderOutline(outline))
      out.className = 'handoff-out'
    } catch (err) {
      out.className = 'handoff-out err'
      out.textContent = `无法读取: ${err.message}`
    } finally {
      peek.disabled = false
    }
  }

  button.onclick = async () => {
    button.disabled = true
    // Start from the stage list rather than a sentence, so the very first paint
    // already says which stage is running. The old message named a duration
    // ("可能需要几十秒") that the panel had no way to know - it depends on the model
    // the reader configured and whether the network is up.
    out.className = 'handoff-out'
    out.textContent = '开始…'
    try {
      const result = await runHandoff(detail.key, select.value, (job) => renderJob(job, out))
      out.className = `handoff-out ${result.ok && !result.manual ? 'ok' : 'warn'}`
      out.textContent = describeHandoff(result)
    } catch (err) {
      out.className = 'handoff-out err'
      out.textContent = `失败: ${err.message}`
    } finally {
      button.disabled = false
    }
  }

  bar.append(label, select, peek, button)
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
/**
 * Run a handoff and report each stage while it runs.
 *
 * The desktop bridge returns the finished result in one call, so it cannot report
 * progress - that is why the browser path is preferred when the job endpoints are
 * available. The bridge stays as the fallback rather than being removed: it keeps
 * the request inside the trusted main process, which is a property worth keeping.
 *
 * `onJob` receives the job object on every poll, so the caller can paint. It is
 * called at least once even when the job finishes immediately.
 */
async function runHandoff(key, target, onJob = null) {
  if (window.rakkoMemo?.handoff) return window.rakkoMemo.handoff(key, target)

  const start = await fetch('/api/handoff-job', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, target }),
  })
  if (!start.ok) throw new Error(`${start.status} ${await start.text().catch(() => '')}`)
  const { id } = await start.json()

  // Poll faster than the session list, because this is the thing the user is
  // watching. The job is in memory and the reply is a few hundred bytes, so the
  // cost is the request round trip.
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 700))
    const res = await fetch(`/api/job?id=${encodeURIComponent(id)}`)
    // A 404 means the id is wrong or five minutes passed. Stop rather than loop.
    if (!res.ok) throw new Error(`job ${id} is gone (${res.status})`)
    const { job } = await res.json()
    onJob?.(job)
    if (!job.running) {
      if (job.error) throw new Error(job.error)
      return job.result
    }
  }
}

/**
 * Paint a running job: one line per stage, with what it is doing.
 *
 * A stage that has not started says so rather than showing as pending forever - a
 * three-line list where only the first moves is still progress, but a list that
 * looks like it might be finished is not.
 */
function renderJob(job, into) {
  const wrap = div('job')
  for (const stage of job.stages) {
    const row = div(`job-stage ${stage.state}`)
    const mark = span('job-mark')
    mark.textContent = stage.state === 'done' ? '✓' : stage.state === 'failed' ? '✕' : stage.state === 'running' ? '·' : '·'
    const label = span('job-label')
    label.textContent = stage.label
    const note = span('job-note')
    note.textContent = stage.note || (stage.state === 'pending' ? '等待中' : '')
    row.append(mark, label, note)
    wrap.append(row)
  }
  into.replaceChildren(wrap)
  into.className = 'handoff-out'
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

const ROLE_LABELS = { user: '你', assistant: 'Agent', tool: '工具', system: '系统', meta: '元信息' }

/**
 * One turn.
 *
 * Two things changed here, both from screenshotting a real transcript:
 *
 *   - the header printed `USER` and the first part's tag printed `user`, saying the
 *     same word twice on consecutive lines. The header names the speaker in words a
 *     person reads; the part tag only appears when the turn has more than one part,
 *     where it is distinguishing them rather than repeating.
 *   - a turn that is entirely host preamble is folded. On this machine the first
 *     turn of a Cindy session is 8,844 characters of `<cindy-extra-writable-
 *     directories>` and group-chat boilerplate, so the first screen was machine text
 *     and the user's own sentence was below the fold. `ui/transcript.js` decides; a
 *     `<details>` means the text is one click away, never dropped.
 */
function renderTurn(turn, index = null, mark = false) {
  const wrap = mark ? document.createElement('details') : div('turn')
  wrap.className = 'turn'
  if (mark) wrap.classList.add('folded')
  if (index !== null) wrap.dataset.turn = String(index)

  const head = mark ? document.createElement('summary') : div('turn-head')
  head.className = 'turn-head'
  const role = span(`role ${turn.role}`)
  role.textContent = ROLE_LABELS[turn.role] || turn.role
  head.append(role)
  if (mark) {
    // The summary has to say what is inside, or folding it just hides the answer.
    const what = span('folded-note')
    what.textContent = `系统追加的前言 · ${((turn.parts || []).reduce((n, p) => n + (p.text?.length ?? 0), 0) / 1000).toFixed(1)}k 字符 · 展开`
    head.append(what)
  }
  if (turn.at) head.append(text(new Date(turn.at).toLocaleString()))
  wrap.append(head)

  const parts = turn.parts || []
  const multi = parts.length > 1
  parts.forEach((part, i) => {
    const box = div(`part ${part.kind}${part.error ? ' err' : ''}`)
    // A tag only when it says something the header did not.
    //
    // Three rules, from reading a real transcript: a single-part turn repeats its
    // own speaker in the header and below it (`AGENT` then `assistant`); a part with
    // nothing in it has no body for a tag to introduce (`tool_call:ls` above an
    // empty box); and an assistant part is the agent talking, which the header
    // already said. Everything else keeps its tag, because there it is the only
    // thing distinguishing one part from the next.
    const speaks = part.kind === 'assistant' && turn.role === 'assistant'
    const empty = String(partText(part) ?? '').trim() === ''
    if (multi && !speaks && !empty) {
      const tag = span('tag')
      tag.textContent = part.tool ? `${part.kind}:${part.tool}` : part.kind
      box.append(tag)
    }
    const pre = document.createElement('pre')
    pre.textContent = partText(part)
    box.append(pre)
    wrap.append(box)
  })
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

/* ------------------------------------------------------------- the tray */
//
// "Pick a part of a session and hand it to an agent" needs one place to keep
// what was picked. Fragments come from two surfaces - a text selection in the
// transcript and a branch of the map - and they are added from different
// renderers, so the tray outlives the view that added to it. That is why it is
// in `state` rather than in the transcript node.
//
// Each item keeps its session and turns. An excerpt whose origin is lost cannot
// be checked later, and an unchecked excerpt presented as fact is the failure
// this whole project is arranged to avoid.

function trayAdd(item) {
  if (!item) return
  const sessionKey = state.selected
  if (!sessionKey) return
  const [harness, ...rest] = sessionKey.split(':')
  const entry = state.sessions.find((s) => `${s.harness}:${s.id}` === sessionKey)
  state.tray.push({
    kind: item.kind,
    harness,
    session: rest.join(':'),
    title: entry?.title ?? null,
    text: item.text,
    turns: item.turns ?? [],
    label: item.label ?? null,
  })
  renderTray()
}

function renderTray() {
  const tray = $('tray')
  const items = $('tray-items')
  const count = $('tray-count')
  if (!tray) return

  // Hidden when empty rather than shown with "0 items": an always-present panel
  // that is usually empty takes screen from the transcript.
  tray.hidden = state.tray.length === 0 && !state.trayOpen
  count.textContent = `${state.tray.length} 项`

  items.replaceChildren()
  state.tray.forEach((item, index) => {
    const li = document.createElement('li')
    const head = div('tray-item-head')
    head.append(span(`tray-kind ${item.kind === 'branch' ? 'branch' : 'text'}`))
    head.lastChild.textContent = item.kind === 'branch' ? '分支' : '片段'
    head.append(text(` ${item.harness}:${item.session}`))
    if (item.turns.length) head.append(text(` · 第 ${item.turns.map((t) => t + 1).join('、')} 轮`))
    const remove = document.createElement('button')
    remove.textContent = '×'
    remove.className = 'tray-remove'
    remove.title = '移除'
    remove.onclick = () => {
      state.tray.splice(index, 1)
      renderTray()
    }
    head.append(remove)

    // The excerpt is shown truncated: the tray is a list of what was picked, not
    // a second reading surface. The full text is what gets sent.
    const preview = div('tray-preview')
    const flat = item.text.replace(/\s+/g, ' ').trim()
    preview.textContent = flat.length > 90 ? `${flat.slice(0, 90)}…` : flat

    li.append(head, preview)
    items.append(li)
  })
  if (state.tray.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'muted'
    empty.textContent = '在转录里选中文本，或在导图上选分支。'
    items.append(empty)
  }

  // The target list is the same set the handoff bar uses, so there is one answer
  // to "where can this go".
  const targetSel = $('tray-target')
  if (targetSel && targetSel.options.length === 0) {
    for (const id of state.targets) {
      const option = document.createElement('option')
      option.value = id
      // Same label as the handoff bar: one answer to "can this one take it
      // by itself", wherever the question is asked.
      option.textContent = targetLabel(id)
      targetSel.append(option)
    }
  }
}

/** The text selection inside the transcript, as a pick, or null. */
function pickFromSelection(selection) {
  if (!selection || selection.isCollapsed) return null
  const text = selection.toString().trim()
  if (!text) return null

  // Which turn it came from. Without this the fragment has no origin, so it is
  // not picked at all rather than added unattributed.
  const anchor = selection.anchorNode
  const node = anchor?.nodeType === 1 ? anchor : anchor?.parentElement
  const turnEl = node?.closest?.('.turn')
  if (!turnEl) return null
  const index = Number(turnEl.dataset.turn)
  if (!Number.isInteger(index)) return null

  return { kind: 'text', text, turns: [index] }
}

/** Show or hide the "add to context" button for the current selection. */
function updateSelectionButton() {
  const button = $('pick-selection')
  if (!button) return
  const pick = pickFromSelection(window.getSelection())
  if (!pick) {
    button.hidden = true
    return
  }
  const el = $('detail')
  const rect = window.getSelection().getRangeAt(0).getBoundingClientRect()
  if (!el || rect.width === 0) {
    button.hidden = true
    return
  }
  button.hidden = false
  // Positioned next to the selection, clamped to the viewport so a selection at
  // the bottom edge does not put the button off screen.
  button.style.top = `${Math.min(rect.bottom + 8, window.innerHeight - 48)}px`
  button.style.left = `${Math.min(rect.left, window.innerWidth - 160)}px`
}

/**
 * A map branch as a pick: the node and everything under it, as Markdown.
 *
 * The map is a summary structure, so a branch is "all of this line of reasoning"
 * rather than a quotation - which is why the text is rebuilt from the tree
 * instead of from the rendered labels.
 */
/**
 * A branch of our own map tree as Markdown.
 *
 * Uses the tree `buildMindmap` produced, not markmap's transformed copy: the
 * transformed one has its own `payload` shape, while ours still carries the
 * `range` that lets an excerpt name its turns.
 */
function branchToText(node) {
  const lines = []
  const walk = (n, depth) => {
    const label = String(n.label ?? '').replace(/\s+/g, ' ').trim()
    // Detail is dropped: it holds `原文 a–b` and a model's aside, which matter on
    // the map but not inside an excerpt the receiving agent will read as content.
    lines.push(`${'  '.repeat(depth)}- ${label}`)
    for (const child of n.children ?? []) walk(child, depth + 1)
  }
  walk(node, 0)
  return lines.join('\n')
}

/**
 * A map node's `range` as turn indices.
 *
 * The map stores an inclusive `[start, end]` range, and a big branch can span
 * hundreds of turns. Listing all of them would make the provenance line longer
 * than the excerpt, so only the endpoints are named and the reader is told it is
 * a range.
 */
function rangeToTurns(range) {
  if (!Array.isArray(range) || range.length < 2) return []
  const [start, end] = range
  if (!Number.isInteger(start) || !Number.isInteger(end)) return []
  if (end <= start) return [start]
  return [start, end]
}

function addKv(parent, key, value) {
  if (value === null || value === undefined || value === '') return
  const label = text(`${key} `)
  label.className = 'muted'
  const code = document.createElement('code')
  code.textContent = value
  parent.append(label, code)
}

/**
 * Append a "layer" row to the detail header once the view arrives.
 *
 * Layers are named even when absent. "No archive" is information: it says this
 * session cannot be searched and cannot be handed off with full history.
 */
async function addStageRow(parent, key) {
  if (!key) return
  let view
  try {
    view = state.stageRows.get(key)
    if (!view) {
      view = (await getJson(`/api/session-view?key=${encodeURIComponent(key)}`)).view
      state.stageRows.set(key, view)
    }
  } catch {
    return
  }
  // The detail may have been re-rendered for another session while this call was
  // in flight; writing into the old node would put one session's layers under
  // another session's title.
  if (!parent.isConnected) return
  const parts = [`stage:${view.stage}`]
  parts.push(view.archive.present ? `archive ${view.archive.turns ?? '?'}轮` : 'archive —')
  if (view.compressed.present) parts.push(view.compressed.stale ? 'compressed 已失效' : 'compressed ✓')
  else parts.push('compressed —')
  parts.push(view.wiki.present ? `wiki ${view.wiki.mentionsSession ? '✓' : '未记录本会话'}` : 'wiki —')
  parts.push(view.transfer.sent ? `转接 ${view.transfer.latest.target ?? '?'}` : '未转接')
  addKv(parent, 'layer', parts.join(' · '))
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

/**
 * The right-hand pane before anything is selected.
 *
 * It was one muted sentence, so on launch the app showed a list on the left and
 * 1000px of nothing on the right. The empty space is the largest area in the
 * window and it was saying "pick something" without helping to pick.
 *
 * Three questions are answered from the list already in memory - no extra request,
 * and every number is counted from `state.sessions` rather than written down:
 *   unfinished  sessions whose transcript ends without a reply, minus deliberate
 *               stops. This is the one thing the panel found that was invisible
 *               before: they were labelled 空闲 and never surfaced.
 *   recent      worked on in the last week, which the measurement said is 24 of
 *               730 - few enough to be a real answer rather than a list.
 *   archived    older than a month. Named so the reader knows the rest is kept
 *               rather than gone.
 *
 * Called on every poll and re-counted, so it cannot drift from the list beside it.
 */

/**
 * The pane when there are no sessions.
 *
 * One sentence used to cover every case - "还没读到会话。检查「来源」里有没有可读的
 * harness" - and that is wrong for all of them, because the cases need different
 * things done:
 *
 *   unreadable   a source was found but its storage could not be parsed. Something
 *                is there and it is broken. The error is the useful part, and it
 *                is already reported by `harnessStatus`.
 *   absent       a source was looked for and not found. That is normal on a machine
 *                where the agent was never installed, and the fix is to use that
 *                agent once - not to fix anything.
 *   empty        sources read fine and hold nothing. Newly installed, most likely.
 *
 * All three are checked here rather than by the server, because the answer comes
 * from `state.harnesses`, which the poll already carries.
 */
function renderEmptyState() {
  const el = $('welcome')
  el.replaceChildren()

  const harnesses = state.harnesses || []
  // An empty array before the first health response is "not loaded yet", not "no
  // manifests". Saying the install has none would be a claim about the machine made
  // from a value that has not arrived.
  if (harnesses.length === 0 && !state.healthLoaded) {
    el.replaceChildren(pad('正在读取来源…'))
    return
  }
  const { unreadable, absent, readable } = classifySources(harnesses)
  // Which case this is decided in one place - `empty-state.js` - rather than by the
  // order of the branches below, so "is a broken source worse than a missing one"
  // has one answer instead of two.
  const situation = emptyCase(harnesses)

  const h2 = document.createElement('h2')
  const lead = document.createElement('p')
  lead.className = 'welcome-lead'

  if (situation === 'no-manifests') {
    h2.textContent = '还没有 manifest'
    lead.textContent =
      'rakko-memo 靠 manifests/ 里的描述去读每个 Agent 的存储。这份安装里一个都没有，所以它不知道该去哪里找。'
    el.append(h2, lead)
    return
  }

  if (situation === 'unreadable') {
    // Something is there and cannot be read. Naming it matters more than a count:
    // "3 sources unreadable" leaves the reader to open a panel and guess.
    h2.textContent = '来源读不到'
    lead.textContent = '下面的来源找到了，但解析失败。这通常意味着它的存储格式变了，需要更新对应的 manifest。'
    el.append(h2, lead)
    const list = div('empty-list')
    for (const h of unreadable) {
      const row = div('empty-row bad')
      const name = document.createElement('b')
      name.textContent = h.name || h.id
      const why = span('empty-why')
      why.textContent = h.error
      row.append(name, why)
      list.append(row)
    }
    el.append(list)
    const more = document.createElement('p')
    more.className = 'welcome-lead'
    more.textContent = '完整的路径和说明在「来源」里。'
    el.append(more)
    return
  }

  if (situation === 'absent') {
    // Every source was looked for and not found. Nothing is broken.
    h2.textContent = '还没找到任何会话'
    lead.textContent =
      'rakko-memo 去这 %d 个地方找过，都是空的。它读了才有会话，所以用一次某个 Agent，再回来刷新就行。'
      .replace('%d', String(harnesses.length))
    el.append(h2, lead)
    const list = div('empty-list')
    for (const h of absent) {
      const row = div('empty-row')
      const name = document.createElement('b')
      name.textContent = h.name || h.id
      const why = span('empty-why')
      // The path is the useful part here: it is where the reader would have to look
      // to confirm the agent has ever run. `lookedIn` is the expanded pattern -
      // `{appData}` names nobody's folder, so the template is not a place to go and
      // check. Falls back to the template so an older response still says something.
      const where = (h.lookedIn && h.lookedIn.length ? h.lookedIn : h.paths || []).join('  ')
      why.textContent = where.replace(/\{home\}/g, '~').slice(0, 140)
      why.title = where
      row.append(name, why)
      list.append(row)
    }
    el.append(list)
    const hint = document.createElement('p')
    hint.className = 'welcome-lead'
    hint.textContent = '装好一个 Agent 并说上一句话，下次刷新就会出现。'
    el.append(hint)
    return
  }

  // Sources read fine and hold nothing.
  h2.textContent = '来源已连上，还没有会话'
  lead.textContent = `${readable.map((h) => h.name || h.id).join('、')} 都读通了，但里面还没有对话。`
  el.append(h2, lead)
}

function renderWelcome() {
  const el = $('welcome')
  if (!el) return
  const now = Date.now()
  const all = state.sessions
  if (all.length === 0) {
    renderEmptyState()
    return
  }

  // Statuses arrive after the list, so a session may not have one yet.
  //
  // Counting `s.status.unanswered` would both throw and, if guarded to `?.`, count
  // unknown sessions as answered - which is the same mistake as drawing them as
  // 空闲. They are counted separately and reported, so the number on screen is a
  // number we actually have.
  const unanswered = all.filter((s) => s.status?.unanswered && !s.status.interrupted)
  const unknown = all.filter((s) => !s.status).length
  const recent = all.filter((s) => s.updatedAt && now - s.updatedAt < RECENT_MS)
  const archived = all.filter((s) => s.updatedAt && now - s.updatedAt >= ARCHIVE_MS)

  el.replaceChildren()

  const h2 = document.createElement('h2')
  h2.textContent = '选一个会话'
  const lead = document.createElement('p')
  lead.className = 'welcome-lead'
  lead.textContent = '点开看原文，把它交给另一个 Agent 接着干。'
  el.append(h2, lead)

  const cards = div('welcome-cards')
  const card = (label, count, note, onClick) => {
    const box = document.createElement('button')
    box.className = 'welcome-card'
    const n = span('welcome-n')
    // A count still being computed is shown as `—`, not as 0.
    //
    // "0 没回复的" with "580 在统计" underneath is two true statements that read as
    // one false one: a reader glances at the number and concludes there is nothing
    // to answer. The dash says the number is not known yet.
    n.textContent = count === null ? '—' : String(count)
    const l = span('welcome-l')
    l.textContent = label
    const t = span('welcome-t')
    t.textContent = note
    box.append(n, l, t)
    if (onClick) box.onclick = onClick
    else box.disabled = true
    return box
  }

  cards.append(
    // `null` while most of the list is still being computed: only claim a count
    // once it covers what is on screen.
    card('没回复的', unknown > 0 && unanswered.length === 0 ? null : unanswered.length, unknown > 0 ? `还有 ${unknown} 个在统计` : '最后一句是你说的话，没有被回答', () => {
      state.listFilter = 'unanswered'
      syncFilterTags()
      renderSessions()
    }),
    card('最近一周', recent.length, '继续用过的会话', () => {
      state.listFilter = 'recent'
      syncFilterTags()
      renderSessions()
    }),
    card('一个月以前', archived.length, '已归档，记录还在', () => {
      state.listFilter = 'archive'
      syncFilterTags()
      renderSessions()
    }),
  )
  el.append(cards)

  // The newest unfinished one, offered directly. Counting them without pointing at
  // one would leave the reader to find it in a list of 580.
  const newest = [...unanswered].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
  if (newest) {
    const resume = div('welcome-resume')
    const meta = div('welcome-resume-meta')
    meta.textContent = `最近一个没回复的 · ${newest.harness} · ${ago(newest.updatedAt)}前`
    const title = div('welcome-resume-title')
    title.textContent = newest.title
    const go = document.createElement('button')
    go.className = 'primary'
    go.textContent = '打开'
    go.onclick = () => select(newest.key)
    resume.append(meta, title, go)
    el.append(resume)
  }
}

/** Keep the filter chips agreeing with whichever control set the filter. */
function syncFilterTags() {
  for (const other of $('filters').querySelectorAll('.tag')) {
    other.classList.toggle('on', other.dataset.filter === state.listFilter)
  }
}

function buildFilters() {
  // Two different bars, because the two levels answer different questions.
  //
  // On the project list, a filter over sessions is meaningless - 最近一周 across 97
  // projects is not a thing to click. The bar there is a single line of context. Once
  // a project is open, the filters apply to its sessions and the way back is what the
  // reader needs first.
  const el = $('filters')
  el.replaceChildren()

  if (state.openProject === null) {
    const note = span('muted')
    const p = (state.projects || []).find((x) => x.key === state.openProject)
    note.textContent = `按项目 · ${(state.projects || []).length} 个`
    el.append(note)
    if (p) el.append(text(` · ${p.name}`))
    return
  }

  const back = document.createElement('button')
  back.className = 'tag'
  back.textContent = '← 全部项目'
  back.onclick = () => {
    closeProject()
    buildFilters()
  }
  el.append(back)

  const add = (label, key) => {
    const tag = span('tag')
    tag.dataset.filter = key
    tag.textContent = label
    if (state.listFilter === key) tag.classList.add('on')
    tag.onclick = () => {
      state.listFilter = state.listFilter === key ? null : key
      syncFilterTags()
      renderSessions()
    }
    el.append(tag)
  }
  add('最近一周', 'recent')
  add('没回复的', 'unanswered')
  add('归档', 'archive')
}

/**
 * Sessions touched recently enough that they are plausibly still being worked on.
 *
 * A week is the boundary the data shows: 12 sessions fall inside it on this
 * machine and 450 fall outside a month, so the two groups are not the same kind of
 * thing and should not be listed as equals.
 */
const RECENT_MS = 7 * 86400000
const ARCHIVE_MS = 30 * 86400000

$('refresh').onclick = async () => {
  await getJson('/api/refresh')
  await poll()
}


buildFilters()
// The project list first: it is what the reader narrows with, and it costs one
// request. Sessions load on demand, after a project is opened.
renderProjects()
loadProjects().then(() => {
  // Anything that arrived while the project list was loading is now behind it.
  if (state.openProject === null) renderProjects()
})
renderWelcome()
poll()
// A `#project=` link opens a project whose row does not exist yet: the list it has to
// select is still loading. So the hash is honoured again once the list has arrived,
// and opening the same project twice is harmless.
loadProjects().then(() => honorHash())
// Poll on a timer that cannot overlap itself.
//
// `setInterval` would fire again after 4 s whether or not the previous poll had
// come back. When a poll took longer than the interval - which it did, at ~6 s
// with a few hundred sessions - requests queued up without bound and the panel
// stopped responding entirely. A self-rescheduling timeout means a slow poll
// delays the next one instead of stacking behind it.
let pollTimer = null
const scheduleNextPoll = () => {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(async () => {
    try {
      await poll()
    } finally {
      scheduleNextPoll()
    }
  }, POLL_MS)
}
scheduleNextPoll()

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

// The library's view state. Declared next to `batch` rather than beside its
// renderer, because `setBatchOpen` reads it to decide which full-screen view is
// on - and a `const` declared after a function that runs before it would throw.
const library = {
  open: false,
  views: [],
  totals: null,
  search: '',
  filter: 'all',
}

const tree = {
  open: false,
  projects: null,
  project: null,
  projectName: null,
  sessions: null,
  session: null,
  block: 0,
  tools: false,
  // Ranges picked from the tree, keyed `session:from-to`. Kept here rather than in
  // state.tray because a range is not yet an excerpt: the text has to be fetched, and
  // picking a block should not cost a round trip.
  picked: new Set(),
  search: '',
  loading: false,
  error: null,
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
        Object.assign(document.createElement('option'), { value: h, textContent: targetLabel(h) }),
      ),
    )
  }
}

/** How a target reads in a dropdown, identical wherever it is built. */
function targetLabel(id) {
  const cap = state.caps[id]
  // An unknown capability is NOT "automatic". `cap` is undefined for a harness
  // that has no entry in `targetCapabilities` - codebuddy, on this machine. The
  // old label read `cap && !cap.auto ? manual : automatic`, so missing
  // information fell through to "自动": the one claim that would make a user
  // expect a session to appear on its own. Unknown has to read as unknown.
  if (!cap) return `${id}（未知，按粘贴处理）`
  if (!cap.auto) return `${id}（需手动粘贴）`
  return `${id}（自动）`
}

/** 0 = injects by itself, 1 = needs a paste, 2 = capability unknown. */
function rankTarget(id) {
  const cap = state.caps[id]
  if (!cap) return 2
  return cap.auto ? 0 : 1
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

/**
 * Which full-screen view is open, if any.
 *
 * Three views can take the whole window: batch, library, settings. Each used to
 * work out for itself whether `main` should be hidden, and each knew about exactly
 * one of the others - so opening settings with the library behind it left two
 * panels visible at once, and `main` hidden for the wrong reason. One function
 * owns the answer, and the callers ask it instead of guessing.
 */
function syncViews() {
  const anyOpen = batch.open || library.open || settings.open || tree.open
  document.querySelector('main').hidden = anyOpen
  $('batch').hidden = !batch.open
  $('library').hidden = !library.open
  $('settings').hidden = !settings.open
  $('mode').textContent = batch.open ? '返回面板' : '批量转接'
  $('lib-open').textContent = library.open ? '返回面板' : '会话库'
  if (typeof syncTreeViews === 'function') syncTreeViews()
}

function setBatchOpen(open) {
  batch.open = open
  // Only one of these can hold the screen.
  if (open) {
    library.open = false
    settings.open = false
    tree.open = false
  }
  syncViews()
  if (open) loadCandidates().catch((err) => {
    $('batch-groups').replaceChildren(pad(`无法加载: ${err.message}`))
  })
}

$('mode').onclick = () => setBatchOpen(!batch.open)

/* ------------------------------------------------------------- the library */
//
// The live list on the left answers "what is running right now". This answers a
// different question: "what do I have". A session the harness has deleted or
// compacted is invisible to the live list while still being fully readable from
// the archive - and that copy is the reason the archive exists.
//
// So this view is driven by `/api/library`, which merges live sessions with
// archived ones, and marks the ones only the archive still holds.

async function loadLibrary() {
  const rows = $('lib-rows')
  rows.replaceChildren(pad('加载中…'))
  try {
    const data = await getJson('/api/library')
    library.views = data.views || []
    library.totals = data.totals || null
    renderLibrary()
  } catch (err) {
    rows.replaceChildren(pad(`无法加载: ${err.message}`))
  }
}

/** Which views pass the current filter. Written as a table so the filter menu and
 * the code cannot drift apart. */
function libraryPredicate(filter) {
  switch (filter) {
    case 'archived': return (v) => v.archive.present
    case 'orphan': return (v) => v.archive.present && !v.live
    case 'compressed': return (v) => v.compressed.present && !v.compressed.stale
    case 'wiki': return (v) => v.wiki.present
    case 'transferred': return (v) => v.transfer.sent
    case 'published': return (v) => Boolean(v.published)
    default: return () => true
  }
}

function renderLibrary() {
  const totalsEl = $('lib-totals')
  const rows = $('lib-rows')
  const t = library.totals

  totalsEl.replaceChildren()
  if (t) {
    // Counted separately rather than shown as one number: "2 archived" and
    // "0 archived" call for different actions, and the disk figure is what tells
    // you whether the soft limit will matter.
    const chips = [
      [`全部 ${t.total}`, null],
      [`已归档 ${t.archived}`, 'archived'],
      [`已压缩 ${t.compressed}`, 'compressed'],
      [`有 wiki ${t.wiki}`, 'wiki'],
      [`已转接 ${t.transferred}`, 'transferred'],
      [`已发布 ${library.views.filter((v) => v.published).length}`, 'published'],
      [formatBytes(t.bytes), null],
    ]
    for (const [label, filter] of chips) {
      const chip = document.createElement('button')
      chip.className = 'lib-chip'
      chip.textContent = label
      if (filter && library.filter === filter) chip.classList.add('on')
      if (filter) {
        chip.onclick = () => {
          library.filter = library.filter === filter ? 'all' : filter
          $('lib-filter').value = library.filter
          renderLibrary()
        }
      } else {
        chip.disabled = true
      }
      totalsEl.append(chip)
    }
  }

  const query = library.search.trim().toLowerCase()
  const passes = libraryPredicate(library.filter)
  const visible = library.views.filter((v) => {
    if (!passes(v)) return false
    if (!query) return true
    const hay = [v.title, v.cwd, v.key].filter(Boolean).join(' ').toLowerCase()
    return hay.includes(query)
  })

  $('lib-summary').textContent = `${visible.length} / ${library.views.length}`

  if (visible.length === 0) {
    rows.replaceChildren(pad(library.views.length === 0
      ? '还没有任何会话。交接过一次后，会话会出现在这里。'
      : '没有符合筛选的会话。'))
    return
  }

  // Rendered in chunks rather than one replaceChildren of 600 rows: a few hundred
  // rows of DOM is slow enough to be felt when switching filters.
  const frag = document.createDocumentFragment()
  for (const v of visible.slice(0, 500)) frag.append(libraryRow(v))
  rows.replaceChildren(frag)
  if (visible.length > 500) {
    rows.append(pad(`只显示前 500 条（共 ${visible.length}），用搜索缩小范围。`))
  }
}

function libraryRow(v) {
  const row = div('lib-row')
  row.dataset.key = v.key

  const main = div('lib-main')
  const title = div('lib-title')
  title.textContent = v.title || `(无标题) ${v.id}`
  title.title = v.title || ''
  main.append(title)

  const meta = div('lib-meta')
  meta.append(text(v.key))
  if (v.cwd) meta.append(text(` · ${v.cwd}`))
  if (v.updatedAt) meta.append(text(` · ${ago(v.updatedAt)}`))
  main.append(meta)

  const tags = div('lib-tags')
  // The stage says how far this session has been taken, not how much is on disk.
  const stage = span(`lib-stage ${v.stage}`)
  stage.textContent = v.stage
  tags.append(stage)

  if (v.archive.present) {
    tags.append(libTag(`归档 ${v.archive.turns ?? '?'} 轮`, 'arch'))
    // The important badge: the source is gone, so this copy is the only one.
    if (!v.live) tags.append(libTag('源已不存在', 'orphan'))
  } else {
    tags.append(libTag('无归档', 'none'))
  }
  if (v.compressed.present) {
    tags.append(v.compressed.stale ? libTag('压缩已失效', 'stale') : libTag(`压缩 ${v.compressed.layers} 层`, 'ok'))
  }
  if (v.wiki.present) tags.append(libTag(v.wiki.mentionsSession ? 'wiki ✓' : 'wiki 未记录', 'wiki'))
  if (v.transfer.sent) tags.append(libTag(`→ ${v.transfer.latest.target ?? '?'}`, 'sent'))
  if (v.published) {
    // Published is a different fact from transferred: transferred means "sent to
    // one target once", published means "any agent on this machine may read it,
    // and the mirror keeps following the session".
    const p = v.published
    tags.append(libTag(`已发布 ${p.turns ?? '?'} 轮`, 'published'))
    if (p.sourceGone) tags.append(libTag('源已不存在·镜像为唯一副本', 'orphan'))
    if (p.truncated) tags.append(libTag('源被压缩过', 'stale'))
  }
  main.append(tags)

  const actions = div('lib-actions')
  const open = document.createElement('button')
  open.className = 'lib-open'
  open.textContent = '打开'
  open.onclick = () => {
    // Reuse the existing detail pane: one way to read a transcript, not two.
    setLibraryOpen(false)
    select(v.key)
  }
  actions.append(open)

  // Only a session this install can still read can be published: the mirror needs
  // a transcript, and a publication with no turns looks successful and says
  // nothing. The server enforces this too; hiding the button just avoids offering
  // an action that will be refused.
  if (v.archive.present || v.live) {
    const publishButton = document.createElement('button')
    publishButton.className = v.published ? 'lib-publish on' : 'lib-publish'
    publishButton.textContent = v.published ? '取消发布' : '发布'
    publishButton.title = v.published
      ? '停止让其他 Agent 订阅这个会话'
      : '让本机任何 Agent 可以订阅这个会话'
    publishButton.onclick = () => togglePublish(v.key, Boolean(v.published), publishButton)
    actions.append(publishButton)
  }

  row.append(main, actions)
  return row
}

/**
 * Save one session: mirror its transcript, share it with nobody.
 *
 * Deliberately no confirmation dialog. Publishing asks first, because it makes a
 * conversation readable by every agent on the machine and that cannot be taken back.
 * Saving gives nothing away and is reversible by deleting a directory, so asking
 * would be friction over nothing - and a dialog on the common action teaches the
 * reader to dismiss dialogs, which is what makes the publish one useless.
 *
 * The button reports what happened in place rather than reloading the row: the list is
 * paged and re-fetching it would lose the reader's position for a change that affects
 * one line.
 */
async function saveSession(session, button) {
  button.disabled = true
  const before = button.textContent
  button.textContent = '保存中…'
  try {
    const res = await fetch('/api/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: session.key, action: 'keep' }),
    })
    const data = await res.json()
    if (!data.ok) {
      button.disabled = false
      button.textContent = before
      // The sentence is the error the server gave, not a generic one: "this session
      // has no readable turns" is something the reader can act on.
      button.title = `没保存：${data.error}`
      return
    }
    session.kept = true
    const kept = span('kept-tag')
    kept.textContent = '已保存'
    kept.title = `${data.turns} 轮已存进 rakko-memo，其他 Agent 读不到`
    button.replaceWith(kept)
  } catch (err) {
    button.disabled = false
    button.textContent = before
    button.title = `没保存：${err.message}`
  }
}

/**
 * Publish or withdraw one session.
 *
 * The confirmation states the audience in words rather than relying on the button
 * label: "发布" does not tell anyone that it makes the conversation readable by
 * every agent on the machine, and that is the part that cannot be taken back.
 */
async function togglePublish(key, isPublished, button) {
  if (!isPublished) {
    const ok = window.confirm(
      `发布这个会话？\n\n发布后本机任何 Agent 都能读取它的完整转录。\n之后可以取消发布，但已经读到内容的 Agent 收不回来。`,
    )
    if (!ok) return
  }
  button.disabled = true
  try {
    const res = await fetch('/api/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, action: isPublished ? 'unpublish' : 'publish' }),
    })
    const data = await res.json()
    if (!data.ok) {
      window.alert(`失败: ${data.error}`)
      return
    }
    // Reload rather than patching the row: the publish also changes the totals and
    // the other rows' sort order, and a locally patched row would disagree with
    // the next poll.
    await loadLibrary()
  } catch (err) {
    window.alert(`失败: ${err.message}`)
  } finally {
    button.disabled = false
  }
}

/**
 * A byte count that stays informative when it is small.
 *
 * `(bytes / 1MB).toFixed(1)` prints `0.0 MB` for anything under ~50 KB, which is
 * the whole archive on a fresh install - a number that reads as "nothing" while
 * there is something.
 */
function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  if (n < 10 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function libTag(label, kind) {
  const el = span(`lib-tag ${kind}`)
  el.textContent = label
  return el
}

function setLibraryOpen(open) {
  library.open = open
  if (open) {
    batch.open = false
    settings.open = false
  }
  syncViews()
  if (open) loadLibrary()
}

/* ----------------------------------------------------------------- settings */

/**
 * Settings: what is on, and for what is off, what would turn it on.
 *
 * Nothing here is editable on purpose. All of it lives in relay.config.json, which
 * holds an API key - a form writing to that file would put a credential behind a
 * click. So the screen's job is narrower and more useful: say what is connected,
 * and when something is not, name the thing to add.
 *
 * The capability rows are the part that earns this screen. Running the app for the
 * first time, all five targets reported 只能粘贴, and there was nowhere that said
 * why or what would change it - the info existed in `targetCapabilities` and was
 * only visible after a handoff had already fallen back to a file.
 */
function bytesLabel(n) {
  if (!n) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function renderSettings(data) {
  const body = $('settings-body')
  body.replaceChildren()

  const section = (title, note) => {
    const box = div('set-sec')
    const h = document.createElement('h4')
    h.textContent = title
    box.append(h)
    if (note) {
      const p = div('set-note')
      p.textContent = note
      box.append(p)
    }
    body.append(box)
    return box
  }

  const row = (parent, { name, detail, status, tone }) => {
    const r = div('set-row')
    const t = div('set-row-t')
    const b = document.createElement('b')
    b.textContent = name
    // `span(class)` takes only a class name - a second argument is silently
    // ignored, which is how every detail line here came out blank on the first
    // run. Set the text on the element instead of trusting the helper's arity.
    const d = span('set-row-d')
    d.textContent = detail || ''
    t.append(b, d)
    const s = span(`set-pill ${tone || ''}`)
    s.textContent = status
    r.append(t, s)
    parent.append(r)
  }

  // Sources. `ok: false` is a harness whose storage could not be parsed, which is
  // the one thing a settings screen must not hide.
  const sources = section('会话来源', '这里只是读它们的存储，从不写入。')
  for (const h of data.harnesses) {
    // A manifest with problems is not "connected", even when it happens to return
    // sessions. Mistyping `map.id` produced zero sessions and mistyping `idPath`
    // produced ids that were file paths - neither looked like a broken manifest until
    // the manifest was checked.
    const broken = (h.problems ?? []).length > 0
    row(sources, {
      name: h.name || h.id,
      detail: broken
        ? h.problems[0]
        : h.ok
          ? `${h.sessions} 个会话 · ${h.storage}`
          : h.error || '读不到',
      status: broken ? 'manifest 有问题' : h.ok ? '已连接' : '不可读',
      tone: broken || !h.ok ? 'warn' : 'ok',
    })
    // Every problem, not just the first: a manifest with two mistakes should say so
    // in one visit rather than two.
    for (const problem of (h.problems ?? []).slice(1)) {
      const more = div('set-note warn')
      more.textContent = problem
      sources.append(more)
    }
  }

  // Listening clients. An agent that is running but has no manifest is the one thing
  // this tool cannot read, and it is worth saying so next to the sources for the same
  // reason: both answer "what is being read here".
  if ((data.clients || []).length > 0) {
    const clients = section(
      '正在运行的客户端',
      '能连上的 Agent 进程。标了「不可读」的表示 rakko-memo 没有它的 manifest，看不到它的会话。',
    )
    for (const client of data.clients) {
      const ports = (client.probes || []).map((p) => `:${p.port}`).join(' ')
      // Not `client.sessions`. `correlate` fills that from the harness total, so
      // two Cindy processes both reported "135 个会话" - the same 135, because it is
      // the store they share, not what either one logged. A number that cannot be
      // attributed to the row it is on is not a fact about that row.
      row(clients, {
        name: client.label,
        detail: client.readable ? `manifest 已描述这个 harness · ${ports}` : `没有 manifest · ${ports}`,
        status: client.readable ? '可读' : '不可读',
        tone: client.readable ? 'ok' : 'warn',
      })
    }
  }

  // Targets. This is the section that answers "why did it ask me to paste".
  const targets = section(
    '交给的目标',
    '能自动新建会话的直接送进去；不能的会写文件并复制到剪贴板，你粘贴一次。',
  )
  for (const [id, cap] of Object.entries(data.targets)) {
    row(targets, {
      name: id,
      detail: cap.auto ? `自动 · ${cap.tier}` : cap.reason || `只能粘贴 · ${cap.tier}`,
      status: cap.auto ? '自动' : '需粘贴',
      tone: cap.auto ? 'ok' : 'warn',
    })
  }
  const autoCount = Object.values(data.targets).filter((c) => c.auto).length
  if (autoCount === 0) {
    // Say the consequence rather than leaving the reader to infer it from five
    // identical rows. This is the state on a fresh install.
    const why = div('set-note warn')
    why.textContent =
      '还没有目标能自动接手。在 relay.config.json 的 inject 里开启你想用的那个（需要填可执行文件路径），重启后生效。'
    targets.append(why)
  }

  // The model. `ready: false` is not a failure - the packet still gets built, just
  // without a narrative - so it is labelled as degraded, not broken.
  const model = section('压缩用的模型', '用来把会话压成能读的页。')
  row(model, {
    name: data.summarizer ? '已配置' : '没有配置',
    detail: data.summarizer
      ? '会调用模型写摘要，交接包里有叙述'
      : '仍会归档原文、生成交接包，但没有叙述摘要',
    status: data.summarizer ? '可用' : '降级',
    tone: data.summarizer ? 'ok' : 'warn',
  })

  // Storage. These are the archive report's own totals, not a second opinion.
  const store = section('存储', '原文不截断，按会话存档。')
  row(store, {
    name: '数据目录',
    detail: data.dataDir,
    status: data.archive.exists ? '已存在' : '未创建',
    tone: data.archive.exists ? 'ok' : 'warn',
  })
  const t = data.archive.totals
  row(store, {
    name: '归档',
    detail: `${t.sessions} 个会话 · ${t.turns} 轮 · ${bytesLabel(t.transcriptBytes)}${t.blobCount ? ` · 附件 ${t.blobCount} 个 ${bytesLabel(t.blobBytes)}` : ''}`,
    status: t.sessions > 0 ? '有记录' : '空',
    tone: '',
  })
  if (t.orphanCount > 0) {
    row(store, {
      name: '无人引用的附件',
      detail: `${t.orphanCount} 个 · ${bytesLabel(t.orphanBytes)}，没有被任何会话引用`,
      status: '可清理',
      tone: 'warn',
    })
  }

  for (const warning of data.archive.warnings || []) {
    const w = div('set-note warn')
    w.textContent = warning
    store.append(w)
  }
}

async function loadSettings() {
  const body = $('settings-body')
  body.replaceChildren(pad('读取中…'))
  try {
    renderSettings(await getJson('/api/settings'))
  } catch (err) {
    body.replaceChildren(pad(`读不到设置: ${err.message}`))
  }
}

function setSettingsOpen(open) {
  settings.open = open
  if (open) {
    batch.open = false
    library.open = false
  }
  syncViews()
  if (open) loadSettings()
}

$('settings-open').onclick = () => setSettingsOpen(!settings.open)
$('settings-close').onclick = () => setSettingsOpen(false)

// `#settings` opens the view directly. It makes the screen linkable - useful when
// reporting a problem, and it is what a screenshot test needs to reach it without
// synthesising a click.
function honorHash() {
  if (location.hash === '#settings') setSettingsOpen(true)
  // `#session=<key>&view=page` opens a session on a given tab. Used by the
  // screenshot check, and it makes a specific page linkable when reporting a
  // problem - "this page rendered wrong" needs a URL.
  const params = new URLSearchParams(location.hash.replace(/^#/, ''))
  const key = params.get('session')
  if (key) {
    const view = params.get('view')
    if (view) state.detailView = view
    select(key)
  }
  // `#project=<cwd>` opens one project's page. It is how the project screen is
  // linked and screenshotted without synthesising a click, and it makes "this page
  // rendered wrong" a URL somebody else can open.
  const project = params.get('project')
  if (project) openProject(project)
}
window.addEventListener('hashchange', honorHash)
honorHash()

/* ---------------------------------------------------------------- theme */

const THEME_KEY = 'rakko-memo-theme'

/**
 * Light or dark, remembered.
 *
 * The default is light because the project page is long-form reading and the design
 * was drawn for it. Dark stays because the panel has always been dark and some
 * readers prefer it; neither is a correctness question.
 */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme
  $('theme').textContent = theme === 'dark' ? '浅色' : '深色'
  try {
    localStorage.setItem(THEME_KEY, theme)
  } catch {
    // A locked-down profile may refuse storage; the theme still applies for this run.
  }
}

let savedTheme = null
try {
  savedTheme = localStorage.getItem(THEME_KEY)
} catch {
  savedTheme = null
}
applyTheme(savedTheme === 'dark' ? 'dark' : 'light')
$('theme').onclick = () =>
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')

$('lib-open').onclick = () => setLibraryOpen(!library.open)
$('lib-search').oninput = (e) => { library.search = e.target.value; renderLibrary() }
$('lib-filter').onchange = (e) => { library.filter = e.target.value; renderLibrary() }
$('batch-search').oninput = (e) => { batch.search = e.target.value; renderBatch() }
$('batch-source').onchange = (e) => { batch.source = e.target.value; renderBatch() }
$('batch-hide-noise').onchange = (e) => { batch.hideNoise = e.target.checked; renderBatch() }
$('batch-hide-sent').onchange = (e) => { batch.hideSent = e.target.checked; renderBatch() }
$('batch-only-exists').onchange = (e) => { batch.onlyExists = e.target.checked; renderBatch() }
$('batch-go').onclick = runBatch

/* --------------------------------------------------------------- the tray */

/**
 * Create the floating "add to context" button once.
 *
 * It is positioned against the live selection rather than placed inside a turn,
 * because a selection can span elements but the button must sit at one place.
 * Appended to the body so no ancestor's overflow can clip it.
 */
function ensureSelectionButton() {
  if ($('pick-selection')) return $('pick-selection')
  const button = document.createElement('button')
  button.id = 'pick-selection'
  button.className = 'pick-selection'
  button.hidden = true
  button.textContent = '+ 加入上下文'
  button.onmousedown = (event) => {
    // mousedown, not click: a click would first collapse the selection the button
    // exists to capture.
    event.preventDefault()
    const pick = pickFromSelection(window.getSelection())
    if (pick) trayAdd(pick)
    window.getSelection()?.removeAllRanges()
    updateSelectionButton()
  }
  document.body.append(button)
  return button
}

// `selectionchange` fires many times per drag. Scrolling it into an animation
// frame keeps the button following the selection without a layout per event.
let selectionFrame = null
document.addEventListener('selectionchange', () => {
  if (selectionFrame) return
  selectionFrame = requestAnimationFrame(() => {
    selectionFrame = null
    ensureSelectionButton()
    updateSelectionButton()
  })
})
document.addEventListener('scroll', () => {
  if ($('pick-selection')) updateSelectionButton()
}, { passive: true })

$('tray-toggle').onclick = () => {
  // Collapsing keeps the items: a reader who folds the tray to see the
  // transcript has not asked to discard what they picked.
  state.trayOpen = !state.trayOpen
  $('tray-items').parentElement?.classList.toggle('collapsed', !state.trayOpen)
  $('tray-toggle').textContent = state.trayOpen ? '−' : '＋'
  renderTray()
}

$('tray-clear').onclick = () => {
  state.tray = []
  renderTray()
}

$('tray-send').onclick = () => openGive()

/* ---------------------------------------------------------- 交给 · 回执 */

/**
 * The "交给" dialog: one question, where to.
 *
 * What travels was decided by the blocks picked in the tree, so the manifest below
 * the choice is something to check rather than something to assemble. The design
 * sketch once drew those parts as checkboxes; they are derived, and offering them
 * as choices would ask the reader to decide what the code decides.
 *
 * Each option says how it will be delivered before it is chosen - an unknown
 * capability reads as unknown, never as automatic.
 */
function openGive() {
  if (state.tray.length === 0) return
  const body = $('give-body')
  body.replaceChildren()

  const picks = state.tray
  const sessions = [...new Set(picks.map((p) => `${p.harness}:${p.session}`))]
  const turns = [...new Set(picks.flatMap((p) => p.turns ?? []))].sort((a, b) => a - b)
  const range = turns.length
    ? turns.length > 1 && turns[turns.length - 1] - turns[0] + 1 === turns.length
      ? `第 ${turns[0] + 1}–${turns[turns.length - 1] + 1} 轮`
      : `第 ${turns.map((t) => t + 1).join('、')} 轮`
    : '未标轮次'

  const intro = document.createElement('p')
  intro.className = 'give-intro'
  intro.textContent = '这一步只决定「送到哪」。带走什么已经由你选的段决定了，不再让你重复挑一次。'

  const dlg = div('dlg')
  const head = div('dlg-h')
  const h3 = document.createElement('h3')
  h3.textContent = '交给另一个 Agent'
  const sub = document.createElement('p')
  sub.textContent = `选了 ${picks.length} 段 · ${range} · 来自 ${sessions.length} 个会话`
  head.append(h3, sub)

  const box = div('dlg-b')
  const label = div('lbl')
  label.textContent = '交给谁'
  box.append(label)

  let chosen = state.targets[0] ?? null
  const warn = div('warnbox')
  warn.hidden = true
  const options = []

  const showWarn = () => {
    const cap = state.caps[chosen]
    warn.hidden = Boolean(cap?.auto)
    if (!warn.hidden) {
      warn.textContent = cap
        ? `这个目标需要你粘贴一次。${cap.reason ?? ''}点「交给」后内容会写进文件${chosen ? `并准备好给你粘贴` : ''}。`
        : '还不知道这个目标能不能自动接手：没有它的注入配置。会按粘贴处理。'
    }
  }

  for (const id of state.targets) {
    const cap = state.caps[id]
    const opt = div(`opt${id === chosen ? ' on' : ''}`)
    const t = div('t')
    const b = document.createElement('b')
    b.textContent = id
    const badge = span(`cap ${cap ? (cap.auto ? 'auto' : 'man') : 'unknown'}`)
    badge.textContent = !cap ? '未知' : cap.auto ? `自动 · ${cap.tier}` : '需要你粘贴一次'
    b.append(badge)
    const d = document.createElement('span')
    d.textContent = !cap
      ? '没有它的注入配置，按粘贴处理。'
      : cap.auto
        ? `会通过 ${cap.tier} 新建会话并把内容送进去。`
        : `${cap.reason ?? '不能自动新建会话'}。只会写好文件，需要你粘贴一次。`
    t.append(b, d)
    opt.append(t)
    opt.onclick = () => {
      chosen = id
      for (const other of options) other.classList.toggle('on', other === opt)
      showWarn()
    }
    options.push(opt)
    box.append(opt)
  }

  const manifestLabel = div('lbl')
  manifestLabel.textContent = '会带走什么（不需要你选）'
  box.append(manifestLabel)

  const manifest = div('manifest')
  const mi = (title, detail, note, omitted = false) => {
    const row = div(`mi${omitted ? ' omit' : ''}`)
    const b = document.createElement('b')
    b.textContent = title
    const s = document.createElement('span')
    s.textContent = detail
    const i = document.createElement('i')
    i.textContent = note
    row.append(b, s, i)
    return row
  }
  manifest.append(
    mi(`选中的 ${picks.length} 段原文`, `${range}，逐条带出处`, '原样'),
    mi('来自哪个会话、第几轮到第几轮', sessions.join('、'), '可回读'),
    mi('你的说明', $('tray-note').value.trim() || '（没写）', '可选'),
    mi('没选的轮次', '不进包，但告诉对方去哪读', '省略', true),
    mi('全部工具输出', '默认不进包', '省略', true),
  )
  box.append(manifest)

  const hint = document.createElement('p')
  hint.className = 'hint'
  hint.textContent = '这些是派生出来的，不用你选。原文已存档，接手方需要时可以自己读。'
  box.append(hint, warn)

  const foot = div('dlg-f')
  const facts = span('dlg-facts')
  facts.textContent = '压缩：不压缩 · 原样带走'
  const sp = div('spacer')
  const back = document.createElement('button')
  back.textContent = '返回挑选'
  back.onclick = () => closeGive()
  const go = document.createElement('button')
  go.className = 'primary'
  go.textContent = '交给'
  go.disabled = !chosen
  go.onclick = async () => {
    go.disabled = true
    go.textContent = '正在交给…'
    await sendTray(chosen)
  }
  foot.append(facts, sp, back, go)

  dlg.append(head, box, foot)
  body.append(intro, dlg)
  $('give').hidden = false
  showWarn()
}

function closeGive() {
  $('give').hidden = true
  $('give-body').replaceChildren()
}

/** Send what is in the tray, then show what actually happened. */
async function sendTray(target) {
  const result = $('tray-result')
  result.hidden = false
  result.textContent = '正在送入…'
  try {
    const res = await fetch('/api/send-selection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        picks: state.tray,
        note: $('tray-note').value,
        target,
      }),
    })
    const data = await res.json()
    result.textContent = describeSelection(data)
    // Cleared only on success. Losing a selection because the target was
    // misconfigured would mean picking it all again.
    if (data.ok) {
      state.tray = []
      tree.picked.clear()
      $('tray-note').value = ''
      renderTray()
    }
    closeGive()
    openReceipt(target, data)
  } catch (err) {
    result.textContent = `送入失败: ${err.message}`
    closeGive()
  }
}

/**
 * The receipt: what happened, in the target's own terms.
 *
 * Only fields the delivery actually returned are shown. In particular there is no
 * duration: nothing here measures one, and a number that was not measured is the
 * mistake this project's own rules exist to prevent.
 */
function openReceipt(target, data) {
  const body = $('receipt-body')
  body.replaceChildren()

  const dlg = div('dlg')
  const head = div('dlg-h')
  const h3 = document.createElement('h3')
  const ok = data.ok && !data.manual
  h3.textContent = !data.ok ? '没有送出去' : data.manual ? `已写好交给 ${target} 的内容，需要你粘贴一次` : `已交给 ${target}，对方已经接手`
  const sub = document.createElement('p')
  sub.textContent = data.ok
    ? data.manual
      ? '这个目标不能自动新建会话，所以它没有自己开始。'
      : '新建了会话，内容已送入，不用粘贴。'
    : data.error ?? data.detail ?? '未知错误'
  head.append(h3, sub)

  const box = div('dlg-b')
  const facts = div('rc-facts')
  const fact = (k, v) => {
    if (v === null || v === undefined || v === '') return
    const row = div('rc-f')
    const kk = span('k')
    kk.textContent = k
    const vv = span('v')
    vv.textContent = v
    row.append(kk, vv)
    facts.append(row)
  }
  fact('走了哪档', data.tier ? `${data.tier} · ${data.manual ? '需粘贴' : '自动'}` : null)
  fact('带走了', data.chars ? `${data.picks} 项 · ${data.chars.toLocaleString()} 字符` : null)
  fact('新会话', data.sessionId ?? null)
  fact('文件', data.file ?? null)
  fact('对方回了', data.output ? `「${String(data.output).trim().slice(0, 200)}」` : null)
  box.append(facts)

  if (data.nextStep) {
    const next = div('next')
    const b = document.createElement('b')
    b.textContent = '接着做什么'
    const p = document.createElement('p')
    p.textContent = data.nextStep
    next.append(b, p)
    box.append(next)
  }

  const foot = div('dlg-f')
  const sp = div('spacer')
  const close = document.createElement('button')
  close.className = 'primary'
  close.textContent = '好'
  close.onclick = () => {
    $('receipt').hidden = true
    body.replaceChildren()
  }
  foot.append(sp, close)

  dlg.append(head, box, foot)
  body.append(dlg)
  $('receipt').hidden = false
}

/** A one-line honest report of what happened to a selection. */
function describeSelection(data) {
  if (!data.ok) return `失败: ${data.error ?? data.detail ?? '未知错误'}`
  const bits = [`${data.picks} 项 · ${data.chars} 字符`]
  if (data.manual) bits.push('未自动注入：已写成文件并复制到剪贴板')
  else bits.push(`已注入 ${data.tier}`)
  if (data.nextStep) bits.push(data.nextStep)
  return bits.join(' · ')
}

// Desktop shell integration: the global hotkey raises the window and focuses
// the hand-off controls; the tray can jump straight to a session.
if (window.rakkoMemo?.isDesktop) {
  document.body.classList.add('desktop')

  window.rakkoMemo.onHotkey(() => {
    if (!state.selected) return
    const button = document.querySelector('.handoff button.primary')
    button?.focus()
  })

  window.rakkoMemo.onSelectSession((key) => select(key))
}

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

  // The button is only meaningful when a block is open, so it appears with one.
  $('tree-pick').hidden = !(s.block && s.block.from !== null)
  $('tree-pick').textContent = tree.picked.has(`${s.key}:${s.block?.from}-${s.block?.to}`)
    ? '已加入托盘'
    : '加入托盘'
  $('tree-pick').disabled = tree.picked.has(`${s.key}:${s.block?.from}-${s.block?.to}`)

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

  // Said inside the view as well as in the tray: the tray is behind this screen, so a
  // pick that only appeared there would look like the button did nothing.
  const parts = []
  if (tree.notice) {
    const note = div('tree-notice')
    note.textContent = tree.notice
    parts.push(note)
  }
  parts.push(head, list)
  box.replaceChildren(...parts)
}

/**
 * Add a stretch of the open session to the tray the panel already sends from.
 *
 * The downstream is not duplicated: `state.tray` -> `/api/send-selection` ->
 * `buildSelection` -> `inject` already exists and already records a receipt. This only
 * produces the pick, which is the one thing the tree could not do.
 *
 * The text is the block's prose with tool output dropped - the same rule the packet
 * follows. `turns` is 0-based because that is what `buildSelection` renders as turn
 * numbers; the tree speaks 1-based ranges, so the conversion happens once, here.
 */
function treePickBlock() {
  const s = tree.session
  if (!s?.messages || !s.block) return null
  const from = s.block.from
  const to = s.block.to
  if (from === null || to === null) return null
  const prose = s.messages
    .filter((m) => m.kind !== 'tool_call' && m.kind !== 'tool_result' && m.kind !== 'patch')
    .map((m) => m.text)
    .filter((t) => t && t.trim())
    .join('\n\n')
  if (!prose.trim()) return null
  const [harness, ...rest] = s.key.split(':')
  return {
    kind: 'text',
    harness,
    session: rest.join(':'),
    title: s.session?.title ?? null,
    text: prose,
    turns: Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from - 1 + i),
    label: `第 ${from}–${to} 轮`,
  }
}

function treeAddBlock() {
  const pick = treePickBlock()
  if (!pick) return
  const id = `${tree.session.key}:${tree.session.block.from}-${tree.session.block.to}`
  if (tree.picked.has(id)) return
  tree.picked.add(id)
  state.tray.push(pick)
  renderTray()
  // The tray lives in the panel behind this view, so a pick that is added silently
  // would look like the button did nothing.
  tree.notice = `已加入托盘：第 ${tree.session.block.from}–${tree.session.block.to} 轮（共 ${state.tray.length} 项）`
  renderTreeContent()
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
$('tree-pick').onclick = () => treeAddBlock()
$('tree-back').onclick = () => {
  tree.session = null
  renderTreeNav()
  renderTreeContent()
}

