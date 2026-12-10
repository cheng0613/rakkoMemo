// Turn a session into a tree a mind map can draw.
//
// The packet is prose. That is right for handing to another agent - it reads
// top to bottom - but it is a poor way to see the shape of a session: which
// plans are in flight, what was decided, what was uploaded, and what else on
// this project is worth reading. Those are the questions a map answers.
//
// The tree is built from the same structured data the packet uses, not by
// re-reading the transcript. Re-deriving would let the two views disagree, and
// then neither could be trusted.
//
// Node shape is deliberately small so any renderer can draw it:
//
//   { id, label, kind, detail?, status?, children? }
//
// `kind` carries the meaning, not the styling: a renderer that colours by kind
// will look right without knowing what a "decision" is.

/** Kinds that mean something; renderers may style by these. */
export const NODE_KINDS = {
  root: 'root',
  plan: 'plan',
  stream: 'stream',
  task: 'task',
  decision: 'decision',
  pending: 'pending',
  attachment: 'attachment',
  related: 'related',
  state: 'state',
  tool: 'tool',
  note: 'note',
  // The compressed narrative: an overview, then the parts it was built from.
  // Each part carries the turn range it covers, which is what lets the reader
  // open the original conversation behind a claim.
  narrative: 'narrative',
  part: 'part',
  // The project layer, which is not about this session at all. It is drawn
  // separately because confusing it with the session's own summary would
  // attribute one conversation's decisions to the whole project, or the
  // reverse - and the two genuinely differ.
  wiki: 'wiki',
}

let counter = 0
function node(kind, label, extra = {}) {
  counter += 1
  return { id: `n${counter}`, kind, label, ...extra }
}

/**
 * Build the map for one session.
 *
 * @param {object} options
 * @param {object} options.session  Normalised session.
 * @param {object} options.data     The `data` returned by buildPacket().
 * @param {object} [options.wiki]   Project-level knowledge from the wiki page,
 *   when one exists for this session's project.
 * @returns {{ root: object, stats: object }}
 */
export function buildMindmap({ session, data, wiki }) {
  counter = 0
  const safe = data ?? {}
  const rootLabel = session.title || session.id
  const root = node(NODE_KINDS.root, rootLabel, {
    detail: [session.harness, session.engine, session.model].filter(Boolean).join(' / '),
    children: [],
  })

  // Goal / summary first: the map reads outward from "what is this about".
  const summaryNode = summaryBranch(safe.summary)
  if (summaryNode) root.children.push(summaryNode)

  const planNode = planBranch(safe.plans)
  if (planNode) root.children.push(planNode)

  const attachmentNode = attachmentBranch(safe.attachments)
  if (attachmentNode) root.children.push(attachmentNode)

  const stateNode = stateBranch(safe.git, safe.cwdMissing, session.cwd)
  if (stateNode) root.children.push(stateNode)

  const toolNode = toolBranch(safe.tools)
  if (toolNode) root.children.push(toolNode)

  // The project layer sits after the session's own material and before the
  // pointers to other sessions: it is not this session's content, but it is
  // closer to it than "go read somewhere else".
  const wikiNode = wikiBranch(wiki)
  if (wikiNode) root.children.push(wikiNode)

  // The compressed narrative goes last of the session's own material, because it
  // is the summary of everything above it rather than another fact alongside.
  const narrative = narrativeBranch(data?.compression)
  if (narrative) root.children.push(narrative)

  const relatedNode = relatedBranch(safe.related)
  if (relatedNode) root.children.push(relatedNode)

  return {
    root,
    stats: {
      branches: root.children.length,
      tasks: countKind(root, NODE_KINDS.task),
      attachments: countKind(root, NODE_KINDS.attachment),
      related: countKind(root, NODE_KINDS.related),
      wikiDecisions: countKind(root, NODE_KINDS.wiki),
      parts: countKind(root, NODE_KINDS.part),
    },
  }
}

function countKind(n, kind) {
  // Counts leaves only. The branch node itself carries the same kind as its
  // children, so including it would report one more than there are.
  const kids = n.children ?? []
  if (kids.length === 0) return n.kind === kind ? 1 : 0
  return kids.reduce((sum, child) => sum + countKind(child, kind), 0)
}

/**
 * The summary is prose, so it becomes a branch of sections rather than a leaf.
 *
 * The model writes its own `##` headings; they are the natural second level and
 * are already the shape the reader saw in the packet. Bullets under a heading
 * become children of it.
 */
