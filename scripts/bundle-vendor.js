#!/usr/bin/env node
// Rebuild the browser bundles in vendor/.
//
// Why bundling at all: markmap and d3 are ESM packages that import each other by
// bare specifier, which a browser cannot resolve. The alternative is a build step
// for the whole UI; bundling four files once is smaller and keeps the UI
// buildless.
//
// Why each package must be pointed at its `.mjs` entry: the default entries are
// UMD, and esbuild bundles those into a file with no `export` statement. That
// file loads without error and exports nothing, so `import { select } from "d3"`
// silently yields undefined and markmap then fails looking for `d3-array`. This
// happened once; pointing at the ESM entry is the fix.
//
// Run with: node scripts/bundle-vendor.js

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.join(import.meta.dirname, '..')
const OUT = path.join(ROOT, 'vendor')

// Entry points chosen deliberately: the `.mjs` builds, not the package defaults.
const TARGETS = [
  { out: 'd3.mjs', entry: 'node_modules/d3/dist/d3.mjs' },
  { out: 'markmap-common.mjs', entry: 'node_modules/markmap-common/dist/index.mjs' },
  { out: 'markmap-lib.mjs', entry: 'node_modules/markmap-lib/dist/index.mjs' },
  // markmap-view keeps its two dependencies external so they are not duplicated:
  // the page's import map points them at the bundles above.
  {
    out: 'markmap-view.mjs',
    entry: 'node_modules/markmap-view/dist/index.js',
    external: ['d3', 'markmap-common'],
  },
]

fs.mkdirSync(OUT, { recursive: true })

for (const target of TARGETS) {
  const args = [target.entry, '--bundle', '--format=esm', '--minify', `--outfile=${path.join('vendor', target.out)}`]
  for (const name of target.external ?? []) args.push(`--external:${name}`)
  // The project-local binary, not npx: a transient esbuild would make this
  // script depend on the network, and on a version nobody pinned.
  const bin = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild')
  // spawnSync with inherited stdio: execFileSync buffers output, and esbuild's
  // progress line for the 1.7 MB markmap-lib bundle overflows that buffer.
  const result = spawnSync(bin, args, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.status !== 0) {
    console.error(`\n✗ esbuild failed for ${target.out}`)
    process.exit(1)
  }
  // Verify the result actually exports something. An ESM file with no exports
  // loads fine and breaks later, in the browser, with an unrelated message.
  const built = fs.readFileSync(path.join(OUT, target.out), 'utf8')
  if (!/export\s*\{/.test(built)) {
    console.error(`\n✗ ${target.out} has no exports - the chosen entry is probably UMD, not ESM`)
    process.exit(1)
  }
  const size = Math.round(fs.statSync(path.join(OUT, target.out)).size / 1024)
  console.log(`✓ ${target.out} (${size} KB)`)
}

console.log('\nvendor bundles rebuilt')
