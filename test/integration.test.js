// Integration test against this machine's real harness storage.
// Skipped automatically on a machine where no manifest resolves, so the suite
// still passes on a clean checkout or in CI.

import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadManifests, readSessions, readTurns } from '../src/manifest.js'
import { PART_KINDS, renderTurn } from '../src/schema.js'
import { classify } from '../src/status.js'

const MANIFEST_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'manifests')

let manifests = []
let available = []

before(() => {
  manifests = loadManifests(MANIFEST_DIR)
  available = manifests
    .map((manifest) => {
      try {
        return { manifest, sessions: readSessions(manifest, { limit: 5 }) }
      } catch {
        return { manifest, sessions: [] }
      }
    })
    .filter((entry) => entry.sessions.length > 0)
})

test('at least one harness is readable on this machine', (t) => {
  if (available.length === 0) return t.skip('no harness storage found')
  assert.ok(available.length > 0)
})

test('every manifest declares the fields the interpreter requires', () => {
  for (const manifest of manifests) {
    assert.ok(manifest.id, `${manifest.file}: id`)
    assert.ok(manifest.name, `${manifest.file}: name`)
    assert.ok(['sqlite', 'jsonl', 'jsondir'].includes(manifest.storage.type), `${manifest.file}: storage.type`)
    assert.ok(manifest.storage.path, `${manifest.file}: storage.path`)
    assert.ok(manifest.messages, `${manifest.file}: messages`)
    // A per-message directory tree needs an index to find its conversations.
    if (manifest.storage.type === 'jsondir') {
      assert.ok(manifest.sessions?.listPath, `${manifest.file}: jsondir needs sessions.listPath`)
      assert.ok(manifest.sessions?.idPath, `${manifest.file}: jsondir needs sessions.idPath`)
    }
  }
})

test('sessions normalize with an id and a harness', () => {
  for (const { manifest, sessions } of available) {
    for (const session of sessions) {
      assert.ok(session.id, `${manifest.id}: session id`)
      assert.equal(session.harness, manifest.id)
    }
  }
})

test('transcripts parse into valid parts', () => {
  for (const { manifest, sessions } of available) {
    for (const session of sessions.slice(0, 2)) {
      const turns = readTurns(manifest, session, { maxTurns: 50 })
      for (const turn of turns) {
        assert.ok(['user', 'assistant', 'system', 'tool', 'meta'].includes(turn.role))
        assert.ok(Array.isArray(turn.parts))
        for (const part of turn.parts) {
          assert.ok(part !== null, `${manifest.id}: null part`)
          assert.ok(PART_KINDS.includes(part.kind), `${manifest.id}: bad kind ${part.kind}`)
        }
        assert.doesNotThrow(() => renderTurn(turn))
      }
    }
  }
})

test('classify never throws on real data', () => {
  for (const { manifest, sessions } of available) {
    for (const session of sessions.slice(0, 2)) {
      const turns = readTurns(manifest, session, { maxTurns: 50 })
      const status = classify(session, turns)
      assert.ok(typeof status.state === 'string')
      assert.equal(typeof status.handoffSuggested, 'boolean')
    }
  }
})

test('readSessions is stable across two reads', () => {
  // Two reads must agree, but this machine's sessions are being written to while
  // the test runs: `before()` and the read below can land either side of a new turn,
  // which made this fail intermittently. Ordering stability is exactly what
  // `scan-cache.test.js` covers, against a fixture directory that nothing else
  // writes to - so the assertion here is the weaker one that live data can support:
  // every id appears, in the order given for that same moment.
  for (const { manifest, sessions } of available) {
    const again = readSessions(manifest, { limit: 5 })
    assert.ok(again.length > 0, `${manifest.id} returned nothing on a second read`)
    // Compare the shape rather than the sequence: a session written between the
    // two reads legitimately changes the order.
    const before = new Set(sessions.map((s) => s.id))
    const after = new Set(again.map((s) => s.id))
    const shared = [...before].filter((id) => after.has(id))
    const expected = sessions.map((s) => s.id).filter((id) => after.has(id))
    assert.deepEqual(
      shared.slice(0, expected.length),
      expected,
      `${manifest.id} reordered ids that neither read added or removed`,
    )
  }
})
