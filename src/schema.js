// Normalized session model. Every adapter, however it reads its harness,
// must produce these shapes. This is the only vocabulary the rest of the
// system (status machine, packet builder, injectors, UI) understands.

/** @typedef {'user'|'assistant'|'reasoning'|'tool_call'|'tool_result'|'patch'|'meta'} PartKind */

/**
 * @typedef {Object} Part
 * @property {PartKind} kind
 * @property {string} [text]      Rendered text for text/reasoning/tool_result/meta.
 * @property {string} [tool]      Tool name for tool_call/tool_result.
 * @property {unknown} [input]    Tool input payload.
 * @property {boolean} [error]    True when a tool result represents a failure.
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
export function partsFromContent(content, role) {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return compactParts([textToParts(content, role)])
  if (!Array.isArray(content)) {
    if (typeof content === 'object') return compactParts([partFromBlock(content, role)])
    return []
  }
  const parts = []
  for (const block of content) {
    const part = partFromBlock(block, role)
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

function partFromBlock(block, role) {
  if (typeof block === 'string') return textToParts(block, role)
  if (!block || typeof block !== 'object') return null

  const type = String(block.type || '')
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
      default:
        lines.push(part.text || '')
    }
  }
  return lines.filter(Boolean).join('\n')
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
