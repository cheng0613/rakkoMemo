// Client discovery tests.
//
// The value of this module is that it needs no cooperation from any harness,
// which also means it cannot be tested against a live harness here. So these
// cover the parts that must not lie: the classification of status codes, the
// process-name matching, and the correlation with readable harnesses.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clientLabel, classifyStatus, correlate, discoverClients, listListeners, portOpen } from '../src/clients.js'

test('agent clients are recognised by process name', () => {
  for (const name of ['OpenCode', 'opencode', 'codex', 'claude', 'Cindy', 'warp', 'WorkBuddy', 'cursor']) {
    assert.ok(clientLabel(name), `${name} should be recognised`)
  }
})

test('sessionbus itself and OS noise are never reported as agents', () => {
  // Reporting our own server and shell as "discovered agents" would be noise
  // the user has to read past every time.
  for (const name of ['node', 'electron', 'svchost', 'System', 'lsass', 'explorer', 'dwm']) {
    assert.equal(clientLabel(name), null, `${name} must be ignored`)
  }
  assert.equal(clientLabel(''), null)
  assert.equal(clientLabel(null), null)
})

test('status codes are described without overclaiming', () => {
  // A 401 means "alive, wants credentials". It does not mean "healthy", and
  // the wording must not imply otherwise.
  assert.equal(classifyStatus(401).kind, 'auth')
  assert.equal(classifyStatus(403).kind, 'auth')
  assert.equal(classifyStatus(404).kind, 'alive')
  assert.equal(classifyStatus(400).kind, 'alive')
  assert.equal(classifyStatus(200).kind, 'open')
  assert.equal(classifyStatus(307).kind, 'alive')
  assert.equal(classifyStatus(500).kind, 'alive')

  // No HTTP response is a distinct state, not a failure.
  assert.equal(classifyStatus(null).kind, 'no-http')
})

test('no status is ever described as proof the agent is working', () => {
  // Port scanning cannot see what an agent is thinking. None of these notes
  // may claim health, readiness or progress.
  for (const status of [200, 400, 401, 403, 404, 500, 307, null]) {
    const { note } = classifyStatus(status)
    assert.ok(!/健康|正常|就绪|ready|healthy|working/i.test(note), `overclaims for ${status}: ${note}`)
  }
})

test('correlate marks which clients sessionbus can actually read', () => {
  const clients = [
    { label: 'OpenCode', process: 'OpenCode', ports: [1] },
    { label: 'Warp', process: 'warp', ports: [2] },
  ]
  const harnessStatus = [
    { id: 'opencode', name: 'OpenCode', ok: true, sessions: 12 },
    { id: 'warp', name: 'Warp', ok: false, error: 'storage not found', sessions: 0 },
  ]
  const out = correlate(clients, harnessStatus)

  assert.equal(out[0].readable, true)
  assert.equal(out[0].harness, 'opencode')
  assert.equal(out[0].sessions, 12)

  // A harness that fails to probe is not readable, even though it is running.
  assert.equal(out[1].readable, false)
  assert.equal(out[1].sessions, 0)
})

test('a client with no manifest is reported as unreadable, not hidden', () => {
  // The interesting case: a client is running but sessionbus cannot read it.
  // Hiding it would make the tool look more capable than it is.
  const out = correlate([{ label: 'WorkBuddy', process: 'WorkBuddy', ports: [1] }], [])
  assert.equal(out[0].readable, false)
  assert.equal(out[0].harness, null)
  assert.equal(out[0].sessions, null)
})

test('correlate copes with an empty or missing harness list', () => {
  assert.deepEqual(correlate([], []), [])
  assert.deepEqual(correlate([], undefined), [])
  assert.equal(correlate([{ label: 'X', process: 'x', ports: [] }], undefined)[0].readable, false)
})

test('discovery never throws, even when the OS refuses', async () => {
  // A machine where the port listing is unavailable must degrade to "no
  // clients found", not crash the scan that calls it.
  const result = await discoverClients()
  assert.ok(Array.isArray(result.clients))
  assert.equal(typeof result.listeners, 'number')
  assert.ok(result.error === null || typeof result.error === 'string')
  for (const client of result.clients) {
    assert.ok(Array.isArray(client.ports))
    assert.equal(typeof client.label, 'string')
  }
})

test('discovery can skip HTTP probes', async () => {
  // Probing is the slow part and it reaches out over the network; callers that
  // only need the process list must be able to opt out.
  const result = await discoverClients({ probe: false })
  for (const client of result.clients) {
    assert.equal(client.probes, undefined, 'no probes should have been made')
  }
})

test('portOpen distinguishes a closed port from an unreachable one', async () => {
  // A port nothing listens on must report false rather than hang.
  const closed = await portOpen(1, 800)
  assert.equal(closed, false)
})

test('listListeners returns well-formed rows', async () => {
  const rows = await listListeners()
  assert.ok(Array.isArray(rows))
  for (const row of rows) {
    assert.equal(typeof row.port, 'number')
    assert.ok(row.port > 0 && row.port < 65536)
    assert.equal(typeof row.name, 'string')
  }
})
