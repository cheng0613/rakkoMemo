/**
 * Failures worth putting on a project page, and failures that are not.
 *
 * The previous version listed the first line of any error a tool returned. On the real
 * pages that produced this as the only "known problem" of a 1,426-turn project:
 *
 *   - {"status":"error","success":false,"result":{"type":"execute_command_result",
 *     "stdout":"\r\n> @css-pilot-course-review@0.14.0 build:type\r\n> vue-tsc --noEmit\r\n…
 *
 * A reader cannot tell what broke, whether it was fixed, or what to do. It is worse than
 * an empty section: it occupies the place where the answer should be.
 *
 * Measured across every session on this machine - 448 errors:
 *
 *   267  JSON envelopes, the payload with a human-readable line buried inside
 *    82  `Exit code N` with a compiler or shell message
 *    75  network / policy refusals ("Unable to verify if domain … is safe to fetch")
 *    24  input validation ("could not be parsed as JSON")
 *
 * And 274 of the 448 - 61% - were followed by the same tool succeeding, which means the
 * session fixed them. Those are work in progress, not project state.
 *
 * So this reports the residue: a failure that was never followed by that tool working,
 * that says something a person can act on, and that is not an environment refusal every
 * session on the machine shares.
 */

/** Errors that say nothing about this project - they would be identical everywhere. */
const ENVIRONMENTAL = [
  /Unable to verify if domain .* is safe to fetch/i,
  /enterprise security policies blocking/i,
  /permission to use this specific tool call/i,
  /User denied this tool call/i,
  /The user doesn't want to (?:proceed|take this action)/i,
  /Tool permission request failed/i,
  /could not be parsed as JSON/i,
  // Harness concurrency and approval plumbing. True of the tool being called, not of the
  // codebase it was called on.
  /^SESSION_RUNNING/i,
  /could not approve this tool call/i,
  /Auto-review denied this tool call/i,
  /The user dismissed this question/i,
  /ripgrep execution failed$/i,
  /InputValidationError/i,
  /command not found: (?:rg|fd|jq)\b/i,
]

/** Strip a wrapper down to the line that actually says what went wrong. */
function readableFailure(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null

  // A JSON envelope: the message is inside, and the envelope itself is noise. Harnesses
  // that report tool results as objects wrap even a one-line failure in a full payload.
  let body = raw
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      const inner = parsed?.result ?? parsed
      body = [inner?.stderr, inner?.error, inner?.message, inner?.stdout]
        .filter((v) => typeof v === 'string' && v.trim())
        .join('\n')
      if (!body.trim()) return null
    } catch {
      return null
    }
  }

  for (const re of ENVIRONMENTAL) if (re.test(body)) return null

  // `Exit code 1` alone is not a problem statement. Keep it only when a real message
  // follows on the same line - a compiler error, a stack frame, a shell message.
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^Exit code \d+$/.test(l) && !/^>/.test(l))

  // A Chinese line says as much in six characters as an English one does in twelve.
  // Counting characters without counting words dropped every CJK finding.
  const weight = (l) => (l.match(/[\u4e00-\u9fff]/g) || []).length + (l.match(/[A-Za-z]{2,}/g) || []).length
  const first = lines.find((l) => weight(l) >= 3) ?? null
  if (!first) return null
  // The wrapper's own bookkeeping, not a finding.
  if (/^\s*(?:at |File "|Traceback)/.test(first) && lines.length < 3) return null

  const text_ = first.replace(/\s+/g, ' ').slice(0, 150)
  if (/^Exit code \d+$/.test(text_)) return null
  return text_
}

/** Tool name of a result part, normalised, or null when the harness did not say. */
function toolName(part) {
  const n = part?.name ?? part?.tool ?? part?.toolName
  return typeof n === 'string' && n ? n.toLowerCase().replace(/[_-]+/g, '') : null
}

/**
 * The failures that are still true at the end of a transcript.
 *
 * Sorted by how many turns were spent after each one, oldest first: a failure nothing
 * recovered from and the session then moved past is the shape of a known problem, while
 * one on the last turn is just where the session stopped.
 */
export function lastingFailures(turns, limit = 6) {
  const out = []
  const seen = new Set()
  const list = turns ?? []

  for (let i = 0; i < list.length; i++) {
    for (const part of list[i].parts ?? []) {
      if (part.kind !== 'tool_result' || !part.error) continue
      const text = readableFailure(part.text)
      if (!text || seen.has(text)) continue

      // Did this same tool work later? Then the session dealt with it.
      const name = toolName(part)
      let recovered = false
      for (let j = i + 1; j < list.length && !recovered; j++) {
        for (const q of list[j].parts ?? []) {
          if (q.kind !== 'tool_result' || q.error) continue
          if (!name || toolName(q) === name) recovered = true
        }
      }
      if (recovered) continue

      seen.add(text)
      out.push({ text, at: i, after: list.length - i })
    }
  }

  // Most turns survived without a fix first.
  out.sort((a, b) => b.after - a.after)
  return out.slice(0, limit).map((f) => f.text)
}
