// Read-only mirror of every harness on this machine.
//
// The store owns a cache of normalized sessions keyed by manifest id, refreshed
// on an interval. Refreshes are cheap for SQLite (one indexed query) and for
// JSONL (a full read per file), but transcripts are only parsed on demand.

import {
  loadManifests,
  probeManifest,
  readSessions,
  readTurnTail,
  readTurns,
} from './manifest.js'
import { classify } from './status.js'
import { DEFAULT_CONFIG } from './config.js'
import { discoverClients, correlate } from './clients.js'
import path from 'node:path'
import { displayTitle } from './title.js'
import { expandPlaceholders } from './glob.js'
import { createJobQueue } from './jobs.js'
import { createStatusCache } from './status-cache.js'
import { publishedSessions } from './publish.js'
import { projectKey } from './project.js'
import { previewFromField } from './preview.js'

/**
 * How many transcripts `turnsFor` keeps.
 *
 * Sized against the largest real caller: the list asks for previews one project at
 * a time, and the biggest project here holds 70 sessions. Sixteen was enough for one
 * session and nothing else - see the note in `turnsFor` for the measurement.
 */
export const TURNS_CACHE_ENTRIES = 96

export class Store {
  /**
   * @param {object} [options]
   * @param {string} [options.manifestDir]
   * @param {number} [options.intervalMs]
   * @param {number} [options.sessionLimit]
   */
  constructor(options = {}) {
    this.manifestDir = options.manifestDir
    this.config = options.config ?? DEFAULT_CONFIG
    this.intervalMs = options.intervalMs ?? 5000
    // Per manifest. 200 was the old default, and on this machine it truncated claude
    // from 346 sessions to 200 - a 42% hole in every view built on `list()`, with
    // nothing anywhere saying so. 5000 is not a real limit; it is high enough that a
    // single harness would have to grow 14x to hit it, and the cost of listing sessions
    // is one directory read each.
    this.sessionLimit = options.sessionLimit ?? 5000
    this.manifests = []
    this.probes = new Map()
    this.sessions = []
    this.byKey = new Map()
    this.lastScanAt = null
    this.lastError = null
    this.timer = null
    this.listeners = new Set()
    this.clients = []
    this.clientError = null
    this.clientScanAt = null
    this.clientScanInFlight = null
    // Long-running handoffs. Owned by the store rather than by the server closure
    // so that every way of starting a server against this store reports the same
    // jobs - the desktop shell and `serve` then behave identically.
    this.jobs = createJobQueue()
    // Answers rather than transcripts - see `statusFor`. Separate from `_tailCache`
    // because that one holds turns and can only span a few sessions.
    this._statusCache = createStatusCache()
  }

  /** Load manifests and run a first scan. */
  init() {
    this.manifests = loadManifests(this.manifestDir)
    for (const manifest of this.manifests) {
      this.probes.set(manifest.id, probeManifest(manifest))
    }
    this.refresh()
    return this
  }

  on(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => this.refresh(), this.intervalMs)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Re-read every manifest's session list. */
  refresh() {
    const sessions = []
    const byKey = new Map()
    const probes = new Map()

    for (const manifest of this.manifests) {
      let list
      try {
        list = readSessions(manifest, { limit: this.sessionLimit })
        probes.set(manifest.id, { id: manifest.id, name: manifest.name, ok: true, error: null, sessions: list.length })
      } catch (err) {
        probes.set(manifest.id, {
          id: manifest.id,
          name: manifest.name,
          ok: false,
          error: err.message,
          sessions: 0,
        })
        continue
      }
      for (const session of list) {
        const key = `${manifest.id}:${session.id}`
        // A copy, not a mutation.
        //
        // `readSessions` serves these objects from its per-file cache, so writing
        // to them edits the cache. Cleaning a title in place made the second poll
        // clean an already-cleaned title: `titleRaw` became the fallback label, the
        // fallback flag cleared, and a session shown as `rakkoMemo` (no title of
        // its own) came to look like one the user had named. The list was still
        // readable, which is why it would not have been noticed - the honesty
        // marker just quietly disappeared after five seconds.
        const record = { ...session }
        record.key = key
        record.harnessName = manifest.name || manifest.id
        // Clean once, here, so every reader gets the same answer. Doing it in each
        // endpoint instead is how a list and its detail view end up showing two
        // different names for one session. `titleRaw` keeps what the harness
        // actually stored, for callers that need to match on it.
        const shown = displayTitle(session)
        record.titleRaw = shown.raw
        record.title = shown.title
        record.titleSource = shown.source
        record.titleIsFallback = shown.isFallback
        sessions.push(record)
        byKey.set(key, { manifest, session: record })
      }
    }

    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    this.sessions = sessions
    this.byKey = byKey
    this.probes = probes
    this.lastScanAt = Date.now()
    for (const listener of this.listeners) listener(this.sessions)

    // Client discovery is a separate, slower scan: it shells out to the OS and
    // makes HTTP probes, so it must not run on every 5s poll. It is refreshed
    // on demand and on a slow timer instead.
    this.refreshClients()
    return sessions
  }

