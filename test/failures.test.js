// Which tool failures belong on a project page.
//
// The old rule took the first line of any error. On the real pages that produced, as
// the only "known problem" of a 1,426-turn project:
//
//   - {"status":"error","success":false,"result":{"type":"execute_command_result",
//     "stdout":"\r\n> @css-pilot-course-review@0.14.0 build:type\r\n> vue-tsc --noEmit\r\n…
//
// Across every session on this machine it was 448 errors, of which 274 (61%) were
// followed by the same tool working - already fixed - and most of the rest were
// permission prompts and harness transport errors every project shares.

import test from 'node:test'
import assert from 'node:assert/strict'

import { lastingFailures } from '../src/failures.js'

const turn = (parts) => ({ parts })

/** A tool result part, with or without an error. */
const result = (name, text, error = false) => ({ kind: 'tool_result', name, text, error })

test('an error the same tool later recovers from is not a known problem', () => {
  // 61% of real errors. Listing them makes the page a log of work in progress.
  const turns = [
    turn([result('bash', 'Exit code 1\nsome compile error here', true)]),
    turn([result('bash', 'ok')]),
  ]
  assert.deepEqual(lastingFailures(turns), [])
})

test('an error nothing recovers from is reported', () => {
  // `bash` never succeeds again; other tools do, which does not count as recovery.
  const turns = [
    turn([result('bash', '找不到模块：./missing.js 被 src/index.js 引用', true)]),
    turn([result('read', 'ok')]),
    turn([result('write', 'ok')]),
  ]
  const found = lastingFailures(turns)
  assert.equal(found.length, 1)
  assert.match(found[0], /找不到模块/)
})

test('a JSON envelope is reduced to the line inside it', () => {
  // The exact shape that filled a real page. The envelope is harness bookkeeping; the
  // stderr inside it is the finding.
  const envelope = JSON.stringify({
    status: 'error',
    success: false,
    result: { type: 'execute_command_result', stdout: 'x', stderr: "error TS2345: Argument of type 'string' is not assignable" },
  })
  const turns = [turn([result('execute_command', envelope, true)])]
  const found = lastingFailures(turns)
  assert.equal(found.length, 1)
  assert.match(found[0], /TS2345/)
  assert.ok(!found[0].includes('{'), 'the envelope itself is gone')
})

test('permission and transport refusals are not project problems', () => {
  // These appear in every project's sessions on this machine, so putting them on one
  // project's page claims something false about that project.
  const noisy = [
    'Unable to verify if domain github.com is safe to fetch. This may be due to network restrictions',
    'The user rejected permission to use this specific tool call.',
    'User denied this tool call via Cindy: User denied',
    'Tool permission request failed: AbortError: Tool permission stream closed before response received',
    '<tool_use_error>InputValidationError: Bash was called with input that could not be parsed as JSON.',
    "The user doesn't want to proceed with this tool use.",
  ]
  for (const text of noisy) {
    assert.deepEqual(lastingFailures([turn([result('x', text, true)])]), [], text.slice(0, 40))
  }
})

test('a bare exit code carries no information and is dropped', () => {
  assert.deepEqual(lastingFailures([turn([result('bash', 'Exit code 1', true)])]), [])
  assert.deepEqual(lastingFailures([turn([result('bash', 'Exit code 2', true)])]), [])
})

test('the same failure is reported once', () => {
  const text = 'ENOENT: no such file or directory, open C:/proj/missing.json'
  const turns = [turn([result('read', text, true)]), turn([result('read', text, true)])]
  assert.equal(lastingFailures(turns).length, 1)
})

test('failures that survived more turns come first', () => {
  const early = turn([result('a', '早发生的真问题：配置文件字段名写错', true)])
  const late = turn([result('b', '晚发生的真问题：另一个文件也不存在', true)])
  const turns = [early, turn([result('x', 'ok')]), turn([result('y', 'ok')]), late]
  const found = lastingFailures(turns)
  assert.equal(found[0], '早发生的真问题：配置文件字段名写错')
})

test('the limit is respected', () => {
  const turns = Array.from({ length: 10 }, (_, i) => turn([result(`t${i}`, `不同的问题第 ${i} 个：文件不存在`, true)]))
  assert.equal(lastingFailures(turns, 3).length, 3)
})

test('harness concurrency and approval plumbing are not findings', () => {
  // Every one of these was produced by a real session on this machine, and every one is
  // about the tool being called - a second turn already running, an approval listener
  // that was not attached - rather than about the code the tool was working on.
  const plumbing = [
    'SESSION_RUNNING: Session 12755ac2-383d-4317-b9fb-114b085ee41c is already running a turn',
    'Cindy could not approve this tool call: no_listener_attached',
    'Cindy Auto-review denied this tool call: User intent requests checking CPU, memory, and disk',
    'The user dismissed this question',
    'ripgrep execution failed',
  ]
  for (const text of plumbing) {
    assert.deepEqual(lastingFailures([turn([result('x', text, true)])]), [], text.slice(0, 40))
  }
})
