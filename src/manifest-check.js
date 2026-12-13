// Checking a manifest before it is used, rather than discovering it by its absence.
//
// A manifest is a JSON file naming the field paths inside somebody else's storage.
// Nothing validates it today: `loadManifest` checks that `id` and `storage.type`
// exist, and everything after that is trusted.
//
// Measured what a single mistyped key does:
//
//   claude  `include` -> `inclued`   silently falls back, and happens to work
//   pi      `idPath`  -> `idpath`    the session id becomes the file's path - wrong
//                                     data, no error
//   cindy   `map.id`  -> `idd`       zero sessions returned
//
// The third is the dangerous one. "Zero sessions" is indistinguishable from "this
// machine has no Cindy sessions", so a typo reads as a fact about the machine. And it
// is the shape of the mistake most likely to be made: this repository's own
// `countSql` was added by hand.
//
// The check is deliberately not a JSON Schema implementation. It knows the four
// storage kinds and the fields each one actually reads, because that list is short and
// lives here where the readers are - a general validator would have to be told the same
// list anyway, one indirection further from the code that uses it.

/** Fields each storage kind requires, and which are optional. */
const REQUIREMENTS = {
  sqlite: {
    // `map.id` is not optional even though `map` is a free-form object: without it
    // `mapRow` returns null for every row and the manifest reports zero sessions,
    // which reads as "this machine has none". That is the failure this whole module
    // exists to catch, and it was the one my own check missed first.
    require: [['sessions.sql', 'sessions.map'], ['sessions.map.id']],
    // `messages` may be absent for a sessions-only manifest, but a manifest that
    // declares one needs both halves or it cannot read a turn.
    pairs: [['messages.sql', 'messages.params']],
    optional: [['sessions.countSql']],
  },
  jsonl: {
    require: [['sessions.scan'], ['sessions.scan.idPath']],
    pairs: [],
    optional: [
      ['sessions.scan.titlePath'],
      ['sessions.scan.cwdPath'],
      ['sessions.scan.modelPath'],
      ['sessions.scan.updatedAtPath'],
      ['sessions.scan.createdAtPath'],
      ['sessions.scan.usagePath'],
      ['sessions.scan.include'],
    ],
  },
  jsondir: {
    require: [['sessions.idPath'], ['sessions.map']],
    pairs: [],
    optional: [
      ['sessions.indexFile'],
      ['sessions.listPath'],
      ['sessions.messagesDir'],
      ['sessions.cwdFromAncestor'],
      ['sessions.cwdFromText'],
    ],
  },
}

/** Does `dotted` resolve to something non-empty in `obj`? */
function has(obj, dotted) {
  let node = obj
  for (const key of dotted.split('.')) {
    if (node === null || node === undefined || typeof node !== 'object') return false
    node = node[key]
  }
  if (node === undefined || node === null) return false
  if (typeof node === 'string') return node.trim() !== ''
  return true
}

/**
 * Keys a manifest actually uses, so a typo can be named as a typo.
 *
 * Without this the message is "sessions.map.id is missing", which a reader has to
 * compare against their file by eye. With it: "did you mean idd? there is no such
 * field" is not possible to write, but "these keys ARE read here" narrows it to a
 * glance.
 */
function knownKeys(kind) {
  const spec = REQUIREMENTS[kind]
  if (!spec) return []
  return [...spec.require, ...spec.optional, ...spec.pairs]
    .flat()
    .map((p) => p.split('.').pop())
}

/**
 * Problems with one manifest, as strings a person can act on.
 *
 * Returns an empty array for a manifest that is fine. It never throws: a manifest is
 * user-edited data, and the caller decides whether a problem is fatal.
 */
export function checkManifest(manifest) {
  const problems = []
  const kind = manifest?.storage?.type
  const spec = REQUIREMENTS[kind]
  if (!spec) {
    problems.push(`storage.type "${kind}" is not one of ${Object.keys(REQUIREMENTS).join(', ')}`)
    return problems
  }

  const missing = spec.require.filter((group) => !group.some((p) => has(manifest, p)))
  for (const group of missing) {
    const names = knownKeys(kind)
    problems.push(
      `needs ${group.join(' or ')} - a ${kind} manifest cannot read sessions without it` +
        ` (fields this kind reads: ${[...new Set(names)].join(', ')})`,
    )
  }

  // A half-declared pair is almost always a half-finished edit, and it fails at the
  // first turn rather than at startup.
  for (const [a, b] of spec.pairs) {
    const hasA = has(manifest, a)
    const hasB = has(manifest, b)
    if (hasA !== hasB) problems.push(`${a} and ${b} must be declared together - only ${hasA ? a : b} is present`)
  }

  // A `map` that names a column the SQL does not select produces `undefined` ids,
  // and `mapRow` then drops every session - which looks like an empty harness.
  const map = manifest?.sessions?.map
  // Only for sqlite. A jsondir manifest supplies the id through `sessions.idPath`,
  // which `readJsonDirSessions` merges into the mapping itself - so its `map` having
  // no `id` is correct, and requiring one turned a working source into a broken one.
  if (map && kind === 'sqlite' && typeof map === 'object' && !('id' in map)) {
    problems.push('sessions.map needs an "id" entry - without it every row is dropped and the source reports zero sessions')
  }
  if (map && kind === 'sqlite') {
    const sql = String(manifest.sessions.sql ?? '')
    for (const [field, column] of Object.entries(map)) {
      if (typeof column !== 'string') {
        problems.push(`sessions.map.${field} must be a column name, got ${typeof column}`)
        continue
      }
      // Only when the SQL is a plain column list: a projection with `AS` aliases or
      // expressions makes this check guesswork, and a false alarm here would be worse
      // than the missing one.
      if (/\bas\b/i.test(sql)) continue
      if (sql && !new RegExp(`\\b${column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(sql)) {
        problems.push(`sessions.map.${field} names column "${column}", which sessions.sql does not select`)
      }
    }
  }

  return problems
}

/**
 * Every problem across a set of manifests, keyed by id.
 *
 * Used at startup: a manifest with a problem is reported and then still loaded, because
 * one broken adapter must not stop the other four from working. Reporting it as fatal
 * would turn a typo in the least useful source into a tool that does nothing.
 */
export function checkManifests(manifests) {
  const out = []
  for (const manifest of manifests ?? []) {
    const problems = checkManifest(manifest)
    if (problems.length > 0) out.push({ id: manifest.id, file: manifest.file, problems })
  }
  return out
}
