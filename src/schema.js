// Normalized session model. Every adapter, however it reads its harness,
// must produce these shapes. This is the only vocabulary the rest of the
// system (status machine, packet builder, injectors, UI) understands.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { expandPlaceholders } from './glob.js'

/** @typedef {'user'|'assistant'|'reasoning'|'tool_call'|'tool_result'|'patch'|'meta'|'attachment'} PartKind */

/**
 * @typedef {Object} Part
 * @property {PartKind} kind
 * @property {string} [text]      Rendered text for text/reasoning/tool_result/meta.
 * @property {string} [tool]      Tool name for tool_call/tool_result.
 * @property {unknown} [input]    Tool input payload.
 * @property {boolean} [error]    True when a tool result represents a failure.
 * @property {Attachment} [attachment]  Present only when kind === 'attachment'.
 */

/**
 * A static resource the user or the agent put into the conversation: an
 * uploaded image, a Word document, a PPT.
 *
 * `text` is deliberately left empty. Base64 payloads are large (a single
 * screenshot is ~170 KB), and putting them in `text` would blow the transcript
 * budget, poison the LLM input and make the handoff packet unreadable. The
 * bytes live in a content-addressed blob store; the part carries only metadata
 * and a pointer.
 *
 * @typedef {Object} Attachment
 * @property {string} [name]          Display name, e.g. "plan.pptx".
 * @property {string} [mime]          MIME type when the harness records one.
 * @property {number} [size]          Size in bytes of the decoded payload.
 * @property {string} [path]          Source path, when the harness records one.
 * @property {'inline'|'path'|'path+content'} source  How the bytes were stored.
 * @property {string} [sha256]        Content hash, used to deduplicate blobs.
 * @property {string} [data]          Base64 payload for `inline` sources. Never
 *                                    rendered, never sent to the model.
 * @property {string} [text]          Extracted text for `path+content` sources.
 */

/**
 * @typedef {Object} Turn
 * @property {string} role        'user' | 'assistant' | 'system' | 'tool'
 * @property {number} [at]        Epoch milliseconds.
 * @property {Part[]} parts
 */

/**
 * @typedef {Object} Session
 * @property {string} id
 * @property {string} harness     Manifest id, e.g. 'cindy', 'opencode'.
 * @property {string} [engine]    Sub-agent inside the harness, e.g. Cindy's agent_kind.
 * @property {string} [title]
 * @property {string} [cwd]
 * @property {string} [model]
 * @property {number} [contextUsed]   Tokens currently occupying the context window.
 * @property {number} [contextLimit]  Context window size, when known.
 * @property {number} [tokensTotal]   Cumulative tokens billed for the session.
 * @property {number} [cost]          Cumulative cost, when known.
 * @property {number} [updatedAt]     Epoch milliseconds.
 * @property {string} [sourceFile]    Absolute path the session was read from.
 */

export const PART_KINDS = [
  'user',
  'assistant',
  'reasoning',
  'tool_call',
  'tool_result',
  'patch',
  'meta',
  'attachment',
]

/** Roles that carry no conversation content and should not reach a handoff. */
export const NOISE_ROLES = new Set(['meta'])

export function makePart(kind, fields = {}) {
  if (!PART_KINDS.includes(kind)) throw new Error(`unknown part kind: ${kind}`)
  const part = { kind }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== '') part[key] = value
  }
  return part
}

/** Drop nulls from a Part list; several mappers return null for noise blocks. */
export function compactParts(parts) {
  return parts.filter(Boolean)
}

/** Normalize a harness role string into our turn role. */
export function normalizeRole(role) {
  switch (String(role || '').toLowerCase()) {
    case 'user':
    case 'human':
      return 'user'
    case 'assistant':
    case 'model':
    case 'ai':
      return 'assistant'
    case 'system':
      return 'system'
    case 'tool':
    case 'toolresult':
    case 'tool_result':
      return 'tool'
    default:
      return 'meta'
  }
}

/**
 * Convert a possibly-string, possibly-block-array content field into Parts.
 * Block shapes differ per harness (Anthropic-style `tool_use`, pi-style
 * `toolCall`, plain `{type:'text'}`), so this accepts all of them.
 */
export function partsFromContent(content, role, attachments) {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return compactParts([textToParts(content, role)])
  if (!Array.isArray(content)) {
    if (typeof content === 'object') return compactParts([partFromBlock(content, role, attachments)])
    return []
  }
  const parts = []
  for (const block of content) {
    const part = partFromBlock(block, role, attachments)
    if (part) parts.push(part)
  }
  return parts
}function textToParts(text, role) {
  const trimmed = String(text)
  if (trimmed.trim() === '') return null
  if (role === 'tool') return makePart('tool_result', { text: trimmed })
  if (role === 'user') return makePart('user', { text: trimmed })
  if (role === 'system') return makePart('meta', { text: trimmed })
  return makePart('assistant', { text: trimmed })
}

