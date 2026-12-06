// The "read the wiki first" pointer.
//
// Why this exists: the wiki is the one delivery channel that works for every
// harness, because every coding agent can read a file even when it has no
// programmatic way to create a session. But an agent does not know the wiki is
// there. Someone has to say so, and the only way to say it is in the first
// message of the new session.
//
// So the handoff is a two-step thing: the packet carries the context, and this
// pointer tells the agent where the rest lives. Copying a short pointer beats
// pasting a 13KB packet, which is why it is worth having as its own action.

import fs from 'node:fs'
import path from 'node:path'
import { readWiki, wikiRoot } from './wiki.js'

/**
 * The sentence to paste at the start of a new agent session.
 *
 * Written for an agent, not for a human: it says what to read and what to
 * distrust. The staleness warning is deliberate - a wiki outlives the session
 * that wrote it, so an agent that trusts it blindly will act on a page that
 * describes code that no longer exists.
 *
 * @param {object} config
 * @param {{ project?: string }} [options]
 * @returns {{ text: string, indexFile: string, exists: boolean, projects: number }}
 */
export function wikiPointer(config, options = {}) {
  const wiki = readWiki(config)
  const indexFile = wiki.indexFile
  const exists = Boolean(wiki.index)

  // A path the agent cannot find is worse than no instruction at all, so an
  // absent wiki says so plainly instead of pointing at a missing file.
  if (!exists) {
    return {
      text:
        `（sessionbus 还没有 wiki。）\n` +
        `先运行 sessionbus handoff --key <harness>:<id> 生成一份交接包，再让我读 ${wikiRoot(config)}/INDEX.md。`,
      indexFile,
      exists: false,
      projects: 0,
    }
  }

  const lines = []
  lines.push(`开始之前请先读取 ${indexFile}。`)
  lines.push('')
  lines.push('这是 sessionbus 维护的跨会话索引，记录了之前在这个项目上做过的决策、已知问题和未完成的工作。')

  if (options.project) {
    const page = path.join(wiki.root, 'projects', `${options.project}.md`)
    if (fs.existsSync(page)) {
      lines.push(`本项目对应的页面是 ${page}，请一并读取。`)
    }
  }

  lines.push('')
  lines.push('注意：这些内容由过去的会话自动生成并已脱敏，但可能已经过期。')
  lines.push('动手改代码之前，请先核对当前代码的实际状态，不要假设页面里描述的文件还存在。')

  return { text: lines.join('\n'), indexFile, exists: true, projects: wiki.projects.length }
}
