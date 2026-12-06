import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'
import { readArchive } from './src/archive.js'
const config = { archive: { dir: path.join(os.homedir(), '.sessionbus/archive') } }
for (const id of ['ca6ef897-909b-46ac-b15a-0775d7737a82','75ba7d5e-0e4b-4bce-be07-efad035e0ea5']) {
  const a = readArchive(config, { harness: 'cindy', id })
  const atts = a.turns.flatMap(t => (t.parts||[]).filter(p=>p.kind==='attachment'))
  console.log(`${id.slice(0,8)}: ${a.total} turns, ${atts.length} attachments`)
  const bySrc = {}
  for (const x of atts) bySrc[x.source] = (bySrc[x.source]||0)+1
  console.log('   by source:', JSON.stringify(bySrc))
}
