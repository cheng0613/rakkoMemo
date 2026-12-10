// Vendor modules served to the browser.
//
// markmap and d3 are ESM packages that import each other by bare specifier, which
// a browser cannot resolve. Rather than add a bundler to the build, the files are
// prebundled once into vendor/ and served from /vendor; the page declares an
// import map onto them.
//
// The route is an allow-list, not a path join. Serving node_modules generally
// would expose every installed package, including fixtures holding API keys and
// the config file beside them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.join(import.meta.dirname, '..')
const SERVER = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8')
const HTML = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8')

test('the vendor route is an explicit allow-list', () => {
  const block = /const VENDOR_FILES = \{([\s\S]*?)\}/.exec(SERVER)
  assert.ok(block, 'VENDOR_FILES must exist')
  const entries = block[1]
  const keys = [...entries.matchAll(/'([^']+)':/g)].map((m) => m[1])
  assert.deepEqual(keys.sort(), ['d3.js', 'markmap-common.js', 'markmap-lib.js', 'markmap-view.js'])
  assert.ok(!/\$\{/.test(entries), 'no entry may be built from a variable')
})

test('an unknown module is refused, not resolved', () => {
  // A join-and-serve implementation would return relay.config.json for
  // /vendor/../relay.config.json.
  assert.match(SERVER, /if \(!rel\) return send\(res, 404/)
})

test('every served file exists and is a real bundle', () => {
  // An earlier version pointed at d3.min.mjs, which is a 796-byte re-export of
  // thirty bare specifiers. It looked fine on disk and broke in the browser.
  for (const rel of [
    'vendor/d3.mjs',
    'vendor/markmap-common.mjs',
    'vendor/markmap-view.mjs',
    'vendor/markmap-lib.mjs',
  ]) {
    const file = path.join(ROOT, rel)
    assert.ok(fs.existsSync(file), `missing ${rel}`)
    assert.ok(fs.statSync(file).size > 4000, `${rel} is too small to be a bundle`)
    const source = fs.readFileSync(file, 'utf8')
    // A bundle must not import anything by bare name: that is what the import
    // map exists to avoid, and an unbundled leftover would fail at runtime.
    assert.ok(!/^\s*import\s+[^'"]*from\s*['"][a-z@]/m.test(source), `${rel} still imports a bare specifier`)
  }
})

test('the page declares an import map covering every bare specifier', () => {
  assert.match(HTML, /<script type="importmap">/)
  for (const name of ['markmap-view', 'markmap-common', 'markmap-lib', 'd3']) {
    assert.ok(HTML.includes(`"${name}":`), `import map must map ${name}`)
  }
})

test('the map is drawn by markmap, not hand-rolled', () => {
  // The first version drew layout, curves and gestures itself, badly. If that
  // comes back, it comes back without the library's fixes.
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8')
  assert.match(app, /Markmap\.create/)
  assert.match(app, /import\('markmap-view'\)/)
})

test('each bundle exports what its consumers import', () => {
  // The failure this catches: esbuild given a UMD entry produces a file with no
  // export statement. It loads without error, exports nothing, and the browser
  // then reports a bare-specifier error from somewhere unrelated - which is
  // exactly how "Failed to resolve module specifier d3-array" appeared while the
  // real fault was a bundle that exported nothing.
  const read = (f) => fs.readFileSync(path.join(ROOT, 'vendor', f), 'utf8')

  const d3 = read('d3.mjs')
  for (const name of ['select', 'zoom', 'zoomIdentity', 'zoomTransform', 'linkHorizontal']) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(d3), `d3 bundle must provide ${name}`)
  }
  assert.ok(/export\s*\{/.test(d3), 'd3 bundle must be an ES module')

  assert.match(read('markmap-view.mjs'), /Markmap/, 'markmap-view must export Markmap')
  assert.match(read('markmap-lib.mjs'), /Transformer/, 'markmap-lib must export Transformer')
  assert.match(read('markmap-common.mjs'), /Hook/, 'markmap-common must export Hook')
})

test('the bundle script refuses an entry that exports nothing', () => {
  // The guard has to live in the script, not in a comment: the next person to
  // rebuild will not read the comment.
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'bundle-vendor.js'), 'utf8')
  assert.match(script, /export\\s\*\\\{/)
  assert.match(script, /process\.exit\(1\)/)
  for (const f of ['d3.mjs', 'markmap-common.mjs', 'markmap-lib.mjs', 'markmap-view.mjs']) {
    assert.ok(script.includes(f), `script must build ${f}`)
  }
})