  /** Discover running agent clients. Cheap to call, but it does touch the OS. */
  refreshClients() {
    if (this.clientScanInFlight) return this.clientScanInFlight
    this.clientScanInFlight = discoverClients()
      .then((result) => {
        this.clients = correlate(result.clients, this.harnessStatus())
        this.clientError = result.error
        this.clientScanAt = Date.now()
        return this.clients
      })
      .catch((err) => {
        this.clientError = err.message
        return []
      })
      .finally(() => {
        this.clientScanInFlight = null
      })
    return this.clientScanInFlight
  }

  /** Discovered clients, refreshed if the last scan is stale. */
  async clientsFresh({ maxAgeMs = 30000 } = {}) {
    if (!this.clientScanAt || Date.now() - this.clientScanAt > maxAgeMs) {
      await this.refreshClients()
    }
    return this.clients || []
  }

  /** Session records with a status, for the dashboard. */
  list({ turns = false } = {}) {
    return this.sessions.map((session) => {
      const entry = this.byKey.get(session.key)
      const transcript = turns ? this.turnsFor(session.key) : []
      const signals = this.signalsFor(entry)
      return {
        ...publicSession(session),
        status: classify(session, transcript, signals),
      }
    })
  }

  /**
   * Session records with a tail-only status. The status machine needs the last
   * few turns to spot aborts and quota errors, so this reads just the tail of
   * each transcript instead of the whole thing. That is cheap enough to run on
   * every poll for a few dozen sessions.
   */
  listWithTail({ tailTurns = 3 } = {}) {
    return this.sessions.map((session) => {
      const entry = this.byKey.get(session.key)
      const turns = entry ? this.tailFor(session.key, tailTurns) : []
      return {
        ...publicSession(session),
        status: classify(session, turns, this.signalsFor(entry)),
      }
    })
  }

  /**
   * Sessions as the list needs them: optional project scope, with a preview.
   *
   * Two costs are kept apart on purpose.
   *
   * Status needs the last few turns of a session, which is cheap per session but not
   * free for 580 of them: `listWithTail` takes 2374ms cold. A preview needs a
   * transcript read, and doing that for every session is the same 2.4s.
   *
   * So this takes a `cwd` and does the expensive part only for the sessions in it.
   * Measured on this machine: one project's worth is 151ms for a screenful, 63ms for
   * the next page, against 2374ms for the whole machine. Called with no `cwd` it
   * still works - that is the "show everything" view - but it is the slow path by
   * construction, not by accident.
   *
   * A preview from the harness's own field wins over one derived from the
   * transcript, because it costs nothing and the harness computed it from the
   * message it considered representative.
   */
  listForList({ cwd = null, withStatus = false } = {}) {
    const base = cwd === null ? this.list() : this.list().filter((s) => projectKey(s.cwd) === cwd || (cwd === 'unknown' && !s.cwd))
    // `kept` distinguishes "archived because it was handed off" from "saved on
    // purpose". The row shows a Save button until one of them has happened, so the
    // list has to know which - and it must be the same list the button writes to,
    // which is why this reads the publish store rather than a flag of its own.
    //
    // Read once for the whole list: a directory listing plus one small JSON each,
    // against a `meta.json` open per row if this were asked per session.
    const held = new Set()
    for (const entry of publishedSessions(this.config)) {
      held.add(`${entry.harness}:${entry.id}`)
    }
    return base.map((session) => {
      const stored = previewFromField(session.listPreview, session.listPreviewRole)
      // `status` is left null unless asked for.
      //
      // Computing it needs the last few turns, which is 1840ms for one project of 84
      // sessions - the list would not appear for nearly two seconds. So the default
      // answer reports the session without a status and `/api/session-status` fills
      // it in beside the render. A missing badge is visible; a guessed one is not.
      const status = withStatus ? this.statusFor(session) : null
      return {
        ...session,
        status,
        kept: held.has(session.key),
        preview: stored?.text ?? null,
        previewSource: stored?.source ?? null,
      }
    })
  }

