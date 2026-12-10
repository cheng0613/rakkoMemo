// Batch transfer: choosing several sessions and sending each its own packet.
//
// Two rules matter more than the interface:
//
//   one packet each   N sessions must not be merged into one summary. The packet
//                     is already a compression of one session; compressing the
//                     compression loses what made each one worth transferring.
//   record what sent  "already transferred" cannot be read from the target
//                     harness - tier C never creates a session there, and the
//                     target's own titles are not ours to parse. So the fact is
//                     recorded by the side that performed the transfer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  recordTransfer,
  transferIndex,
  listTransfers,
  forgetTransfer,
  ledgerPath,
} from '../src/transfers.js'

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ledger-'))
  return { dir, config: { relay: { dir } } }
}

/* --------------------------------------------------------------- receipts */

test('a transfer is recorded and can be looked up', () => {
  const { dir, config } = tmpConfig()
  recordTransfer({ sourceKey: 'pi:a', target: 'cindy', tier: 'C:file', packetFile: '/p/a.md' }, config)
  const index = transferIndex(config)
  assert.equal(index.get('pi:a').target, 'cindy')
  assert.equal(index.get('pi:a').tier, 'C:file')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the newest transfer of a session is the one reported', () => {
  // The same session sent to two targets: the latest destination is what the
  // list should show, and either way the session counts as sent.
  const { dir, config } = tmpConfig()
  recordTransfer({ sourceKey: 'pi:a', target: 'cindy', tier: 'C:file' }, config)
  recordTransfer({ sourceKey: 'pi:a', target: 'claude', tier: 'B:cli' }, config)
  assert.equal(transferIndex(config).get('pi:a').target, 'claude')
  assert.equal(listTransfers(config).length, 2, 'both events are kept')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a ledger that cannot be parsed does not fail the transfer', () => {
  // Losing the whole batch because a file is malformed would be worse than
  // losing the history.
  const { dir, config } = tmpConfig()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(ledgerPath(config), '{ not json', 'utf8')
  recordTransfer({ sourceKey: 'pi:a', target: 'cindy' }, config)
  assert.equal(transferIndex(config).get('pi:a')?.target, 'cindy')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a missing ledger reads as empty, not as an error', () => {
  const { dir, config } = tmpConfig()
  assert.equal(transferIndex(config).size, 0)
  assert.deepEqual(listTransfers(config), [])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('forgetting a receipt makes the session selectable again', () => {
  const { dir, config } = tmpConfig()
  recordTransfer({ sourceKey: 'pi:a', target: 'cindy' }, config)
  assert.equal(forgetTransfer('pi:a', config), 1)
  assert.equal(transferIndex(config).has('pi:a'), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the ledger is written atomically', () => {
  // A crash mid-write must not leave a truncated file that reads as "nothing
  // was ever transferred" - that would silently re-send everything.
  const { dir, config } = tmpConfig()
  recordTransfer({ sourceKey: 'pi:a', target: 'cindy' }, config)
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), 'no temp file left behind')
  const raw = fs.readFileSync(ledgerPath(config), 'utf8')
  assert.doesNotThrow(() => JSON.parse(raw))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the ledger lives outside any project', () => {
  // Same rule as the wiki and archive: session content must never be committed
  // to the repository it came from.
  const file = ledgerPath({})
  assert.match(file, /\.(rakko-memo|sessionbus)/)
  assert.ok(!file.includes('/sessionBus/'))
})