function partFromBlock(block, role, attachments) {
  if (typeof block === 'string') return textToParts(block, role)
  if (!block || typeof block !== 'object') return null

  const type = String(block.type || '')

  // Attachments are declared per manifest rather than hardcoded here, because
  // the shape depends on the block type and not on the harness: pi inlines
  // base64, Claude records a path plus the full text. Adding a harness that
  // stores uploads a third way should be a JSON change, not a code change.
  const declared = attachments?.types?.[type]
  if (declared) return attachmentPart(block, declared)

  switch (type) {
    case 'text':
      // A bare text block on a tool turn is the tool's output, not speech.
      return textToParts(block.text ?? '', role)
    case 'thinking':
    case 'reasoning':
      return makePart('reasoning', { text: block.thinking ?? block.text })
    case 'tool_use':
    case 'toolCall':
    case 'tool-call':
      return makePart('tool_call', {
        // OpenAI-style blocks name the tool `toolName` and pass `args`.
        tool: block.name ?? block.toolName,
        input: block.input ?? block.arguments ?? block.args,
        text: block.id ?? block.toolCallId,
      })
    case 'tool_result':
    case 'toolResult':
    case 'tool-result':
      return makePart('tool_result', {
        tool: block.name ?? block.toolName,
        text: stringifyContent(block.content ?? block.output ?? block.text ?? block.result),
        error: Boolean(block.is_error || block.isError),
      })
    case 'patch':
      return makePart('patch', { text: stringifyContent(block.files ?? block.patch ?? block) })
    case 'step-start':
    case 'step-finish':
      return null
    default:
      if (typeof block.text === 'string') return textToParts(block.text, role)
      return null
  }
}
/** Flatten nested content (string | array | object) into readable text. */
export function stringifyContent(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => stringifyContent(item))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (typeof value.output === 'string') return value.output
    return JSON.stringify(value)
  }
  return String(value)
}

/**
 * Build an attachment Part from a block, following the manifest declaration.
 *
 * `spec` describes where the bytes live:
 *   { source: 'inline' }         - base64 in the block (pi images)
 *   { source: 'path+content' }   - a path plus the full text (Claude files)
 *   { source: 'path' }           - only a path (a tool read a project file)
 *
 * `pathOnly` blocks are *not* copied by the archiver. Those are the user's own
 * project files, and copying them would break the rule that sessionbus never
 * writes into a user project. It records the path and a hash instead, so a
 * later agent can tell whether the file it finds is the one that was read.
 */
function attachmentPart(block, spec) {
  const data = spec.dataPath ? getPath(block, spec.dataPath) : undefined
  const text = spec.textPath ? getPath(block, spec.textPath) : undefined
  const path = spec.pathPath ? getPath(block, spec.pathPath) : undefined
  const url = spec.urlPath ? getPath(block, spec.urlPath) : undefined
  const name =
    (spec.namePath ? getPath(block, spec.namePath) : undefined) ??
    (typeof block.filename === 'string' ? block.filename : undefined) ??
    (typeof path === 'string' ? basename(path) : undefined)

  const mime = spec.mimePath ? getPath(block, spec.mimePath) : (block.mimeType ?? block.media_type ?? block.mime)

  const attachment = {
    // An inline image often has no filename at all. Rather than show
    // "(unnamed)", fall back to something the user can recognise.
    name: name || (typeof mime === 'string' ? `image.${mimeExt(mime)}` : undefined),
    mime,
    source: spec.source,
  }

  if (spec.source === 'inline' && typeof data === 'string') {
    attachment.data = data
    attachment.size = base64Size(data)
    attachment.sha256 = sha256Hex(Buffer.from(data, 'base64'))
  } else if (spec.source === 'path+content' && typeof text === 'string') {
    attachment.text = text
    attachment.size = Buffer.byteLength(text, 'utf8')
    attachment.sha256 = sha256Hex(Buffer.from(text, 'utf8'))
    if (typeof path === 'string') attachment.path = path
  } else if (spec.source === 'path' && typeof path === 'string') {
    attachment.path = path
  } else if (spec.source === 'blobUrl' && typeof url === 'string') {
    // A payload the harness keeps in its own content-addressed store and refers
    // to by URL. Nothing is inlined, so the bytes are resolved later against
    // the store the manifest declares - see resolveBlobUrl().
    attachment.url = url
  } else {
    // The declaration did not match the block. Returning null would silently
    // drop the resource again, which is the bug this whole change exists to fix,
    // so keep it as an unclassified attachment and let the caller see it.
    attachment.source = 'unknown'
    if (typeof path === 'string') attachment.path = path
    if (typeof url === 'string') attachment.url = url
  }

  return makePart('attachment', { attachment })
}

