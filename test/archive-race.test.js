// Two writers, one archive.
//
// `writeArchive` reads a state file to decide where to continue, then appends
// line by line with `fs.appendFileSync`. Nothing between the read and the write
// excludes a second process, so two agents archiving the same session at the same
// moment can both decide to start at turn 100, or can interleave their bytes.
//
// The failure is quiet. A doubled range reads as a conversation that said the same
// thing twice; an interleaved line is invalid JSON and the reader skips it, so a
// turn is missing and nothing reports it. Neither shows up until someone looks.
//
// This file exists to make the failure visible before it is fixed. A change that
// cannot be shown to repair something is not a repair.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { writeArchive, readArchive, archiveFiles } from '../src/archive.js'
import { clearScanCache } from '../src/manifest.js'

const run = promisify(execFile)
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-race-'))
  return { dir, config: { relay: { dir }, archive: { dir: path.join(dir, 'archive') } } }
}

const session = { harness: 'pi', id: 'race1', title: 'race', cwd: '/proj/race' }

/** One turn whose text is identifiable, so a duplicate is visible. */
const turn = (i) => ({
  role: i % 2 === 0 ? 'user' : 'assistant',
  at: 1000 + i,
  parts: [{ kind: i % 2 === 0 ? 'user' : 'assistant', text: `turn-${i}` }],
})

/**
 * A worker process that archives `turns`, then reports what it wrote.
 *
 * A separate process rather than a promise: `appendFileSync` is synchronous, so two
 * writes inside one event loop never overlap and the race cannot be reproduced that
 * way. It only appears between processes.
 */
const WORKER = `
import { pathToFileURL } from 'node:url'
// A bare Windows path is not a valid ESM specifier: \`import from "C:\\..."\` throws
// ERR_UNSUPPORTED_ESM_URL_SCHEME on every run, which made this test "fail" for a
// reason that had nothing to do with concurrency.
const { writeArchive } = await import(pathToFileURL(${JSON.stringify(path.join(ROOT, 'src', 'archive.js'))}).href)
const [dir, count, pad] = process.argv.slice(2)
const n = Number(count)
const start = Number(pad)
const turns = Array.from({ length: n }, (_, i) => ({
  role: (start + i) % 2 === 0 ? 'user' : 'assistant',
  at: 1000 + start + i,
  parts: [{ kind: (start + i) % 2 === 0 ? 'user' : 'assistant', text: 'turn-' + (start + i) }],
}))
const session = { harness: 'pi', id: 'race1', title: 'race', cwd: '/proj/race' }
const config = { relay: { dir }, archive: { dir: dir + '/archive' } }
const result = writeArchive({ session, turns, config })
process.stdout.write(JSON.stringify({ appended: result.appended, turns: result.turns, rewritten: result.rewritten }))
`

function workerScript() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-worker-')), 'w.mjs')
  fs.writeFileSync(file, WORKER, 'utf8')
  return file
}

/**
 * Every turn index in the archive, in file order, across all its version files.
 *
 * Reads the directory rather than one path: the archive is now a directory of
 * version files, and a test that looked at a single file would report a clean
 * result by not looking at most of the data.
 */
function archivedIndices(config, session) {
  const out = []
  for (const file of archiveFiles(config, session)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (row.type === 'turn') out.push(row.index)
      } catch {
        // A line that will not parse is part of the finding, not a test error.
        out.push('unparseable')
      }
    }
  }
  return out
}

test('two processes archiving the same session at once must not corrupt it', async () => {
  // Measured before the fix, over 25 trials of two processes archiving the same
  // grown session: 7 clean, 18 with duplicated turn indices, and one that failed
  // outright with `EPERM: rename ... .tmp -> .state.json` - Windows refuses the
  // second rename, and `writeArchive` has no catch, so the caller loses the archive
  // and the exception.
  //
  // So this asserts three things at once, because all three were observed:
  // no process may throw, no line may be unparseable, and no turn may appear twice.
  const { dir, config } = tempConfig()
  const script = workerScript()

  const failures = []
  for (let attempt = 0; attempt < 8; attempt += 1) {
    fs.rmSync(path.join(dir, 'archive'), { recursive: true, force: true })
    clearScanCache()
    writeArchive({ session, turns: Array.from({ length: 100 }, (_, i) => turn(i)), config })

    const all = Array.from({ length: 150 }, (_, i) => turn(i))
    const results = await Promise.allSettled([
      run(process.execPath, [script, dir, String(all.length), '0']),
      run(process.execPath, [script, dir, String(all.length), '0']),
    ])

    const threw = results.filter((r) => r.status === 'rejected').map((r) => String(r.reason?.stderr || r.reason).slice(-600))
    const indices = archivedIndices(config, session)
    const unparseable = indices.filter((i) => i === 'unparseable').length
    const seen = new Set()
    const duplicated = indices.filter((i) => {
      if (i === 'unparseable') return false
      if (seen.has(i)) return true
      seen.add(i)
      return false
    }).length

    if (threw.length || unparseable || duplicated) {
      failures.push({ attempt, threw, unparseable, duplicated, total: indices.length })
    }
  }

  fs.rmSync(dir, { recursive: true, force: true })

  // This assertion is the point of the file: it fails until the archive stops being
  // a single appended file.
  assert.deepEqual(
    failures,
    [],
    `concurrent archives damaged the archive: ${JSON.stringify(failures, null, 2)}`,
  )
})

test('a reader sees a complete conversation after concurrent writes', async () => {
  // Completeness, not just parseability: a doubled range still parses, and a reader
  // rebuilding "what did this session say" would show the same turn twice with no
  // way to tell it was an artefact.
  const { dir, config } = tempConfig()
  const script = workerScript()

  writeArchive({ session, turns: Array.from({ length: 60 }, (_, i) => turn(i)), config })
  const all = Array.from({ length: 90 }, (_, i) => turn(i))
  await Promise.all([
    run(process.execPath, [script, dir, String(all.length), '0']).catch((e) => e),
    run(process.execPath, [script, dir, String(all.length), '0']).catch((e) => e),
  ])

  const read = readArchive(config, { harness: session.harness, id: session.id })
  fs.rmSync(dir, { recursive: true, force: true })

  assert.ok(read, 'the archive must still be readable')
  assert.equal(read.total, 90, `expected 90 turns in the conversation, got ${read.total}`)
})
