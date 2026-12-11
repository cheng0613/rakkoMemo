// Progress for a handoff.
//
// A handoff is one HTTP request that can take a minute: build a project brief,
// build the packet (which may call a model), then deliver. The panel could only
// say "生成中…（可能需要几十秒）" and then show nothing until it finished, so a slow
// handoff was indistinguishable from a hung one.
//
// The fix is not a shorter request - the work is what it is - but reporting as it
// goes. A job is started, the caller polls it, and each stage is announced when it
// starts and when it ends. What that buys is the difference between "still working
// on the brief" and "nothing is happening".
//
// Two things this deliberately does NOT do:
//
//   - It does not estimate a duration. How long a stage takes depends on the model
//     the user configured and whether the network is up. A countdown invented on
//     the client would be wrong exactly when it mattered.
//   - It does not retain finished jobs. A job is held while it runs and for a short
//     while after, so a poll that arrives just after completion still finds it; it
//     is then dropped. Keeping them would grow without bound for no answer.
//
// This is in-memory and per-process on purpose: a job describes work happening in
// this process right now, and a persisted record of one would be a second source of
// truth about whether a handoff is running.

/** Stages, in the order a handoff moves through them. */
export const HANDOFF_STAGES = [
  { id: 'brief', label: '项目简报' },
  { id: 'packet', label: '生成交接包' },
  { id: 'deliver', label: '送给目标 Agent' },
]

/** How long a finished job stays readable, so a late poll still sees the result. */
const KEEP_FINISHED_MS = 5 * 60 * 1000

export function createJobQueue({ now = () => Date.now() } = {}) {
  const jobs = new Map()
  let seq = 0

  const sweep = () => {
    const cutoff = now() - KEEP_FINISHED_MS
    for (const [id, job] of jobs) {
      if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id)
    }
  }

  return {
    /**
     * Start a job and return its id immediately.
     *
     * `run` receives an object with `stage(id)` and `note(text)`, and its resolved
     * value becomes the job's result. A rejection becomes the job's error - it is
     * never thrown at the caller, because the caller is a poll that has already
     * returned.
     */
    start({ key, target, stages = HANDOFF_STAGES }, run) {
      seq += 1
      const id = `job-${seq}-${Math.floor(now() % 1e6)}`
      const job = {
        id,
        key,
        target,
        startedAt: now(),
        finishedAt: null,
        error: null,
        result: null,
        current: null,
        stages: stages.map((s) => ({ ...s, state: 'pending', startedAt: null, endedAt: null, note: null })),
      }
      jobs.set(id, job)

      const find = (stageId) => job.stages.find((s) => s.id === stageId)

      const api = {
        /** Mark a stage as started. Whatever was running is left as it is. */
        stage(stageId, note = null) {
          const stage = find(stageId)
          if (!stage) return
          stage.state = 'running'
          stage.startedAt = now()
          stage.note = note
          job.current = stageId
        },
        /** Mark a stage as done. */
        done(stageId, note = null) {
          const stage = find(stageId)
          if (!stage) return
          stage.state = 'done'
          stage.endedAt = now()
          if (note) stage.note = note
          job.current = null
        },
        /** Mark a stage as failed, so the panel can say which one. */
        fail(stageId, note = null) {
          const stage = find(stageId)
          if (!stage) return
          stage.state = 'failed'
          stage.endedAt = now()
          if (note) stage.note = note
          job.current = null
        },
        /** Attach a note to the stage that is running. */
        note(text) {
          const stage = job.current ? find(job.current) : null
          if (stage) stage.note = text
        },
      }

      // Deliberately not awaited: `start` returns an id at once, and the work
      // continues in this process. The promise is settled into the job rather than
      // thrown, since nothing is waiting on it.
      Promise.resolve()
        .then(() => run(api))
        .then((result) => {
          job.result = result ?? null
          job.finishedAt = now()
          job.current = null
          // A stage left running when the work returned would keep the panel
          // showing "进行中" under a result that already arrived.
          for (const stage of job.stages) {
            if (stage.state === 'running') {
              stage.state = 'done'
              stage.endedAt = job.finishedAt
            }
          }
          sweep()
        })
        .catch((err) => {
          job.error = err?.message ?? String(err)
          job.finishedAt = now()
          job.current = null
          const running = job.stages.find((s) => s.state === 'running')
          if (running) {
            running.state = 'failed'
            running.endedAt = job.finishedAt
            running.note = job.error
          }
          sweep()
        })

      return id
    },

    /** The job, or null. Returns a plain object so a caller cannot mutate it. */
    get(id) {
      const job = jobs.get(id)
      if (!job) return null
      return {
        id: job.id,
        key: job.key,
        target: job.target,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        running: job.finishedAt === null,
        current: job.current,
        stages: job.stages.map((s) => ({ ...s })),
        error: job.error,
        result: job.result,
      }
    },

    /** Reap expired jobs. Exposed so a test does not have to wait five minutes. */
    sweep,
  }
}