/**
 * Resolve a harness-hosted blob URL to a file on disk.
 *
 * The manifest declares the scheme and the store layout, so a harness that
 * shards differently is a JSON change rather than new code:
 *
 *   blobStore: {
 *     dir: "{appData}/Cindy/cindy-media/blobs",
 *     scheme: "cindy-media://blobs/",
 *     shard: 2            // leading hex chars used as a subdirectory
 *   }
 *
 * The digest in the URL is treated as a *hint*, never as the address. The bytes
 * are re-hashed on read, because a store that disagrees with its own names would
 * otherwise let an archive claim a hash it never verified.
 *
 * Returns null when the payload cannot be located - a missing blob must stay
 * visible as a reference rather than become a silent empty attachment.
 */
export function resolveBlobUrl(url, blobStore, env = process.env) {
  if (!blobStore?.dir || !blobStore?.scheme) return null
  const value = String(url)
  if (!value.startsWith(blobStore.scheme)) return null

  const rest = value.slice(blobStore.scheme.length)
  // Only a plain `<hex>.<ext>` name may follow. This is the one place a manifest
  // value reaches the filesystem, so traversal is rejected rather than sanitised.
  const match = /^([0-9a-f]{16,})(?:\.([A-Za-z0-9]{1,8}))?$/.exec(rest)
  if (!match) return null
  const [, digest, ext] = match

  const dir = expandPlaceholders(blobStore.dir, env)
  const shard = Number.isInteger(blobStore.shard) ? blobStore.shard : 0
  const candidates = []
  const base = shard > 0 ? path.join(dir, digest.slice(0, shard), digest) : path.join(dir, digest)
  if (ext) candidates.push(`${base}.${ext}`)
  else for (const e of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'txt', 'md']) candidates.push(`${base}.${e}`)

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      /* try the next extension */
    }
  }
  return null
}

/** Read a dotted path off an object, tolerating a missing branch. */
function getPath(obj, dotted) {
  let node = obj
  for (const key of String(dotted).split('.')) {
    if (node === null || node === undefined || typeof node !== 'object') return undefined
    node = node[key]
  }
  return node
}

function basename(p) {
  const parts = String(p).split(/[\\/]/)
  return parts[parts.length - 1] || String(p)
}

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
}

/** Extension for a MIME type, falling back to the subtype. */
export function mimeExt(mime) {
  const m = String(mime).split(';')[0].trim().toLowerCase()
  if (MIME_EXT[m]) return MIME_EXT[m]
  const sub = m.split('/')[1]
  return sub ? sub.replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin' : 'bin'
}

/** Decoded byte length of a base64 string, without decoding it. */
function base64Size(b64) {
  const clean = String(b64).replace(/[\s=]/g, '')
  return Math.floor((clean.length * 3) / 4)
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** Plain-text rendering of a turn, used by the packet builder and the UI. */
export function renderTurn(turn) {
  const lines = []
  for (const part of turn.parts) {
    switch (part.kind) {
      case 'tool_call':
        lines.push(`[tool ${part.tool || '?'}] ${compactJson(part.input)}`)
        break
      case 'tool_result':
        lines.push(`[result${part.error ? ' error' : ''}] ${truncate(part.text || '', 2000)}`)
        break
      case 'reasoning':
        lines.push(`[thinking] ${part.text || ''}`)
        break
      case 'attachment':
        lines.push(describeAttachment(part.attachment))
        break
      default:
        lines.push(part.text || '')
    }
  }
  return lines.filter(Boolean).join('\n')
}

/** One-line, human-readable form of an attachment. Never includes payload bytes. */
export function describeAttachment(attachment) {
  if (!attachment) return '[attachment]'
  const name = attachment.name || attachment.path || '(unnamed)'
  const bits = []
  if (attachment.mime) bits.push(attachment.mime)
  if (attachment.size) bits.push(formatBytes(attachment.size))
  const suffix = bits.length ? ` (${bits.join(', ')})` : ''
  // The source matters: an inline payload survived only in the transcript, while
  // a path-only reference points at a file that may have changed or vanished.
  const origin =
    attachment.source === 'inline'
      ? ' [inline]'
      : attachment.source === 'path'
        ? ` [path: ${attachment.path}]`
        : ''
  return `[attachment] ${name}${suffix}${origin}`
}

export function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function compactJson(value, limit = 600) {
  if (value === undefined || value === null) return ''
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return truncate(text, limit)
}

export function truncate(text, limit) {
  const str = String(text ?? '')
  if (str.length <= limit) return str
  return `${str.slice(0, limit)}… (+${str.length - limit} chars)`
}

/** Fraction of the context window in use, or null when unknown. */
export function contextRatio(session) {
  if (!session.contextLimit || session.contextLimit <= 0) return null
  if (session.contextUsed === undefined || session.contextUsed === null) return null
  return session.contextUsed / session.contextLimit
}