function summaryBranch(summary) {
  if (!summary || !String(summary).trim()) return null
  const lines = String(summary).split('\n')
  const sections = []
  let current = null

  for (const raw of lines) {
    const line = raw.trimEnd()
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      const kind = /未完成|待办|next|todo|pending/i.test(heading[2])
        ? NODE_KINDS.pending
        : /决策|决定|decision/i.test(heading[2])
          ? NODE_KINDS.decision
          : NODE_KINDS.note
      current = node(kind, heading[2].trim(), { children: [] })
      sections.push(current)
      continue
    }
    const bullet = /^\s*(?:[-*]|\d+[.)])\s+(.+)$/.exec(line)
    if (bullet) {
      if (!current) {
        current = node(NODE_KINDS.note, '摘要', { children: [] })
        sections.push(current)
      }
      current.children.push(node(NODE_KINDS.note, bullet[1].replace(/\*\*/g, '').trim()))
      continue
    }
    // Plain prose before any heading: keep it as one node so nothing is lost.
    if (line.trim()) {
      if (!current) {
        current = node(NODE_KINDS.note, '摘要', { children: [] })
        sections.push(current)
      }
      current.children.push(node(NODE_KINDS.note, line.trim()))
    }
  }

  const kept = sections.filter((s) => s.children.length > 0 || s.label)
  if (kept.length === 0) return null
  return node(NODE_KINDS.note, '摘要', { children: kept })
}

/**
 * Plans, when the session kept a task list.
 *
 * Two shapes, matching the packet: grouped workstreams when the grouping was
 * meaningful, otherwise the flat list in its original order. The map shows the
 * same distinction rather than inventing a grouping the packet rejected.
 */
function planBranch(plans) {
  if (!plans || plans.source === 'none' || !Array.isArray(plans.items) || plans.items.length === 0) {
    return null
  }
  const branch = node(NODE_KINDS.plan, '计划进展', {
    detail: plans.streams ? `${plans.streams.length} 条工作线` : '线性计划',
    children: [],
  })

  if (plans.streams) {
    for (const stream of plans.streams) {
      const streamNode = node(NODE_KINDS.stream, stream.name, {
        detail: `${stream.items.length} 项`,
        children: stream.items.map(taskNode),
      })
      branch.children.push(streamNode)
    }
  } else {
    // Original order preserved: "verify" belongs last because it runs last.
    for (const item of plans.items) branch.children.push(taskNode(item))
  }
  return branch
}

function taskNode(item) {
  const mark = { done: '✓', active: '▶', todo: '○', blocked: '!', dropped: '×' }[item.status] ?? '○'
  return node(NODE_KINDS.task, `${mark} ${item.text}`, { status: item.status })
}

/**
 * Uploaded files.
 *
 * `durability` is carried into the node because it is the fact that matters:
 * a path-only attachment may already be gone, and a map that shows it the same
 * way as an archived one would imply it can be opened.
 */
function attachmentBranch(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return null
  const branch = node(NODE_KINDS.attachment, '上传的文档与图片', {
    detail: `${attachments.length} 个`,
    children: [],
  })
  for (const att of attachments) {
    const label = att.unnamed ? `${att.mime?.startsWith('image/') ? '图片' : '文件'} #${att.number}` : att.name
    const durability = att.source === 'path' && !att.archived
      ? att.exists === false
        ? '路径已失效'
        : '未复制，可能已变'
      : att.archived
        ? '已归档'
        : 'blob 库'
    branch.children.push(
      node(NODE_KINDS.attachment, label, {
        detail: [att.mime, durability].filter(Boolean).join(' · '),
        status: att.exists === false ? 'missing' : 'ok',
      }),
    )
  }
  return branch
}

/** Code state: branch, commits, dirty files. */
/**
 * Code state: the branch, recent commits, and changed files - each in its own
 * group, and files nested by directory.
 *
 * They used to be one flat row. Branch, commits and files are three different
 * kinds of fact, and listing them together read as a single list of similar
 * things: six commits looked like six files. Grouping says what each item is.
 *
 * Files are nested by folder because that is how a reader thinks about a change
 * set - "these five are all in src" - and a flat list of paths hides that.
 */
