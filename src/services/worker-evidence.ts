import { config } from '../config.js'
import * as temporal from './temporal.js'

// What the API can see of workers it does not run (ECS, Kubernetes, another
// host): Temporal's pollers. Each worker process polls the shared queue
// (workflows and activities) and, from reposwarm #69 on, the clone queue
// `<queue>-clone`. Its own `<queue>-worker-<uuid>` queue has a random name
// Temporal cannot list, so it is not read.

/**
 * A poller counts as alive when it polled this recently. A live worker keeps a
 * long poll open on each queue it serves; Temporal ends an idle one after
 * about 60 s and the worker polls again at once, so a live worker's newest
 * poll is at most ~60 s old. A stopped worker stays in Temporal's poller list
 * (with its last poll time) for about 5 minutes. So: healthy for at most one
 * poll window plus 30 s of slack after it stops, then 'unknown' (listed, no
 * recent poll) until Temporal drops it. 3 minutes here (before) showed a
 * stopped worker healthy for 3 minutes (AWS e2e run 6).
 * shortcut: the API has no stop signal from a worker; a just-stopped worker
 * looks the same as a live one until it misses a poll. Worker heartbeats
 * (newer Temporal) would close that gap.
 */
export const FRESH_MS = 90_000
// A poll time this far ahead of our clock is clock skew, not evidence.
const SKEW_MS = 60_000

export interface SeenWorker {
  identity: string
  /** Newest poll seen on any queue, or '' when Temporal sent no time. */
  lastPoll: string
  /** 'healthy': polled within FRESH_MS. 'unknown': listed, but no recent poll time. */
  status: 'healthy' | 'unknown'
  queues: string[]
}

export interface WorkerEvidence {
  /** false: no queue could be read; nothing is known. */
  read: boolean
  /** false: some queue reads failed; the workers below are the ones seen on the rest. */
  complete: boolean
  workers: SeenWorker[]
}

export function queuesToRead(): { queue: string; type: 'workflow' | 'activity' }[] {
  const q = config.temporalTaskQueue
  return [{ queue: q, type: 'workflow' }, { queue: q, type: 'activity' }, { queue: `${q}-clone`, type: 'activity' }]
}

export function freshPoll(lastAccessTime: string, now = Date.now()): boolean {
  const t = Date.parse(lastAccessTime)
  if (!Number.isFinite(t)) return false
  const age = now - t
  return age >= -SKEW_MS && age <= FRESH_MS
}

async function readEvidence(): Promise<WorkerEvidence> {
  const reads = queuesToRead()
  const results = await Promise.allSettled(reads.map(r => temporal.queuePollers(r.queue, r.type)))
  const byId = new Map<string, { lastPoll: string; fresh: boolean; queues: Set<string> }>()
  results.forEach((r, i) => {
    if (r.status !== 'fulfilled') return
    const label = `${reads[i].queue} (${reads[i].type})`
    for (const p of r.value) {
      const w = byId.get(p.identity) ?? { lastPoll: '', fresh: false, queues: new Set<string>() }
      w.queues.add(label)
      if (freshPoll(p.lastAccessTime)) w.fresh = true
      if (p.lastAccessTime && (!w.lastPoll || Date.parse(p.lastAccessTime) > Date.parse(w.lastPoll))) w.lastPoll = p.lastAccessTime
      byId.set(p.identity, w)
    }
  })
  const ok = results.filter(r => r.status === 'fulfilled').length
  return {
    read: ok > 0,
    complete: ok === reads.length,
    workers: [...byId.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([identity, w]) => ({
      identity, lastPoll: w.lastPoll, status: w.fresh ? 'healthy' : 'unknown', queues: [...w.queues],
    })),
  }
}

// /health and /workers share one read for a few seconds: three Temporal calls
// per health probe would add to Temporal's namespace rate limit.
const CACHE_MS = 5_000
let cached: { at: number; value: Promise<WorkerEvidence> } | undefined

export function workerEvidence(): Promise<WorkerEvidence> {
  const now = Date.now()
  if (!cached || now - cached.at > CACHE_MS) cached = { at: now, value: readEvidence() }
  return cached.value
}

/** Tests only. */
export function forgetWorkerEvidence() { cached = undefined }
