// A receipt for every transfer sessionbus has performed.
//
// Why this is needed. "Has this session already been handed off?" cannot be
// answered from the target harness: its record is a session titled
// "交接自 <source>", which only exists if the target programmatically created
// one. Tier C writes a file and never creates a session at all, and a title in
// another program's database is not ours to parse anyway.
//
// So the fact is recorded here, by us, at the moment of transfer. That makes the
// batch screen able to say "already transferred" and lets it skip those by
// default - otherwise a project with many sessions produces piles of identical
// packets every time someone opens the screen.
//
// The receipt is deliberately small: a source key, when, where to, which tier,
// and the packet path. Not a copy of the transcript - the archive already holds
// that, and two records of the same fact drift apart.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Where transfers are recorded. User level, beside the wiki and archive. */
export function ledgerPath(config) {
  const dir = config?.relay?.dir || path.join(os.homedir(), '.sessionbus')
  return path.join(dir, 'transfers.json')
}

function readLedger(config) {
  const file = ledgerPath(config)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) return parsed
  } catch {
    /* missing or unreadable: start empty rather than fail the transfer */
  }
  return { version: 1, entries: [] }
}

/**
 * Record one completed transfer.
 *
 * Appends rather than replaces: handing the same session to a different target
 * is a new event, and the history is what tells a repeated batch run apart from
 * the first one.
 */
export function recordTransfer({ sourceKey, target, tier, packetFile, sessionId, harness }, config) {
  const ledger = readLedger(config)
  ledger.entries.push({
    sourceKey,
    sessionId: sessionId ?? null,
    harness: harness ?? null,
    target,
    tier: tier ?? null,
    packetFile: packetFile ?? null,
    at: new Date().toISOString(),
  })
  writeLedger(ledger, config)
  return ledger.entries[ledger.entries.length - 1]
}

function writeLedger(ledger, config) {
  const file = ledgerPath(config)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // Write to a temporary file and rename, so a crash mid-write cannot leave a
  // truncated ledger that would make every session look untransferred.
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * The most recent transfer of each source session.
 *
 * Returns a Map keyed by `harness:id`, holding the newest entry. The batch screen
 * only needs to know whether a session has been sent, and the most recent
 * destination is the useful summary.
 */
export function transferIndex(config) {
  const ledger = readLedger(config)
  const index = new Map()
  for (const entry of ledger.entries) {
    if (!entry?.sourceKey) continue
    const current = index.get(entry.sourceKey)
    // Entries are appended in order, so a later one always wins.
    if (!current || String(entry.at) >= String(current.at)) index.set(entry.sourceKey, entry)
  }
  return index
}

/** All receipts, newest first. Used by the panel and by `sessionbus transfers`. */
export function listTransfers(config) {
  const ledger = readLedger(config)
  return [...ledger.entries].sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

/** Forget a receipt, for a session the user wants to send again. */
export function forgetTransfer(sourceKey, config) {
  const ledger = readLedger(config)
  const before = ledger.entries.length
  ledger.entries = ledger.entries.filter((entry) => entry.sourceKey !== sourceKey)
  if (ledger.entries.length !== before) writeLedger(ledger, config)
  return before - ledger.entries.length
}