function stateBranch(git, cwdMissing, cwd) {
  if (cwdMissing) {
    return node(NODE_KINDS.state, '工作目录已不存在', {
      detail: cwd || '',
      status: 'missing',
    })
  }
  if (!git) return null

  const children = []

  if (git.branch) {
    children.push(node(NODE_KINDS.state, '分支', {
      detail: git.branch,
      children: [],
    }))
  }

  const commits = git.recentCommits ?? []
  if (commits.length > 0) {
    children.push(
      node(NODE_KINDS.state, '最近提交', {
        detail: `${commits.length} 个`,
        children: commits.map((c) => node(NODE_KINDS.state, c)),
      }),
    )
  }

  const status = git.status ?? []
  if (status.length === 0) {
    children.push(node(NODE_KINDS.state, '工作区干净', { status: 'ok' }))
  } else {
    children.push(
      node(NODE_KINDS.state, '未提交改动', {
        detail: `${status.length} 个文件`,
        children: filesByDirectory(status),
      }),
    )
  }

  if (children.length === 0) return null
  return node(NODE_KINDS.state, '代码状态', { children })
}

/**
 * Nest a list of `git status` lines by directory.
 *
 * Lines look like ` M src/server.js` or `?? vendor/`. The status code is kept in
 * the label because a modification and an untracked file are different things.
 *
 * Only the directory is grouped, not the whole path: `src/a/b.js` hangs under
 * `src/a`, which is the level a reader scans for. Deeper nesting would make the
 * map taller without adding information.
 */