  /**
   * Status for one session, from the cache when nothing has changed.
   *
   * The cache holds answers rather than transcripts: 512 small objects instead of
   * 512 multi-megabyte turn arrays, so it can span more than one project without
   * costing the memory the transcript cache would.
   */
  statusFor(session) {
    const entry = this.byKey.get(session.key)
    const stamp = `${session.updatedAt ?? 0}`
    const cached = this._statusCache.get(session.key, stamp)
    if (cached !== undefined) return cached
    const turns = entry ? this.tailFor(session.key, 3) : []
    const status = classify(session, turns, this.signalsFor(entry))
    this._statusCache.set(session.key, stamp, status)
    return status
  }

  /**
   * The last few turns of a session, cached until the session changes.
   *
   * Called for every session on every poll, so it must not re-read a transcript
   * that has not changed. Before this cache the panel re-parsed all 574
   * transcripts every four seconds - around two seconds of work against a
   * four-second interval - so the UI was permanently behind and felt frozen.
   *
   * Keyed on `updatedAt`, which is what a harness bumps when a conversation moves.
   * A cache entry for a session that has not been touched is still correct, and it
   * is the only reason the poll can keep up.
   */
  tailFor(key, count = 3) {
    const entry = this.byKey.get(key)
    if (!entry) return []
    const cacheKey = `${key}@${entry.session.updatedAt ?? 0}@${count}`
    const cache = (this._tailCache ??= new Map())
    const hit = cache.get(cacheKey)
    if (hit) return hit
    const turns = readTurnTail(entry.manifest, entry.session, count)
    cache.set(cacheKey, turns)
    // Bounded: sessions that never change would otherwise accumulate forever.
    // Half the session count is plenty for a poll that only ever looks at the
    // current snapshot.
    if (cache.size > 2000) {
      for (const old of cache.keys()) {
        cache.delete(old)
        if (cache.size <= 1000) break
      }
    }
    return turns
  }

  signalsFor(entry) {
    if (!entry) return {}
    const spec = entry.manifest.signals
    if (!spec) return {}
    const raw = entry.session.raw || {}
    const signals = {}
    for (const [name, column] of Object.entries(spec)) {
      if (typeof column !== 'string') continue
      const value = raw[column]
      if (value === undefined || value === null) continue
      signals[name] = name === 'running' ? Boolean(value) : value
    }
    return signals
  }

  /**
   * Turn counts for every known session.
   *
   * Used to judge which other sessions on the same project are substantial
   * enough to mention. Reading a bounded transcript for each is cheap and the
   * cache already handles repeats, so this does not need its own storage.
   */
  turnCounts() {
    // Bounded by design: the count only has to answer "substantial or not",
    // and the largest bounded value is well above any threshold used.
    const counts = new Map()
    for (const key of this.byKey.keys()) {
      counts.set(key, (this.turnsFor(key) || []).length)
    }
    return counts
  }

