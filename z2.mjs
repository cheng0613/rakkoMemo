import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'
import crypto from 'node:crypto'
import { readArchive } from './src/archive.js'
const config = { archive: { dir: path.join(os.homedir(), '.sessionbus/archive') } }
const a = readArchive(config, { harness: 'cindy', id: '75ba7d5e-0e4b-4bce-be07-efad035e0ea5' })
console.log('archive turns:', a.total)
const atts = a.turns.flatMap(t => (t.parts||[]).filter(p => p.kind === 'attachment'))
console.log('attachments:', atts.length)
let ok = 0, bad = 0
for (const at of atts) {
  if (!at.blob) { console.log(`  [no blob] ${at.name} source=${at.source} unresolved=${at.unresolved}`); continue }
  const full = path.join(config.archive.dir, 'blobs', at.blob)
  const buf = fs.readFileSync(full)
  const actual = crypto.createHash('sha256').update(buf).digest('hex')
  const magic = buf.subarray(0,4).toString('hex')
  const good = actual === at.sha256 && actual === path.basename(at.blob, path.extname(at.blob))
  good ? ok++ : bad++
  console.log(`  ${good?'✅':'❌'} ${at.blob.slice(0,20)}… ${buf.length}B magic=${magic} src=${at.source} mismatch=${at.urlDigestMismatch ?? false}`)
}
console.log(`\n校验通过 ${ok} / 失败 ${bad}`)
