// Redaction tests.
//
// These guard a security boundary, not a feature. A wiki is read by every
// agent, outlives every session, and can end up in git, so a credential that
// slips through here becomes a plaintext file on disk.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redact, redactDeep, hitCount, isMojibake } from '../src/redact.js'

// Real-looking values. These are synthetic: shaped like credentials, never
// taken from a real transcript.
const SECRETS = {
  apiKey: 'sk-ant-api03-aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW',
  bearer: 'abcdefghij1234567890ABCDEFGHIJ',
  assignment: 'sk-proj-abcdefghij1234567890abcd',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  github: 'ghp_1234567890abcdefghijklmnopqrstuvwx',
  slack: 'xoxb-1234567890-abcdefghijkl',
  password: 'c0rrect-h0rse-battery-staple',
}

test('every credential shape is redacted', () => {
  const cases = [
    [`key is ${SECRETS.apiKey}`, 'api-key'],
    [`Authorization: Bearer ${SECRETS.bearer}`, 'bearer'],
    [`OPENAI_API_KEY=${SECRETS.assignment}`, 'secret-assignment'],
    [SECRETS.jwt, 'jwt'],
    [SECRETS.aws, 'aws-key-id'],
    [SECRETS.github, 'github-token'],
    [SECRETS.slack, 'slack-token'],
    [`password: ${SECRETS.password}`, 'secret-assignment'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', 'private-key'],
  ]
  for (const [input, rule] of cases) {
    const { text, hits } = redact(input)
    assert.notEqual(text, input, `must redact: ${rule}`)
    assert.ok(hits.some((h) => h.name === rule), `must report rule ${rule}, got ${JSON.stringify(hits)}`)
    assert.match(text, /\[REDACTED:/)
  }
})

test('no secret value survives in the redacted output', () => {
  const inputs = [
    `key is ${SECRETS.apiKey}`,
    `Authorization: Bearer ${SECRETS.bearer}`,
    `OPENAI_API_KEY=${SECRETS.assignment}`,
    `headers: {"authorization": "${SECRETS.bearer}"}`,
    `export GITHUB_TOKEN=${SECRETS.github}`,
  ]
  for (const input of inputs) {
    const { text } = redact(input)
    for (const value of Object.values(SECRETS)) {
      assert.ok(!text.includes(value), `value leaked from: ${input}`)
    }
  }
})

test('the variable name survives so context is not destroyed', () => {
  // The next agent needs to know a key was configured, not what it was.
  const { text } = redact(`OPENAI_API_KEY=${SECRETS.assignment}`)
  assert.match(text, /OPENAI_API_KEY/)
  assert.match(text, /\[REDACTED:secret\]/)

  const auth = redact(`Authorization: Bearer ${SECRETS.bearer}`).text
  assert.match(auth, /Authorization: Bearer/)
})

test('placeholders are left alone', () => {
  // Redacting these adds noise and destroys the instruction "put your key here".
  const keep = [
    'api_key: PASTE_YOUR_KEY_HERE',
    'api_key: <your-key-here-here>',
    'token: YOUR_TOKEN_VALUE_HERE',
    'password: xxxxxxxxxxxxxxxx',
    'api_key: example-key-abcdefghijklmnop',
    'API_KEY=changeme',
    'secret: placeholder',
  ]
  for (const input of keep) {
    const { text } = redact(input)
    assert.equal(text, input, `must not redact placeholder: ${input}`)
  }
})

test('ordinary prose and code are not touched', () => {
  const keep = [
    'the quick brown fox jumps over 12345 lazy dogs',
    'use sk-1234 here',
    'skeleton-key-word and token-ring here',
    'const tokenize = (s) => s.split()',
    'The password reset flow needs work',
    'git commit -m "add secret management"',
    'function getToken() { return cache.get("token") }',
  ]
  for (const input of keep) {
    const { text } = redact(input)
    assert.equal(text, input, `false positive on: ${input}`)
  }
})

test('redaction is idempotent', () => {
  const input = `key ${SECRETS.apiKey} and Bearer ${SECRETS.bearer}`
  const once = redact(input).text
  const twice = redact(once).text
  assert.equal(once, twice, 'redacting twice must not double-wrap')
  assert.ok(!twice.includes('REDACTED:[REDACTED'))
})

test('nested tool input is redacted at every depth', () => {
  const input = {
    command: `curl -H "Authorization: Bearer ${SECRETS.bearer}"`,
    env: { OPENAI_API_KEY: SECRETS.assignment, HOME: '/home/user' },
    files: [{ path: 'a', content: `token = ${SECRETS.github}` }],
  }
  const acc = []
  const out = redactDeep(input, acc)
  const flat = JSON.stringify(out)
  for (const value of Object.values(SECRETS)) {
    assert.ok(!flat.includes(value), 'nested value leaked')
  }
  // Non-secret fields survive untouched.
  assert.equal(out.env.HOME, '/home/user')
  assert.equal(out.files[0].path, 'a')
  assert.ok(hitCount(acc) >= 3, `expected several hits, got ${JSON.stringify(acc)}`)
})

test('non-string input passes through', () => {
  assert.equal(redact(null).text, '')
  assert.equal(redact(undefined).text, '')
  assert.equal(redact('').text, '')
  assert.deepEqual(redactDeep({ n: 1, b: true, z: null }), { n: 1, b: true, z: null })
})

test('a multi-line secret block is redacted whole', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc123\n-----END RSA PRIVATE KEY-----'
  const { text } = redact(`before\n${pem}\nafter`)
  assert.ok(!text.includes('MIIEowIBAAKCAQEA'), 'key body must not survive')
  assert.match(text, /before/)
  assert.match(text, /after/)
  assert.match(text, /\[REDACTED:private-key\]/)
})

test('mojibake is detected without false positives on real Chinese', () => {
  const mangled = [
    '浜ゆ帴锛欵xpo 54妯睆搴旂敤璺ㄥ钩鍙版柟妗? 鏈敓鎴樿銆備互涓嬩负纭畾鎬у唴瀹癸紙浠ｇ爜鐘舵€併€佹渶杩戝璇濄€佸伐鍏疯褰曪級銆?',
    '鐩爣鍦ㄥ綋鍏堥」鐩腑浣跨敤expo 54瀹炵幇涓€涓í灞忓簲鐢',
  ]
  for (const s of mangled) assert.equal(isMojibake(s), true, `should detect: ${s.slice(0, 24)}`)

  const clean = [
    '在当前项目中使用 expo 54 实现一个横屏应用，要求支持 electron 打包',
    '交接包已生成，目标 Agent 是 opencode',
    '技术选型：NativeWind v4，electron-builder 打包',
    'The quick brown fox jumps over the lazy dog',
    'use 缓存 here and 索引 there',
    '70/70 通过，真实会话输出正确。现在接上 CLI 和 API。',
  ]
  for (const s of clean) assert.equal(isMojibake(s), false, `false positive: ${s.slice(0, 24)}`)
})

test('short text is never flagged as mojibake', () => {
  // Too little signal to judge, and flagging it would drop real content.
  for (const s of ['', 'ok', '鎴戠殑鏄?', 'done', 'x']) {
    assert.equal(isMojibake(s), false, `too short to judge: ${s}`)
  }
})