  /** Full transcript for one session, cached until the session changes. */
  turnsFor(key, { maxTurns = 400 } = {}) {
    const entry = this.byKey.get(key)
    if (!entry) return null
    // maxTurns belongs in the cache key. Without it, a caller asking for the
    // full transcript would be served a truncated cache entry built by an
    // earlier bounded read - which is exactly how the archive silently lost
    // turns.
    const cacheKey = `${key}@${entry.session.updatedAt ?? 0}@${maxTurns}`
    const cache = (this._turnCache ??= new Map())
    const hit = cache.get(cacheKey)
    if (hit) return hit
    const turns = readTurns(entry.manifest, entry.session, { maxTurns })
    cache.set(cacheKey, turns)
    // Bounded, but not at sixteen.
    //
    // The comment here used to say "only a handful are ever in play at once", which
    // is true for one session at a time and false for the list. Measured on this
    // machine: reading previews for the largest project (70 sessions) took 1585ms
    // cold and 1669ms *warm* - the second pass was slower, because 70 entries
    // against a 16-entry cache evicted every one of them before it was asked for
    // again. A cache that loses an entry before the caller returns to it is doing
    // pure work.
    //
    // 64 covers the largest project on this machine (70) short of a page, which is
    // what the UI asks for at a time. Beyond that, evicting is the right thing.
    if (cache.size > TURNS_CACHE_ENTRIES) {
      for (const oldest of cache.keys()) {
        cache.delete(oldest)
        if (cache.size <= TURNS_CACHE_ENTRIES) break
      }
    }
    return turns
  }

  detail(key) {
    const entry = this.byKey.get(key)
    if (!entry) return null
    const turns = this.turnsFor(key) || []
    return {
      ...publicSession(entry.session),
      status: classify(entry.session, turns, this.signalsFor(entry)),
      turns: turns.map((turn) => ({
        role: turn.role,
        at: turn.at,
        parts: turn.parts,
      })),
    }
  }

  harnessStatus() {
    return this.manifests.map((manifest) => {
      const probe = this.probes.get(manifest.id) || {}
      return {
        id: manifest.id,
        name: manifest.name || manifest.id,
        storage: manifest.storage.type,
        // The declared templates, unexpanded: `{appData}/Cindy/cindy-*.db`. Kept
        // because they are what a manifest author compares against.
        paths: [].concat(manifest.storage.path),
        // The same patterns resolved against this machine. This is what an empty
        // screen has to show: `{appData}` is not a place the reader can go and look,
        // and "where would it have been" is the question that tells them whether the
        // agent has ever run here.
        lookedIn: resolvedPatterns(manifest),
        notes: manifest.notes,
        ok: Boolean(probe.ok),
        error: probe.error || null,
        sessions: probe.sessions ?? 0,
        // A manifest that is structurally wrong is reported even when it happens to
        // return sessions - `idPath` mistyped produced session ids that were file
        // paths, and nothing said so.
        problems: manifest.problems ?? [],
        // A manifest with problems is not "ok" for the purpose of reading data. It
        // may still be probed, but a caller deciding whether to trust this source
        // needs to know the difference between "no sessions" and "cannot read".
        readable: Boolean(probe.ok) && (manifest.problems ?? []).length === 0,
      }
    })
  }
}


/**
 * The manifest's storage patterns, expanded.
 *
 * `probe.files` is what was actually found, and it is empty in exactly the case
 * where the reader needs to know where to look. Expanding the patterns answers that
 * without reading anything, so the empty screen can say a real path.
 *
 * A pattern that cannot be expanded (an unknown placeholder) is passed through
 * unchanged rather than dropped: a template string is still better than a blank.
 */
function resolvedPatterns(manifest) {
  return [].concat(manifest.storage.path).map((pattern) => {
    try {
      // Normalised to this platform's separator: the manifest writes `/` inside a
      // template, and a path that mixes both reads as two different places.
      return expandPlaceholders(pattern).replace(/[\\/]+/g, path.sep)
    } catch {
      return pattern
    }
  })
}

/** Strip raw driver rows before sending a session over the wire. */
function publicSession(session) {
  const { raw, ...rest } = session
  return rest
}
