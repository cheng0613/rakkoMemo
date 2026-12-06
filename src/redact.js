// Redaction: strip credentials from text before it is written anywhere.
//
// Why this exists: a scan of this machine's own transcripts found 79 real
// credentials (43 sk- style keys, 30 bearer tokens, 6 key assignments) sitting
// in ordinary tool output. A wiki is a file that every agent reads, that lives
// longer than any session, and that can end up committed. Writing a transcript
// into one without redaction moves secrets from "scattered inside a few
// sqlite files" to "one plaintext markdown file" - a real downgrade of the
// security boundary.
//
// Redaction happens at generation time. It never relies on a prompt telling a
// model to leave secrets out.

/**
 * Patterns that mark a credential. Ordered most specific first: a private key
 * block is matched whole before the generic assignment rule sees fragments.
 *
 * `keep` is a capture group index to preserve (for example the variable name in
 * `API_KEY=...`), so redacted output still reads as "there was a key here"
 * rather than as a mysterious gap.
 */
const RULES = [
  {
    name: 'private-key',
    re: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g,
    replace: () => '[REDACTED:private-key]',
  },
  {
    name: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => '[REDACTED:jwt]',
  },
  {
    name: 'aws-key-id',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:aws-key-id]',
  },
  {
    name: 'github-token',
    re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    replace: () => '[REDACTED:github-token]',
  },
  {
    name: 'slack-token',
    re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => '[REDACTED:slack-token]',
  },
  {
    // Provider keys: sk-, sk-ant-, sk-proj-, and the generic high-entropy tail.
    // 20+ chars keeps it clear of ordinary hyphenated words.
    name: 'api-key',
    re: /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED:api-key]',
  },
  {
    name: 'bearer',
    re: /\b(Bearer|Token)\s+([A-Za-z0-9._~+/=-]{20,})/gi,
    valueGroup: 2,
    replace: (m, scheme) => `${scheme} [REDACTED:token]`,
  },
  {
    // Authorization headers in JSON and shell: keep the header name.
    name: 'auth-header',
    re: /(["']?(?:authorization|x-api-key|api-key)["']?\s*[:=]\s*["'])([^"'\s]{16,})/gi,
    valueGroup: 2,
    replace: (m, head) => `${head}[REDACTED:token]`,
  },
  {
    // KEY=value / key: value assignments. The name is kept so the reader knows
    // what was configured without learning its value.
    name: 'secret-assignment',
    re: /\b([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret|token|password|passwd|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)\s*([:=])\s*(["']?)([^\s"'\n]{12,})\3/gi,
    // Which capture group holds the secret value, for placeholder detection.
    valueGroup: 4,
    replace: (m, name, sep, quote) => `${name}${sep}${quote}[REDACTED:secret]${quote}`,
  },
]

/**
 * Values that look like placeholders rather than real secrets. Redacting these
 * adds noise without adding safety, and it destroys useful context ("set this
 * to your key").
 *
 * Matched against the whole value, allowing trailing filler words, because
 * real placeholders are written as PASTE_YOUR_KEY_HERE or
 * YOUR_TOKEN_VALUE_HERE rather than a bare PASTE.
 */
const PLACEHOLDER = /^(?:x{4,}|\.{3,}|\*{3,}|<[^>]*>|\{\{.*\}\}|\$\{[^}]*\}|%(?:s|d)|(?:your|paste|change|replace|insert|set|example|sample|dummy|fake|test|placeholder|redacted)[_\-.]?[a-z0-9_\-.]*|(?:api[_-]?key|token|secret|password)[_\-.]?(?:here|value|goes[_\-.]?here)|xxx+|none|null|undefined|empty|true|false|-|\?+)$/i

/**
 * The most frequent Chinese characters, enough to tell real prose from
 * mangled bytes.
 *
 * Real Chinese text draws overwhelmingly from the top few hundred characters;
 * UTF-8 misread as GBK lands on rare glyphs essentially at random. Measured on
 * this machine's own transcripts, the ratio of these characters to all CJK
 * ideographs was 0.82 for genuine text and 0.00 for a mangled handoff packet.
 */
const COMMON_HAN = /[的一是不了在人有我他这个们中来上大为和国地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里用道行所然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四神总何电数安少报才结反受目太量再感建务做接必场件计管期市直德资命山金指克许统区保至队形社便空决治展马科司五基眼书非则听白却界达光放强即像难且权思王象完设式色路记南品住告类求据程北边死张该交规万取拉格望觉术领共确传师观清今切院让识候带导争运笑飞风步改收根干造言联持组每济车亲极林服快办议往元英士证近失转夫令准布始怎呢存未远叫台单影具罗字爱击流备兵连调深商算质团集百需价花党华城石级整府离况亚请技际约示复病息究线似官火断精满支视消越器容照须九增研写称企八功吗包片史委乎查轻易早曾除农找装广显吧阿李标谈吃图念六引历首医局突专费号尽另周较注语仅考落青随选列武红响虽推势参希古众构房半节土投某案黑维革划敌致陈律足态护七兴派孩验责营星够章音跟志底站严巴例防族供效续施留讲型料终答紧黄绝奇察母京段依批群项故按河米围江织害斗双境客纪采举杀攻父苏密低朝友诉止细愿千值仍男钱破网热助倒育属坐除极]/g

/**
 * Detect text that is UTF-8 bytes misread as GBK.
 *
 * This is not hypothetical: an earlier handoff packet was pasted into a Cindy
 * session after its encoding had already been mangled in transit, so the
 * mangled text is part of that transcript. A wiki that quotes it verbatim
 * propagates the damage to every agent that reads the page.
 *
 * Repairing it needs a GBK encoder, which Node does not ship, so this only
 * detects. Detection is enough to keep it out of the page.
 */
export function isMojibake(text) {
  const s = String(text ?? '')
  if (s.length < 8) return false
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  // A short run of CJK in mostly-ASCII text is normal ("use 缓存 here").
  if (cjk < 6) return false
  const common = (s.match(COMMON_HAN) || []).length
  // Real prose is mostly common characters; mangled bytes are almost none.
  return common / cjk < 0.25
}

/**
 * Where a credential-shaped string is found, return the rule name.
 *
 * @param {string} text
 * @returns {{ text: string, hits: Array<{ name: string, count: number }> }}
 */
export function redact(text) {
  if (typeof text !== 'string' || text === '') return { text: text ?? '', hits: [] }

  let out = text
  const counts = new Map()

  for (const rule of RULES) {
    out = out.replace(rule.re, (...args) => {
      // `args` is (match, ...groups, offset, string). The secret value is the
      // rule's declared group, or the whole match when the rule has no groups.
      const value = rule.valueGroup ? args[rule.valueGroup] : args[0]
      if (PLACEHOLDER.test(String(value ?? '').trim())) return args[0]
      counts.set(rule.name, (counts.get(rule.name) || 0) + 1)
      return rule.replace(...args)
    })
  }

  return { text: out, hits: [...counts].map(([name, count]) => ({ name, count })) }
}

/**
 * Redact a value that may be a string, array, or plain object.
 *
 * Tool inputs are JSON, so a secret can hide in `input.env` just as easily as
 * in `input.command`. The returned shape always mirrors the input shape.
 */
export function redactDeep(value, acc = []) {
  if (typeof value === 'string') {
    const { text, hits } = redact(value)
    for (const hit of hits) {
      const existing = acc.find((a) => a.name === hit.name)
      if (existing) existing.count += hit.count
      else acc.push({ ...hit })
    }
    return text
  }
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, acc))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, val] of Object.entries(value)) out[key] = redactDeep(val, acc)
    return out
  }
  return value
}

/** Total number of redactions across a hits array. */
export function hitCount(hits = []) {
  return hits.reduce((sum, hit) => sum + hit.count, 0)
}
