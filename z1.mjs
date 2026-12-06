import { loadManifests, readSessions, readTurns } from './src/manifest.js'
const m = loadManifests('manifests').find(x => x.id === 'cindy')
const s = readSessions(m, process.cwd()).find(x => x.id === '75ba7d5e-0e4b-4bce-be07-efad035e0ea5')
const t = readTurns(m, s, 4000)
console.log('turns:', t.length, '| DB 56 | before fix 47')
for (const a of t.flatMap(x => x.parts.filter(p => p.kind === 'attachment'))) {
  console.log(' ', JSON.stringify(a.attachment))
}
