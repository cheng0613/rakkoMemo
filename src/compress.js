// Hierarchical compression.
//
// The packet used to hand the model a truncated transcript: 35% of the head and
// 65% of the tail, with the middle deleted. On a real 415-turn session that meant
// the model never saw most of the conversation, so nothing in the middle could
// be summarised, judged, or even mentioned. And once the summary was produced,
// the process behind it was gone - there was no way to ask "which step went
// wrong" because the steps no longer existed in any processed form.
//
// This compresses in layers instead, and every layer keeps a pointer back:
//
//   turns        the archive, unchanged and complete
//     ↓ split into chunks at natural boundaries
//   chunks       each summarised on its own, tagged with [startTurn, endTurn]
//     ↓
//   overview     one summary of the chunk summaries
//
// The pointer is the whole point. A claim in the overview can be followed down to
// the chunk that made it, and from there to the exact turns in the archive. That
// is what makes "the map shows compressed content, and a control opens the
// original" possible at all.
//
// Compression is lossy and says so: each chunk states which turn range it covers,
// so a reader can see whether anything fell between the cracks.

import { dataDir } from './paths.js'
import { renderTurn } from './schema.js'

/** Target size of one chunk, in rendered characters. */
const DEFAULT_CHUNK_CHARS = 8000

/**
 * Split turns into chunks, breaking at natural boundaries.
 *
 * A boundary is where the user speaks. Starting a chunk mid-exchange splits a
 * question from its answer, and the summariser then describes half a thought -
 * which is worse than a slightly uneven chunk size.
 */
export function chunkTurns(turns, { maxChars = DEFAULT_CHUNK_CHARS } = {}) {
  const chunks = []
  let current = { startTurn: 0, endTurn: 0, turns: [], chars: 0 }

  const flush = () => {
    if (current.turns.length === 0) return
    chunks.push(current)
    current = { startTurn: 0, endTurn: 0, turns: [], chars: 0 }
  }

  for (const [index, turn] of turns.entries()) {
    const size = renderTurn(turn)?.length ?? 0
    const isUser = turn.role === 'user'

    // Break before a user turn once the chunk is full enough.
    if (current.turns.length > 0 && current.chars + size > maxChars && isUser) {
      flush()
    }

    if (current.turns.length === 0) current.startTurn = turn.index ?? index
    current.turns.push(turn)
    current.endTurn = turn.index ?? index
    current.chars += size

    // A single enormous turn still has to be flushed, or a session made of a few
    // huge tool outputs would become one chunk.
    if (current.chars >= maxChars * 2) flush()
  }
  flush()

  return chunks.map((chunk, i) => ({
    index: i,
    startTurn: chunk.startTurn,
    endTurn: chunk.endTurn,
    turns: chunk.turns,
    chars: chunk.chars,
  }))
}

/**
 * Run an async mapper over items with at most `limit` in flight.
 *
 * Results keep their input order. A rejected item never rejects the whole run:
 * compressing eight chunks should not lose seven because one gateway call failed,
 * and the caller records per-chunk failures anyway.
 */
