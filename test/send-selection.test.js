// Sending a selection end to end, through the real route.
//
// What matters is not that a file appears, but that the things the user will
// later rely on are true:
//
//   - the payload is the selection, not a handoff packet that claims to be whole
//   - a pick with no origin is refused rather than sent (an excerpt nobody can
//     trace is the failure mode this project exists to prevent)
//   - the delivery goes through the same inject path as a handoff, so "how does
//     this reach the target" has one answer
//   - a receipt is written for each contributing session, so a later reader can
//     tell these excerpts were sent
//   - a failed delivery writes no receipt, because a receipt for something that
//     never arrived would let a later batch skip a session forever

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { sendSelection } from '../src/server.js'
import { listTransfers } from '../src/transfers.js'

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-send-'))
  const projectDir = path.join(dir, 'proj')
  fs.mkdirSync(projectDir, { recursive: true })
  const sessions = [
    { harness: 'cindy', id: 'aaa', title: 'A 会话', cwd: projectDir, turns: [] },
    { harness: 'pi', id: 'bbb', title: 'B 会话', cwd: projectDir, turns: [] },
  ]
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, { session: s }]))
  return {
    dir,
    projectDir,
    store: {
      config: {
        relay: { dir },
        archive: { dir: path.join(dir, 'archive') },
        wiki: { dir: path.join(dir, 'wiki') },
        // Tier C only: the test drives the file path, so no CLI needs to exist.
        inject: { file: { enabled: true, clipboard: false } },
      },
      byKey,
      list: () => sessions,
      turnsFor: () => [],
    },
  }
}

const pick = (over = {}) => ({
  kind: 'text',
  harness: 'cindy',
  session: 'aaa',
  text: 'ECONNREFUSED 127.0.0.1:56866',
  turns: [29],
  ...over,
})

test('a selection is delivered and a receipt is written for each session in it', async () => {
  const { store, projectDir } = tempStore()
  const result = await sendSelection(store, {
    picks: [pick(), pick({ harness: 'pi', session: 'bbb', text: '- 决策 A' })],
    note: '接着排查',
    target: 'opencode',
  })

  assert.equal(result.ok, true)
  assert.equal(result.picks, 2)
  assert.ok(result.chars > 0)

  assert.deepEqual(fs.readdirSync(projectDir), [])
  assert.equal(path.dirname(result.packetFile), path.join(store.config.wiki.dir, 'selections'))
  const latest = path.join(store.config.wiki.dir, 'inbox', 'LATEST.md')
  assert.ok(fs.existsSync(latest), 'the selection must reach disk through the inject path')
  const written = fs.readFileSync(latest, 'utf8')
  assert.match(written, /选中的上下文/)
  assert.match(written, /不是\*\*完整的交接包/)
  assert.match(written, /接着排查/)

  const ledger = listTransfers(store.config)
  assert.ok(ledger.every((e) => e.packetFile === result.packetFile))
  assert.equal(fs.readFileSync(result.packetFile, 'utf8'), written)
  const keys = ledger.map((e) => e.sourceKey).sort()
  assert.deepEqual(keys, ['cindy:aaa', 'pi:bbb'])
  assert.ok(ledger.every((e) => String(e.tier).startsWith('selection:')), 'the receipt says what it was')
})

test('a pick with no session is refused rather than sent untraceable', async () => {
  const { store, projectDir } = tempStore()
  const result = await sendSelection(store, { picks: [pick({ session: '' })] })
  assert.equal(result.ok, false)
  assert.match(result.error, /no usable picks/)
  assert.ok(!fs.existsSync(path.join(store.config.wiki.dir, 'inbox', 'LATEST.md')))
})

test('an empty selection is refused with a plain reason', async () => {
  const { store } = tempStore()
  const result = await sendSelection(store, { picks: [] })
  assert.equal(result.ok, false)
  assert.match(result.error, /nothing selected/)
})

test('a failed delivery writes no receipt', async () => {
  const { store } = tempStore()
  // Every tier disabled: inject has nothing to try and fails.
  store.config.inject = { file: { enabled: false } }
  const result = await sendSelection(store, { picks: [pick()] })
  assert.equal(result.ok, false)
  assert.ok(fs.existsSync(result.packetFile))
  assert.deepEqual(listTransfers(store.config), [], 'a receipt for a delivery that never happened would be a lie')
})

test('a credential inside a picked excerpt never reaches the file', async () => {
  const { store, projectDir } = tempStore()
  await sendSelection(store, {
    picks: [pick({ text: 'token: sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC' })],
  })
  const written = fs.readFileSync(path.join(store.config.wiki.dir, 'inbox', 'LATEST.md'), 'utf8')
  assert.ok(!written.includes('sk-ant-api03-CCCC'), 'the raw key must not be on disk')
})

test('the anchor session is the first pick, and an unknown one still sends', async () => {
  // A selection can name a session the store no longer reports - it was deleted
  // after being archived, which is the case the archive exists for. The payload
  // is still valid; only the placement falls back.
  const { store } = tempStore()
  const result = await sendSelection(store, { picks: [pick({ harness: 'claude', session: 'gone' })] })
  assert.equal(result.ok, true)
})
