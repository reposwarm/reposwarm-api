import { config } from '../config.js'
import * as temporal from './temporal.js'

// What the API can see of workers it does not run (ECS, Kubernetes, another
// host): Temporal's pollers. Each worker process polls the shared queue
// (workflows and activities) and, from reposwarm #69 on, the clone queue
// `<queue>-clone`. Its own `<queue>-worker-<uuid>` queue has a random name
// Temporal cannot list, so it is not read.

/** A poller counts as alive when it polled this recently. Workers poll again at least every ~70 s while idle. */
export const FRESH_MS = 3 * 60_000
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