export async function mapConcurrent(items, limit, mapper) {
  const out = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      out[index] = await mapper(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

/** Render one chunk for the summariser, bounded. */
export function renderChunk(chunk, { maxChars = DEFAULT_CHUNK_CHARS * 1.5 } = {}) {
  const parts = []
  for (const turn of chunk.turns) {
    const body = renderTurn(turn)
    if (!body) continue
    parts.push(`### ${turn.role}\n${body}`)
  }
  const full = parts.join('\n')
  if (full.length <= maxChars) return full
  // Trimming inside a chunk is still a loss, but a bounded one: the chunk's own
  // pointer says which turns it covers, so the reader knows to go and look.
  const half = Math.floor(maxChars / 2)
  return `${full.slice(0, half)}\n… [本段内 ${full.length - maxChars} 字符未展开] …\n${full.slice(-half)}`
}

const CHUNK_SYSTEM = `You are compressing part of a coding-agent session so it can be reviewed later.
Rules:
- Write in the same language the transcript uses.
- State only what appears in the transcript. If something is uncertain, write 未确认.
- Do not include secrets, keys, or tokens; write [已隐去] instead.
- Be concrete: file names, commands, versions, error text.

Output exactly these sections:

## 本段内容
One or two sentences: what happened in this part of the conversation.

## 决策
Bullets. Choices actually made here. Write 无 if none.

## 失误与返工
Bullets. Things that went wrong, approaches abandoned, or work the user asked to redo. Write 无 if none.
This is the most important section: it is what a later reader needs in order to avoid repeating a mistake.

## 离题内容
Bullets. Talk that was not about the project - unrelated questions, pasted credentials, small talk. Write 无 if none.

## 产物
Files created or modified, commands that mattered. Write 无 if none.`

const OVERVIEW_SYSTEM = `You are joining summaries of consecutive parts of one coding-agent session into a single overview.
Rules:
- Write in the same language the part summaries use.
- Preserve every concrete fact: file names, versions, error text.
- Keep the parts in order and name which part each conclusion comes from, like （第 3 段）.
- Never invent. Mark uncertainty as 未确认.

Output exactly these sections:

## 目标
What the session was ultimately trying to achieve.

## 脉络
Numbered list, in order. For each meaningful stretch of work: what was done, and whether it held up.
Call out wrong turns explicitly - a later reader needs to know what not to repeat.

## 已定决策
Bullets, with reasons when given.

## 未完成
Numbered list of what is genuinely still open.

## 应忽略的内容
Bullets. Unrelated talk, pasted secrets, dead ends. Write 无 if none.`

/**
 * Compress a session in two layers.
 *
 * Returns the chunk summaries and the overview, both with pointers. The caller
 * decides how deep to go: `reportMode` in the config could futurely stop at the
 * chunks, and nothing here assumes the overview exists.
 *
 * A model failure is not fatal. Chunks that could not be summarised are reported
 * as such with their turn range, so a gap in the map is visible rather than
 * silently absent.
 */
export async function compressSession({
  turns,
  summarizer,
  config,
  maxChars = DEFAULT_CHUNK_CHARS,
  language,
  concurrency = 4,
} = {}) {
  const chunks = chunkTurns(turns, { maxChars })
  const langLine = language ? `\nWrite in this language: ${language}` : ''

  const parts = []
  const failures = []

  if (!summarizer || !summarizer.available) {
    for (const chunk of chunks) {
      parts.push({
        index: chunk.index,
        startTurn: chunk.startTurn,
        endTurn: chunk.endTurn,
        text: null,
        turns: chunk.turns.length,
        chars: chunk.chars,
        error: 'no summarizer configured',
      })
    }
    return {
      parts,
      overview: null,
      failures,
      covered: 0,
      totalTurns: turns.length,
      compressedChars: 0,
      originalChars: chunks.reduce((sum, c) => sum + c.chars, 0),
    }
  }

  // Summarise the chunks concurrently.
  //
  // Sequentially this was most of the cost of a handoff: a 197-turn session is 18
  // chunks, and at ~2.9s per call that alone is a minute before the overview even
  // starts. Measured against the gateway, four calls in flight took 1.9s against
  // 1.6s for one - the work is latency-bound, not throughput-bound, so the
  // concurrency is close to free.
  //
  // Capped rather than unbounded: a project brief compresses several sessions at
  // once, and firing every chunk of every session at a shared gateway would turn
  // a latency win into a queue of timeouts. The cap is one session's share.
  const limited = await mapConcurrent(chunks, concurrency, async (chunk) => {
    const body = renderChunk(chunk)
    let result
    try {
      result = await summarizer.summarize(body, { system: CHUNK_SYSTEM + langLine })
    } catch (err) {
      result = { ok: false, error: err.message }
    }
    if (result?.ok) {
      return {
        index: chunk.index,
        startTurn: chunk.startTurn,
        endTurn: chunk.endTurn,
        text: result.text,
        turns: chunk.turns.length,
        chars: chunk.chars,
      }
    }
    const error = result?.error ?? 'summary failed'
    failures.push(`part ${chunk.index + 1}: ${error}`)
    return {
      index: chunk.index,
      startTurn: chunk.startTurn,
      endTurn: chunk.endTurn,
      text: null,
      turns: chunk.turns.length,
      chars: chunk.chars,
      error,
    }
  })

  // Results arrive in completion order; the parts must be in transcript order.
  parts.push(...limited.sort((a, b) => a.index - b.index))

  // The overview is only meaningful when there is more than one part; with a
  // single part it would be a summary of a summary for no benefit.
  let overview = null
  const summarised = parts.filter((p) => p.text)
  if (summarised.length > 1 && summarizer?.available) {
    // One implementation, also callable later: the overview is the layer that carries
    // `## 未完成`, and recovering a failed one must not mean recompressing the parts.
    const built = await buildOverview(parts, summarizer, { language })
    if (built.ok) overview = built.overview
    else failures.push(`overview: ${built.error ?? 'failed'}`)
  }

  return {
    // Every part covers a contiguous turn range, so the reader can always tell
    // what a claim rests on and where to look for the original.
    parts,
    overview,
    failures,
    covered: summarised.reduce((sum, p) => sum + p.turns, 0),
    totalTurns: turns.length,
    compressedChars: summarised.reduce((sum, p) => sum + (p.text?.length ?? 0), 0),
    originalChars: chunks.reduce((sum, c) => sum + c.chars, 0),
  }
}

/**
 * Build the overview for a compression whose parts already exist.
 *
 * `compressSession` writes the parts first and the overview second, and the second call
 * is the one that fails: measured on `cadence`, eleven parts landed and the overview came
 * back `juneyao-gateway: empty response`. The whole 342-turn session was ready except for
 * the only layer that carries `## 未完成` - so the project page had no unfinished items
 * even though the conversation was full of them.
 *
 * Recompressing to recover that would re-run eleven model calls to replace one. This
 * runs the one call, against the parts already on disk, and keeps everything else.
 *
 * Returns `{ ok, overview?, error? }`; the caller decides whether to write it back.
 */
export async function buildOverview(parts, summarizer, { language } = {}) {
  const summarised = (parts ?? []).filter((p) => p?.text)
  if (summarised.length < 2) {
    // One part is already a whole-session summary; an overview of it would be a summary
    // of a summary, which is what `compressSession` skips too.
    return { ok: false, error: 'fewer than two parts' }
  }
  if (!summarizer?.available) return { ok: false, error: 'no summarizer provider configured' }
  const langLine = language ? `\nWrite in this language: ${language}` : ''
  const joined = summarised
    .map((p) => `\n## 第 ${p.index + 1} 段（第 ${p.startTurn}–${p.endTurn} 轮）\n${p.text}`)
    .join('\n')
  try {
    const result = await summarizer.summarize(joined, { system: OVERVIEW_SYSTEM + langLine })
    if (result?.ok && result.text) return { ok: true, overview: result.text }
    return { ok: false, error: result?.error ?? 'empty response' }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

/* ------------------------------------------------------------- caching */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Where compressed results are kept. User level, beside the archive. */
export function compressCacheDir(config) {
  const dir = dataDir(config)
  return path.join(dir, 'compressed')
}

function cacheFile(config, session) {
  const safe = (v) => String(v ?? 'unknown').replace(/[^\w.-]/g, '_')
  return path.join(compressCacheDir(config), safe(session.harness), `${safe(session.id)}.json`)
}

/**
 * Read a cached compression, when it still matches the archive.
 *
 * Compressing a long session costs minutes of model time, so a viewer that
 * recompressed on every open would be unusable. The key includes the archive's
 * size and mtime: if the transcript changed, the cached layers describe a
 * conversation that no longer exists and must not be shown.
 */
export function readCompressed(config, session, archiveStat, updatedAt = null) {
  const file = cacheFile(config, session)
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'))

    // A cache is only valid if the thing it was made from is unchanged.
    //
    // With an archive, that is the archive's size and mtime. Without one - a
    // session that has never been handed off - it is the session's own update
    // time. Requiring an archive meant compression of an unarchived session was
    // thrown away, so every handoff recompressed it and background warming could
    // not help at all: the work was done and immediately discarded.
    if (archiveStat) {
      return cached.archiveSize === archiveStat.size && cached.archiveMtime === archiveStat.mtimeMs
        ? cached
        : null
    }
    if (updatedAt !== null && cached.sourceUpdatedAt !== null && cached.sourceUpdatedAt !== undefined) {
      return cached.sourceUpdatedAt === updatedAt ? cached : null
    }
    // Neither anchor available: the entry cannot be validated, so it is not used.
    return archiveStat === null && updatedAt === null ? cached : null
  } catch {
    return null
  }
}

/** Persist a compression result alongside the archive it describes. */
export function writeCompressed(config, session, result, archiveStat, updatedAt = null) {
  const file = cacheFile(config, session)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const payload = {
    version: 1,
    harness: session.harness,
    id: session.id,
    archiveSize: archiveStat?.size ?? null,
    archiveMtime: archiveStat?.mtimeMs ?? null,
    // The fallback anchor when there is no archive to bind to.
    sourceUpdatedAt: updatedAt ?? null,
    compressedAt: new Date().toISOString(),
    ...result,
  }
  // Temp file then rename: a crash mid-write would otherwise leave a truncated
  // cache that reads as a valid compression of nothing.
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8')
  fs.renameSync(tmp, file)
  return file
}
