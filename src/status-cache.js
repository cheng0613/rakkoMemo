// Status without reading every transcript.
//
// A session's status - `没回复`, `额度耗尽`, `上下文将满` - needs its last few turns.
// That is cheap for one session and expensive for a list: 1840ms for the 84 sessions
// of one project on this machine, because it opens 84 transcripts.
//
// The cost has to go somewhere, and the question is where it does least harm. Three
// options were measured:
//
//   compute before replying      honest and late - the list does not appear for
//                                nearly two seconds, which is what made the panel
//                                feel frozen in the first place
//   compute on first view only   fast until the reader opens a second project
//   compute alongside, report    the list appears immediately with `status: null`,
//                                and a second request fills it in
//
// The third is chosen. Its cost is that a badge can be missing for a moment, and
// that is visible rather than wrong: a row with no status is drawn without a badge,
// where a row with a guessed status would assert something untrue. The UI labels the
// gap rather than filling it with `空闲`, which is what it used to do.
//
// What this caches is the *answer*, not the transcript: two hundred small objects
// instead of two hundred multi-megabyte turn arrays. It is bounded and evicts the
// oldest, because the newest sessions are the ones on screen.

/** How many computed statuses to keep. Above any single project's size here. */
const MAX_ENTRIES = 512

export function createStatusCache({ limit = MAX_ENTRIES } = {}) {
  // key -> { stamp, status }
  const entries = new Map()

  return {
    /**
     * The cached status for `key`, or undefined.
     *
     * `stamp` must change whenever the session does - `updatedAt` is what a harness
     * bumps - because a status computed before a new turn describes a conversation
     * that has moved on. Returning a stale badge is worse than returning none: it is
     * the difference between "we do not know yet" and "we know, and it is wrong".
     */
    get(key, stamp) {
      const hit = entries.get(key)
      if (!hit || hit.stamp !== stamp) return undefined
      // Refresh position: a session that keeps being asked about is on screen, and
      // should not be evicted before one that has not been looked at for an hour.
      entries.delete(key)
      entries.set(key, hit)
      return hit.status
    },

    set(key, stamp, status) {
      entries.delete(key)
      entries.set(key, { stamp, status })
      if (entries.size > limit) {
        for (const oldest of entries.keys()) {
          entries.delete(oldest)
          if (entries.size <= limit) break
        }
      }
    },

    /** What is cached, and how much of it, for a caller that needs to report it. */
    size() {
      return entries.size
    },

    clear() {
      entries.clear()
    },
  }
}
