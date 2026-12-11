// A design that states a number must be able to say where the number came from.
//
// This exists because the same mistake was made twice in a row, in this project,
// and both times the fabrication looked more convincing than the truth:
//
//   - five checkboxes offering to assemble a handoff packet. Derived sections,
//     exposed as if picking them were the user's decision. The code never had
//     them - they were drawn in the sketch. The real bar asks one question.
//   - "预计约 30 秒" and "8.2k tokens". Neither was measured. A duration depends
//     on a model the sketch does not know, and the token count was arithmetic on
//     invented data.
//
// Both were corrected by reading the implementation first. So the rule is: a
// figure in the sketch must either be something the code can produce, or be
// labelled as sample data.
//
// The check is deliberately narrow. It cannot tell whether a number is TRUE - only
// whether it is one of the shapes that were fabricated before, and whether the
// sketch admits what kind of number it is.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const SKETCH_DIR = path.join(process.cwd(), 'opendesign-projects')

function sketches() {
  if (!fs.existsSync(SKETCH_DIR)) return []
  const out = []
  for (const entry of fs.readdirSync(SKETCH_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = path.join(SKETCH_DIR, entry.name, 'design.html')
    if (fs.existsSync(file)) out.push(file)
  }
  return out
}

/** Durations and sizes offered without a measurement behind them. */
const FABRICATED = [
  // "约 30 秒", "预计 1 分钟" - a wait the sketch cannot know, since it depends on
  // which model the reader configured and whether it is reachable.
  { pattern: /约\s*\d+\s*(秒|分钟|分)/, what: 'a duration the sketch cannot measure' },
  { pattern: /预计\s*\d+\s*(秒|分钟)/, what: 'a duration the sketch cannot measure' },
  // "8.2k tokens" - tokens do not divide out of anything the sketch has.
  { pattern: /\d+\.\d+k\s*tokens/, what: 'a token count rounded to one decimal' },
  { pattern: /\d+k\s*tokens/, what: 'a token count' },
]

test('the sketch does not state a duration or token count it cannot know', () => {
  for (const file of sketches()) {
    const html = fs.readFileSync(file, 'utf8')
    for (const { pattern, what } of FABRICATED) {
      const match = html.match(pattern)
      assert.equal(
        match,
        null,
        `${path.basename(path.dirname(file))}/design.html still shows ${what}: ${match?.[0]}`,
      )
    }
  }
})

test('the sketch does not offer to assemble a packet section by section', () => {
  // The packet's sections are derived from the transcript. Presenting them as
  // checkboxes asks the reader to make a decision that is the code's job, and it
  // was never implemented - so it described a product that does not exist.
  for (const file of sketches()) {
    const html = fs.readFileSync(file, 'utf8')
    const checkboxes = [...html.matchAll(/data-inc="([a-z]+)"/g)].map((m) => m[1])
    assert.deepEqual(
      checkboxes,
      [],
      `${path.basename(path.dirname(file))}/design.html offers packet sections as choices: ${checkboxes.join(', ')}`,
    )
  }
})

// The sketch cannot be required to agree with a live scan: it is a snapshot, and a
// test that read the machine would fail on any other machine or after any new
// session. What it CAN be required to do is admit where its numbers came from.
//
// A prototype full of unlabelled figures reads as measurements. That is the exact
// confusion that produced "约 30 秒", so the sketch carries a line saying which
// numbers are measured and which are sample data - and this keeps that line from
// being quietly dropped.
test('the sketch says which of its numbers are measured', () => {
  for (const file of sketches()) {
    const html = fs.readFileSync(file, 'utf8')
    const admits = /实测|样本数据|sample data|实测于/.test(html)
    assert.ok(
      admits,
      `${path.basename(path.dirname(file))}/design.html shows figures without saying whether they are measured`,
    )
  }
})
