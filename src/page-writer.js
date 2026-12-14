// Writing a project page from a compression that already exists.
//
// This lived in `bin/rakko-memo.js` as a closure over the process-wide `config`, which
// meant the only caller that could write a page was a CLI command. The live layer needs
// it from inside the server, on a timer, so it moved here with `config` passed in - the
// same function, given the one thing it was reaching for.
//
// It calls no model. Everything it needs comes from the compression cached on an earlier
// explicit `digest`, plus the turns the store already holds. That is what makes it safe
// to run whenever a session moves.

import { buildPacket } from './packet.js'
import { writeWiki } from './wiki.js'
import { readCompressed } from './compress.js'

/**
 * The summary text a compression carries.
 *
 * Moved with the writer: the shape of a compression is this module's business, and the
 * fallback matters. A model that answered "no prior transcript to summarise" produced a
 * page whose summary was that sentence, which reads as content and is not.
 */
export function flattenOverview(compression) {
  if (compression?.overview) return compression.overview
  const parts = (compression?.parts ?? []).map((p) => p.text).filter(Boolean)
  if (parts.length === 0) return null
  const joined = parts.join('\n')
  if (/no (?:prior )?transcript to summar|nothing to summarise|我没有.*(?:对话|内容).*(?:压缩|总结)|没有可压缩/i.test(joined)) {
    return null
  }
  return joined
}

/**
 * Render and store one project page for a session with a cached compression.
 *
 * `compression` is passed through to the page front matter so a reader can tell which
 * compression the summary came from and when it was taken.
 */
export async function writeCachedPage(config, store, session, cached, { maxTurns = 400 } = {}) {
  const turns = store.turnsFor(session.key, { maxTurns }) || []
  const packet = await buildPacket({
    session,
    turns,
    config,
    summarizer: null,
    target: 'digest',
    sessions: store.sessions,
    turnCounts: new Map(),
  })
  return writeWiki({
    session,
    turns,
    summary: flattenOverview(cached),
    packet,
    config,
    compression: { ...cached, compressedAt: cached.compressedAt ?? null },
  })
}

/** The cached compression for a session, or null when there is none to use. */
export function cachedCompression(config, session) {
  try {
    // `updatedAt` is the anchor when there is no archive. Omitting it makes every
    // cache unverifiable and the function silently returns null.
    return readCompressed(config, session, null, session.updatedAt ?? null) ?? null
  } catch {
    return null
  }
}
