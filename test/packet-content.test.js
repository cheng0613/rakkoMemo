// What a handoff packet must contain about files and about how to look deeper.
//
// The packet is a briefing, not the whole record. But a briefing that omits
// that documents existed - or that a full transcript is available - is worse
// than brief: the agent either asks the user to re-send material that is still
// on disk, or works from a summary while believing it is the whole story.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPacket } from '../src/packet.js'

const SESSION = {
  id: 'ses_abc123',
  harness: 'opencode',
  title: 'big project',
  cwd: null,
  model: 'x',
}

function att(extra) {
  return { kind: 'attachment', attachment: { name: 'doc.docx', source: 'path', path: 'C:\\gone\\doc.docx', ...extra } }
}

async function packetFor(turns, session = SESSION) {
  // No summarizer: the deterministic fallback is what the packet always has,
  // and it keeps these tests independent of any provider.
  return buildPacket({ session, turns, config: {} })
}

test('an attachment the session was given is named in the packet', () => {
  // The defect: attachments never appeared at all, so a session with ten
  // uploaded files produced a packet that did not mention one of them.
  return packetFor([{ role: 'user', at: 1, parts: [{ kind: 'user', text: '总结这些' }, att({})] }]).then((p) => {
    assert.match(p.markdown, /## 上传的文档与图片/)
    assert.match(p.markdown, /doc\.docx/)
  })
})

test('a path-only attachment says plainly that it was not copied', async () => {
  // Must use a file that actually exists, otherwise the packet correctly
  // reports it as dead and the "not copied" wording is never reached.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-att2-'))
  const file = path.join(dir, 'doc.docx')
  fs.writeFileSync(file, 'x')
  const p = await packetFor([{ role: 'user', at: 1, parts: [att({ path: file })] }])
  assert.match(p.markdown, /未复制到归档/)
  assert.match(p.markdown, /可能已被修改或删除/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a path attachment whose file is gone is reported as dead', async () => {
  // Saying "reference, may have changed" when the file is definitely missing
  // would send the agent looking for something that cannot be found.
  const p = await packetFor([{ role: 'user', at: 1, parts: [att({ path: `C:\\definitely-missing-${Date.now()}\\x.docx` })] }])
  assert.match(p.markdown, /路径已失效/)
  assert.match(p.markdown, /无法读取/)
})

test('an existing path attachment is not called dead', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-att-'))
  const file = path.join(dir, 'real.docx')
  fs.writeFileSync(file, 'x')
  const p = await packetFor([{ role: 'user', at: 1, parts: [att({ path: file })] }])
  assert.ok(!/路径已失效/.test(p.markdown), 'a file that exists must not be reported dead')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an unnamed image is numbered, not shown as a raw hash', async () => {
  // A content-addressed store gives a name no human can read. Repeating a
  // 64-character hash five times tells the agent nothing about the material.
  const p = await packetFor([
    {
      role: 'tool',
      at: 1,
      parts: [
        {
          kind: 'attachment',
          attachment: {
            name: '9e009a3989e77b98b993d941fdd0166d291c899e4b7c9952128799ff8f3a5946.jpg',
            mime: 'image/jpeg',
            source: 'blobUrl',
            url: 'cindy-media://blobs/9e009a3989e77b98b993d941fdd0166d291c899e4b7c9952128799ff8f3a5946.jpg',
          },
        },
      ],
    },
  ])
  assert.match(p.markdown, /图片 #1/)
  assert.ok(!/9e009a3989e77b/.test(p.markdown), 'the raw hash must not be used as the name')
})

test('a blobUrl attachment is not called "not archived"', async () => {
  // The archive does copy these. The packet cannot see that, so claiming the
  // opposite would be a false statement about the material.
  const p = await packetFor([
    {
      role: 'tool',
      at: 1,
      parts: [
        {
          kind: 'attachment',
          attachment: { name: 'x.jpg', mime: 'image/jpeg', source: 'blobUrl', url: 'cindy-media://blobs/aa.jpg' },
        },
      ],
    },
  ])
  assert.ok(!/未归档/.test(p.markdown), 'must not claim a blobUrl was not archived')
  assert.match(p.markdown, /写归档时复制进归档/)
})

test('the attachment list does not paste file contents', async () => {
  // The whole point of the archive is that the packet stays small. A snapshot
  // inlined here would undo that.
  const p = await packetFor([
    {
      role: 'user',
      at: 1,
      parts: [
        {
          kind: 'attachment',
          attachment: { name: 'notes.md', source: 'path+content', text: 'SECRET BODY THAT MUST NOT BE INLINED', path: 'C:\\x\\notes.md' },
        },
      ],
    },
  ])
  assert.ok(!p.markdown.includes('SECRET BODY THAT MUST NOT BE INLINED'), 'the body must not be inlined')
  assert.match(p.markdown, /notes\.md/, 'the name must still appear')
})

test('duplicate attachments from retried turns are listed once', async () => {
  const one = att({})
  const p = await packetFor([
    { role: 'user', at: 1, parts: [one] },
    { role: 'user', at: 2, parts: [one] },
  ])
  const occurrences = (p.markdown.match(/doc\.docx/g) || []).length
  assert.equal(occurrences, 1, 'the same file must not be listed twice')
})

/* ------------------------------------------------------- how to go deeper */

test('the packet tells the agent how to query the archive', async () => {
  // Without this the tools exist but are undiscoverable, and the agent treats
  // the summary as complete.
  const p = await packetFor([{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }])
  assert.match(p.markdown, /## 如何深入/)
  assert.match(p.markdown, /relay_search/)
  assert.match(p.markdown, /relay_archive/)
  assert.match(p.markdown, /relay_archive_list/)
})

test('the archive commands carry this session and harness', async () => {
  // An example the agent has to fill in itself is one it may get wrong.
  const p = await packetFor([{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }])
  assert.match(p.markdown, /harness="opencode"/)
  assert.match(p.markdown, /session="ses_abc123"/)
})

test('the packet warns not to read the whole archive at once', async () => {
  const p = await packetFor([{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }])
  assert.match(p.markdown, /不要一次性读取/)
})

test('the keyword limitation is stated where the agent will read it', async () => {
  // Same reason as the tool description: an agent that expects semantic search
  // concludes the archive has nothing and gives up.
  const p = await packetFor([{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }])
  assert.match(p.markdown, /同义词搜不到/)
})

test('the quoted-excerpt heading states the real number of turns', async () => {
  // A heading that says "6 turns" above two quoted turns is a small lie that
  // makes the reader distrust the rest of the numbers.
  const p = await packetFor([
    { role: 'user', at: 1, parts: [{ kind: 'user', text: 'one' }] },
    { role: 'assistant', at: 2, parts: [{ kind: 'assistant', text: 'two' }] },
  ])
  const heading = p.markdown.match(/## 关键 (\d+) 轮原文/)
  assert.ok(heading, 'the heading must exist')
  const quoted = (p.markdown.match(/^\*\*(user|assistant)\*\*$/gm) || []).length
  assert.equal(Number(heading[1]), quoted, 'the heading must match what is actually quoted')
})

test('a packet with no attachments has no empty section', async () => {
  const p = await packetFor([{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }])
  assert.ok(!/## 上传的文档与图片/.test(p.markdown), 'no section when there is nothing to list')
})

test('the attachment count is returned to the caller', async () => {
  const p = await packetFor([{ role: 'user', at: 1, parts: [att({})] }])
  assert.equal(p.attachments, 1)
})

/* ----------------------------------------------- structure stays intact */

/**
 * The packet's own `##` headings, ignoring anything inside a code fence.
 *
 * Quoted turns are fenced, so a `##` inside one is the document's heading and
 * not a section of the packet. Counting it as one would report a leak that is
 * not there - which is how a false alarm gets mistaken for a real bug.
 */
function topLevelSections(markdown) {
  const sections = []
  let fence = null
  for (const line of markdown.split('\n')) {
    const open = /^(`{3,})/.exec(line)
    if (open) {
      if (!fence) fence = open[1]
      else if (line.trim() === fence) fence = null
      continue
    }
    if (!fence && /^## /.test(line)) sections.push(line)
  }
  return { sections, balanced: !fence }
}

test('a quoted turn containing a fence does not break the packet', async () => {
  // A pasted document or diff can contain ```. If the wrapper closed early,
  // everything after it - including the document's `##` headings - would escape
  // into the packet's own structure.
  const p = await packetFor([
    { role: 'user', at: 1, parts: [{ kind: 'user', text: 'see\n```js\nconst x = 1\n```\n## 文档里的标题' }] },
  ])
  const { sections, balanced } = topLevelSections(p.markdown)
  assert.ok(balanced, 'the fence must be closed')
  assert.ok(
    !sections.some((s) => s.includes('文档里的标题')),
    'a heading inside the quoted turn must not become a packet section',
  )
})

test('the wrapper fence is longer than any fence in the quoted text', async () => {
  const p = await packetFor([{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'a```b````c' }] }])
  // Longest run inside is 4, so the wrapper must be at least 5.
  assert.match(p.markdown, /`{5}/, 'the fence must outgrow the content')
})

test('a document pasted into a turn does not become packet sections', async () => {
  // The real case: an assistant pasted a whole document with its own `一、二、三`
  // headings. Those must stay inside the quote.
  const doc = '## 一、文档性质\n正文\n## 二、产品全景\n正文'
  const p = await packetFor([{ role: 'assistant', at: 1, parts: [{ kind: 'assistant', text: doc }] }])
  const { sections } = topLevelSections(p.markdown)
  assert.ok(!sections.some((s) => s.includes('文档性质')), 'the document heading leaked into the packet')
})

test('the summary\'s own headings are demoted below the packet\'s', async () => {
  // The model writes `## 目标` and `## 已定决策` itself. At the same level as
  // the packet's sections they read as packet structure and duplicate it.
  const { buildPacket: build } = await import('../src/packet.js')
  const withSummary = await build({
    session: SESSION,
    turns: [{ role: 'user', at: 1, parts: [{ kind: 'user', text: 'hi' }] }],
    config: {},
    summarizer: { available: true, summarize: async () => ({ ok: true, text: '## 目标\n做点什么\n## 已定决策\n- 一个决定' }) },
  })
  const { sections } = topLevelSections(withSummary.markdown)
  assert.ok(!sections.includes('## 目标'), 'the summary heading must not sit at packet level')
  assert.match(withSummary.markdown, /### 目标/, 'it is demoted, not removed')
  assert.match(withSummary.markdown, /做点什么/, 'its content is kept')
})

test('the quoted-excerpt heading matches the number really quoted', async () => {
  // A heading saying 6 above one quoted turn is a small lie, and it undermines
  // every other number in the packet.
  const p = await packetFor([
    { role: 'user', at: 1, parts: [{ kind: 'user', text: 'one' }] },
    { role: 'assistant', at: 2, parts: [{ kind: 'assistant', text: 'two' }] },
    { role: 'user', at: 3, parts: [{ kind: 'user', text: 'three' }] },
  ])
  const heading = p.markdown.match(/## 关键 (\d+) 轮原文/)
  assert.ok(heading)
  const quoted = p.markdown.split('\n').filter((l) => /^\*\*(user|assistant)\*\*$/.test(l)).length
  assert.equal(Number(heading[1]), quoted)
})