function filesByDirectory(lines) {
  const dirs = new Map()
  for (const raw of lines) {
    const line = String(raw).trim()
    // `XY path`: two status columns, then the path.
    const match = /^(.{1,2})\s+(.+)$/.exec(line)
    const code = (match?.[1] ?? '').trim()
    const pathText = (match?.[2] ?? line).replace(/^"|"$/g, '')
    // `git status` prints an untracked directory as `vendor/`, with the trailing
    // slash. Splitting on the last slash would leave an empty file name, so a
    // trailing slash means the entry is itself a directory.
    const isDir = pathText.endsWith('/')
    const file = isDir ? pathText.slice(0, -1) : pathText
    const slash = file.lastIndexOf('/')
    const dir = slash === -1 ? '.' : file.slice(0, slash)
    const name = (slash === -1 ? file : file.slice(slash + 1)) + (isDir ? '/' : '')
    if (!dirs.has(dir)) dirs.set(dir, [])
    dirs.get(dir).push(node(NODE_KINDS.state, name || file, {
      detail: code || null,
      status: code.includes('D') ? 'missing' : 'dirty',
    }))
  }

  const out = []
  for (const [dir, files] of [...dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (dir === '.') {
      out.push(...files)
      continue
    }
    out.push(
      node(NODE_KINDS.state, `${dir}/`, {
        detail: `${files.length} 个`,
        children: files,
      }),
    )
  }
  return out
}

/** Tool usage counts, plus recent failures which are the interesting half. */
function toolBranch(tools) {
  if (!tools || (tools.counts ?? []).length === 0) return null
  const branch = node(NODE_KINDS.tool, '工具使用', {
    detail: `${tools.counts.reduce((sum, [, n]) => sum + n, 0)} 次`,
    children: tools.counts.map(([name, count]) => node(NODE_KINDS.tool, `${name} × ${count}`)),
  })
  for (const failure of tools.recentFailures ?? []) {
    branch.children.push(node(NODE_KINDS.tool, failure.split('\n')[0].slice(0, 80), { status: 'failed' }))
  }
  return branch
}

/**
 * The project layer: what earlier sessions on this project established.
 *
 * This is the part of the three-layer model (archive / wiki / packet) that a
 * single-session view cannot show on its own, and omitting it is actively
 * misleading: a decision made three sessions ago is not in this session's
 * summary, so the map would imply the project has less settled context than it
 * does.
 *
 * The session count is part of the label on purpose. "8 decisions" from one
 * session and "8 decisions" from six sessions are different evidence, and the
 * reader should be able to tell without opening the page.
 */
function wikiBranch(wiki) {
  if (!wiki || typeof wiki !== 'object') return null
  const decisions = Array.isArray(wiki.decisions) ? wiki.decisions : []
  const pending = Array.isArray(wiki.pending) ? wiki.pending : []
  if (decisions.length === 0 && pending.length === 0) return null

  const sessions = Number.isFinite(wiki.sessions) ? wiki.sessions : null
  const detail = [
    sessions && sessions > 1 ? `${sessions} 个会话累积` : '项目级',
    wiki.stale ? '可能过期' : null,
  ]
    .filter(Boolean)
    .join(' · ')

  const branch = node(NODE_KINDS.wiki, '项目知识（跨会话）', {
    detail: detail || null,
    children: [],
  })

  if (decisions.length > 0) {
    const group = node(NODE_KINDS.wiki, `已定决策 ${decisions.length}`, {
      children: decisions.map((text) => node(NODE_KINDS.wiki, text)),
    })
    branch.children.push(group)
  }
  if (pending.length > 0) {
    const group = node(NODE_KINDS.wiki, `未完成 ${pending.length}`, {
      children: pending.map((text) => node(NODE_KINDS.wiki, text)),
    })
    branch.children.push(group)
  }
  if (wiki.cwdMissing) {
    branch.children.push(node(NODE_KINDS.wiki, '工作目录已不存在', { status: 'missing' }))
  }

  return branch
}

/**
 * The compressed narrative: overview, then the parts behind it.
 *
 * This is the layer the map is for. The overview states the thread of the work -
 * what was done, what held up, what turned out to be a dead end - and every
 * entry can be followed down to the part it came from, and from there to the
 * exact turns in the archive.
 *
 * Parts with no summary are drawn with their turn range and the reason. A gap in
 * compression must look like a gap; leaving it out would read as "nothing
 * happened here".
 */
function narrativeBranch(compression) {
  if (!compression || !Array.isArray(compression.parts) || compression.parts.length === 0) return null

  const summarised = compression.parts.filter((p) => p.text).length
  const branch = node(NODE_KINDS.narrative, '脉络（压缩后）', {
    detail: `${summarised}/${compression.parts.length} 段 · 覆盖 ${compression.covered ?? '?'} 轮`,
    children: [],
  })

  if (compression.overview) {
    for (const section of overviewSections(compression.overview)) {
      branch.children.push(section)
    }
  }

  const partsNode = node(NODE_KINDS.part, `分段原文（${compression.parts.length} 段）`, {
    detail: '可展开到原始对话',
    children: [],
  })
  for (const part of compression.parts) {
    const leaf = node(NODE_KINDS.part, `第 ${part.index + 1} 段 · 第 ${part.startTurn}–${part.endTurn} 轮`, {
      // The range is the pointer. Without it a part is an unattributed claim.
      range: [part.startTurn, part.endTurn],
      status: part.text ? 'ok' : 'failed',
      detail: part.text ? `${part.turns} 轮已压缩` : part.error || '未压缩',
      children: part.text ? partSectionNodes(part.text) : [],
    })
    partsNode.children.push(leaf)
  }
  branch.children.push(partsNode)

  return branch
}

/** Split an overview into its `##` sections, one node each. */
function overviewSections(text) {
  const out = []
  let current = null
  for (const line of String(text).split('\n')) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line)
    if (heading) {
      const label = heading[1].trim()
      const kind = /失误|走错|返工|错误|dead.?end/i.test(label)
        ? NODE_KINDS.note
        : /决策|决定/i.test(label)
          ? NODE_KINDS.decision
          : /未完成|待办/i.test(label)
            ? NODE_KINDS.pending
            : NODE_KINDS.narrative
      current = node(kind, label, { children: [] })
      out.push(current)
      continue
    }
    const item = /^\s*(?:[-*]|\d+[.)])\s+(.+)$/.exec(line)
    if (item) {
      if (!current) {
        current = node(NODE_KINDS.narrative, '脉络', { children: [] })
        out.push(current)
      }
      current.children.push(node(NODE_KINDS.narrative, item[1].replace(/\*\*/g, '').trim()))
    }
  }
  return out.filter((n) => n.children.length > 0 || n.label)
}

/** The sections of one part summary, as child nodes. */
function partSectionNodes(text) {
  return overviewSections(text).map((n) => ({ ...n, kind: n.kind === NODE_KINDS.narrative ? NODE_KINDS.part : n.kind }))
}

/** Other sessions on the same project - the "where else to look" branch. */
function relatedBranch(related) {
  if (!Array.isArray(related) || related.length === 0) return null
  const branch = node(NODE_KINDS.related, '相关会话', {
    detail: `${related.length} 个`,
    children: [],
  })
  for (const item of related) {
    branch.children.push(
      node(NODE_KINDS.related, item.title || `${item.harness}:${item.id}`, {
        detail: `${item.harness} · ${item.turns ?? '?'} 轮`,
        ref: { harness: item.harness, id: item.id },
      }),
    )
  }
  return branch
}
