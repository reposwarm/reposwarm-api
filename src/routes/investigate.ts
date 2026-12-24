import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import * as temporal from '../services/temporal.js'
import * as dynamodb from '../services/dynamodb.js'
import { logger } from '../middleware/logger.js'
import { scrub } from '../middleware/scrub.js'
import { within } from '../utils/timeout.js'
import { config } from '../config.js'
import { logError, PublicError } from '../middleware/error-handler.js'
import { chooseModel, shortModel, workerProvider } from '../utils/model-choice.js'
import { repoKey, docKey, trimmedUrl, looksLikeUrl, docRepoName, unsafeText, unsafeUrlPath, nameKey, nameRuleError, isRawKey, hasRawCredential, hasUncutUserinfo, hasUserinfo, hasScpPassword, behindCredential, withoutUserinfo, RAW_CREDENTIAL } from '../utils/repo-key.js'

const router = Router()

// Payloads must match the worker's request models, field for field
// (reposwarm/reposwarm src/models/workflows.py). Pydantic drops unknown keys,
// so a misplaced field is lost silently. tests/contract/ checks the shapes
// against a copy of the worker's field list.
//
// The ranges below are the worker's own (pydantic Field limits and
// WorkflowConfig.validate_*), so a bad value gets a 400 here instead of a
// failed workflow run. Nothing is refused that the worker would take.

type Check = { value?: unknown; error?: string }

function optionalModel(raw: unknown): Check {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') return { error: 'model must be a string, e.g. claude-sonnet-5-5' }
  return { value: raw.trim() || undefined }
}

function optionalNumber(name: string, raw: unknown, min: number, max: number, integer: boolean): Check {
  if (raw === undefined || raw === null) return {}
  // Numeric strings were accepted before (Number(...)); keep them working.
  if (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw)) raw = Number(raw)
  if (typeof raw !== 'number' || !Number.isFinite(raw) || (integer && !Number.isInteger(raw)) || raw < min || raw > max) {
    return { error: `${name} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}` }
  }
  return { value: raw }
}

// The values pydantic's lax bool takes, so "false" means false.
const TRUE = new Set(['true', '1', 'yes', 'y', 'on', 't'])
const FALSE = new Set(['false', '0', 'no', 'n', 'off', 'f'])

function optionalBoolean(name: string, raw: unknown): Check {
  if (raw === undefined || raw === null) return { value: false }
  if (typeof raw === 'boolean') return { value: raw }
  if (raw === 1 || raw === 0) return { value: raw === 1 }
  if (typeof raw === 'string' && TRUE.has(raw.trim().toLowerCase())) return { value: true }
  if (typeof raw === 'string' && FALSE.has(raw.trim().toLowerCase())) return { value: false }
  return { error: `${name} must be true or false` }
}

// Temporal's default workflow ID limit is 1000 characters.
const MAX_REPO_NAME = 500
// A repo URL is part of a table key (DynamoDB: 2048 bytes per key), so it is
// capped well below that, before any table call.
export const MAX_REPO_URL_BYTES = 1000
// A repos list on /investigate/daily starts one run per repo; cap the count.
const MAX_REPOS = 50

function repoNameError(name: unknown): string | undefined {
  if (name === undefined || name === null || name === '') return 'repo_name is required'
  if (typeof name !== 'string') return 'repo_name must be a string'
  if (!name.trim()) return 'repo_name must not be blank'
  if (name.length > MAX_REPO_NAME) return `repo_name must be at most ${MAX_REPO_NAME} characters`
}

/** The model override to send, and a warning when the asked model is not sent as given. */
function modelOverride(asked: unknown, warnings: string[]): string | undefined {
  if (typeof asked !== 'string' || !asked) return undefined
  const provider = workerProvider()
  const choice = chooseModel(asked, provider)
  if (choice.warning) {
    warnings.push(choice.warning)
    logger.warn({ asked: shortModel(asked), sent: choice.model ?? null, provider }, choice.warning)
  }
  return choice.model
}

interface RunOptions { model?: string; maxTokens?: number; force: boolean }

export { repoKey }

// The repo a run belongs to, from the repo_url it was started with. Runs
// without one (none we start) fall back to the name in their input or id:
// a URL is keyed, a registered name is keyed by its URL, else the bare name.
// Ids: investigate-single-<name>-<digits> (API), investigate-single-repo-<name>
// (worker's daily child), investigate-single-repo-<name>-<hex> (worker client).
async function keyOfRun(run: temporal.OpenRun): Promise<string> {
  let input: any
  try {
    input = await temporal.startInput(run.workflowId, run.runId)
  } catch (err) {
    // No history (the run is gone): it is no repo's open run. Any other failure fails the start.
    if (err instanceof temporal.WorkflowNotFound) return `gone:${run.runId}`
    throw err
  }
  if (input && typeof input.repo_url === 'string' && input.repo_url) return repoKey(input.repo_url)
  const name = (typeof input?.repo_name === 'string' && input.repo_name) ||
    run.workflowId.replace(/^investigate-single-(repo-)?/, '').replace(/-(\d{8,}|[0-9a-f]{8})$/, '')
  if (looksLikeUrl(name)) return repoKey(name)
  // No lookup the table must refuse (an empty or over-long key): a foreign run must not block every start.
  if (!name || Buffer.byteLength(name, 'utf8') > MAX_REPO_URL_BYTES) return `name:${name}`
  const found = await tableGetRepo(name)
  return found?.url ? repoKey(found.url) : `name:${name}`
}

/** The repository table did not answer in time: 503, nothing was started. */
export class TableUnavailable extends PublicError {
  status = 503
  constructor(cause?: unknown) { super('The repository table (DynamoDB) is not available right now (slow, busy or unreachable); nothing was started. Try again.', { cause }) }
}

/** The table refused the API for a setup reason (key schema, role, missing table): 502, nothing started. */
export class TableRefused extends PublicError {
  status = 502
  constructor(cause?: unknown) { super('The repository table (DynamoDB) refused the API\'s request; nothing was started. Check DYNAMODB_TABLE and the API role.', { cause }) }
}

/** The table refused this one request (a ValidationException not about the key schema): 502, nothing started, the lease stays on. */
export class TableRejected extends PublicError {
  status = 502
  constructor(cause?: unknown) { super('The repository table (DynamoDB) rejected this request; nothing was started.', { cause }) }
}

/**
 * A table call in a start: bounded like a Temporal call, and its errors
 * answered honestly. Transient (slow, throttled, 5xx, network): 503. Setup
 * (key schema, permission, no table): `onSetup`, else 502. Other errors pass.
 */
async function table<T>(call: Promise<T>, onSetup?: (err: unknown) => T | Promise<T>): Promise<T> {
  try {
    return await within(call, config.temporalTimeoutMs, () => new TableUnavailable())
  } catch (err) {
    if (err instanceof TableUnavailable) throw err
    const kind = dynamodb.tableErrorKind(err)
    if (kind === 'transient') throw new TableUnavailable(err)
    if (kind === 'setup') { if (onSetup) return onSetup(err); throw new TableRefused(err) }
    if (kind === 'refused') throw new TableRefused(err)
    if (kind === 'invalid') throw new TableRejected(err)
    throw err
  }
}
// A start reads the table too (a name's URL, an old run's repo): bounded like a Temporal call.
const tableGetRepo = (name: string) => table(dynamodb.getRepo(name))

// A run's repo never changes, so its key is kept (by run id) across requests.
// A failed lookup is not kept, and fails the start (500/503): no key, no guess.
// The oldest entry goes first once it holds MAX_RUN_KEYS (more than the open
// runs a list may return), so a look never evicts keys it is still using.
const MAX_RUN_KEYS = 25000
const runKeys = new Map<string, Promise<string>>()
function cachedKeyOfRun(run: temporal.OpenRun): Promise<string> {
  const id = `${run.workflowId}\n${run.runId}`
  let k = runKeys.get(id)
  if (!k) {
    while (runKeys.size >= MAX_RUN_KEYS) runKeys.delete(runKeys.keys().next().value!)
    k = keyOfRun(run)
    runKeys.set(id, k)
    k.catch(() => runKeys.delete(id))
  }
  return k
}

/** Oldest first: start time, then run id, so every caller orders runs the same way. */
function older(a: { startTime: string; runId: string }, b: { startTime: string; runId: string }): number {
  const d = (Date.parse(a.startTime) || 0) - (Date.parse(b.startTime) || 0)
  return d !== 0 ? d : a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0
}

// At most this many history reads at once (the first look after a restart
// reads every open run's start input; later looks hit the cache).
const HISTORY_READS = 20
async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]) }
  }))
  return out
}

// ── One start at a time per repo ───────────────────────────────────────────
// Temporal's visibility list lags a start. Two starts of one repo that both
// look inside that lag would both run. So starts of one key wait for each
// other: in this process behind a lock, and across API copies behind a short
// lease in the DynamoDB table (a conditional write; it ends by itself after
// LEASE_MS if its holder dies). The run a start made is remembered, in this
// process and in the lease item, until Temporal says it is closed or gone; the
// next start asks Temporal for it directly (describe, no lag).
const LOCK_WAIT_MS = config.startWaitMs
const LEASE_MS = 60_000
const MAX_RECENT = 10_000

/** Another start of the same repo is still in progress here: 503, nothing started. */
export class StartBusy extends PublicError {
  status = 503
  constructor() { super('Another start of this repository is still in progress; nothing was started. Try again.') }
}

const locks = new Map<string, Promise<void>>()
export async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const turn = new Promise<void>(r => { release = r })
  const chained = prev.then(() => turn)
  locks.set(key, chained)
  void chained.then(() => { if (locks.get(key) === chained) locks.delete(key) })
  let timer: NodeJS.Timeout | undefined
  const got = await Promise.race([
    prev.then(() => true),
    new Promise<false>(r => { timer = setTimeout(() => r(false), LOCK_WAIT_MS) }),
  ])
  clearTimeout(timer)
  if (!got) { release(); throw new StartBusy() }
  try { return await fn() } finally { release() }
}

// Kept until Temporal says the run is closed or gone (not by age: the list
// can lag any amount). Bounded: the oldest key goes first past MAX_RECENT.
const recent = new Map<string, temporal.OpenRun>()
function remember(key: string, run: temporal.OpenRun) {
  recent.delete(key)
  while (recent.size >= MAX_RECENT) recent.delete(recent.keys().next().value!)
  recent.set(key, run)
}

/** The run as Temporal has it now if it is open (describe, no lag), else undefined. */
async function stillOpen(run: temporal.OpenRun): Promise<temporal.OpenRun | undefined> {
  try {
    // No runId: a start whose outcome is unknown; ask for the id's latest run.
    const d = await temporal.describeRun(run.workflowId, run.runId || undefined)
    // Temporal's start time, not the one a copy recorded with its own clock: every copy orders runs alike.
    if (d.status === 'RUNNING' || d.status === 'PAUSED') return { ...run, runId: run.runId || d.runId, startTime: d.startTime }
  } catch (err) {
    if (!(err instanceof temporal.WorkflowNotFound)) throw err
  }
  return undefined
}

/** The run this process started for key, if Temporal says it is still open; a closed one is forgotten. */
async function rememberedOpen(key: string): Promise<temporal.OpenRun | undefined> {
  const r = recent.get(key)
  if (!r) return undefined
  const open = await stillOpen(r)
  if (!open && recent.get(key) === r) recent.delete(key)
  return open
}

/** The first run of `runs` (oldest first) that Temporal says is open: the list can still show a closed one. */
async function firstOpen(runs: temporal.OpenRun[]): Promise<temporal.OpenRun | undefined> {
  for (const r of runs) {
    const open = await stillOpen(r)
    if (open) return open
  }
  return undefined
}

/** What a guarded start holds: the shared lease, and the run last recorded in it. */
interface Guard {
  run?: dynamodb.LeaseRun
  hold(run?: dynamodb.LeaseRun): Promise<boolean>
  /** Set when our run could not be recorded: the lease is then left to run out, not ended. */
  keep?: boolean
  /** Set when another copy took our lease during our start and its run could not be read. */
  blind?: boolean
}

// A table that cannot hold the lease at all (keyed differently, a role
// without UpdateItem, no table): starts fall back to this process's guard
// (the lock and the memory), as before the lease. Checked again after
// SETUP_RETRY_MS, so a fixed table is picked up. Never on a transient error.
const SETUP_RETRY_MS = 10 * 60_000
let leaseRefusedAt = -Infinity
/** Tests only: forget a table that refused the lease. */
export function forgetLeaseRefusal() { leaseRefusedAt = -Infinity; dynamodb.startLease.usable = true; delete dynamodb.startLease.reason; delete dynamodb.startLease.since }
const noLease = (): Guard => ({ hold: async () => true })
function leaseRefused(err: any): false {
  leaseRefusedAt = performance.now()
  const reason = `${String(err?.name ?? 'Error')}: the table cannot hold the start lease`
  dynamodb.startLease.usable = false
  dynamodb.startLease.reason = reason
  dynamodb.startLease.since = new Date().toISOString()
  // Once per SETUP_RETRY_MS, not per request.
  logger.warn({ err }, `${reason}; starts use this process's guard only (one run per repo is then per API copy). Check the table keys (repository_name + analysis_timestamp) and the API role (dynamodb:UpdateItem).`)
  return false
}

/**
 * A setup error on a take is confirmed on a fixed key of the API's own
 * before the copy falls back: an error that came from this repo's key, or a
 * blip, fails only this request (502) and the lease stays on.
 */
async function probeRefuses(err: unknown): Promise<'refused'> {
  const holder = `${holderPrefix}:probe:${++holders}`
  let probe: unknown
  try {
    const took = await within(dynamodb.takeLease(PROBE_KEY, holder, 5_000), config.temporalTimeoutMs, () => new TableUnavailable())
    if (took) await within(dynamodb.endLease(PROBE_KEY, holder), config.temporalTimeoutMs, () => new TableUnavailable()).catch(() => {})
  } catch (e) { probe = e }
  if (probe instanceof TableUnavailable || (probe && dynamodb.tableErrorKind(probe) === 'transient')) throw new TableUnavailable(err)
  if (probe && dynamodb.tableErrorKind(probe) === 'setup') { leaseRefused(probe); return 'refused' }
  logger.warn({ err }, 'The table refused one start lease but holds the probe lease; only this start failed')
  throw new TableRefused(err)
}
const PROBE_KEY = '#probe'

const holderPrefix = randomUUID()
let holders = 0

/** A repo key for the log. The key of a URL that does not parse is its text, with a password before the last '@'. */
const loggedKey = behindCredential

/**
 * Hold the shared lease of key for fn: wait (bounded by LOCK_WAIT_MS) while
 * another API copy holds it. A table that does not answer in time is 503,
 * nothing started. The lease is ended after fn; if that fails it ends by
 * itself after LEASE_MS.
 */
async function withLease<T>(key: string, fn: (guard: Guard) => Promise<T>): Promise<T> {
  if (performance.now() - leaseRefusedAt < SETUP_RETRY_MS) return fn(noLease())
  const holder = `${holderPrefix}:${++holders}`
  // The wait is timed on this process's own clock; the lease's expiry is wall
  // time, which every copy shares.
  const until = performance.now() + LOCK_WAIT_MS
  let took: { run?: dynamodb.LeaseRun } | false | 'refused'
  const take = () => {
    const call = dynamodb.takeLease(key, holder, LEASE_MS)
    return table<{ run?: dynamodb.LeaseRun } | false | 'refused'>(call, err => probeRefuses(err)).catch(err => {
      // Timed out: the write may still land and hold the repo for LEASE_MS. End it if it does.
      if (err instanceof TableUnavailable) void call.then(async got => { if (got) await dynamodb.endLease(key, holder) }).catch(() => {})
      throw err
    })
  }
  while (!(took = await take())) {
    if (performance.now() >= until) throw new StartBusy()
    await new Promise(r => setTimeout(r, 50 + Math.random() * 150))
  }
  if (took === 'refused') return fn(noLease())
  if (!dynamodb.startLease.usable) { dynamodb.startLease.usable = true; delete dynamodb.startLease.reason; delete dynamodb.startLease.since }
  const guard: Guard = { run: took.run, hold: run => table(dynamodb.holdLease(key, holder, LEASE_MS, run)) }
  try {
    return await fn(guard)
  } finally {
    // A run we could not record stays guarded by the lease until it runs
    // out (LEASE_MS), long enough for the list to show the run.
    if (guard.keep) logger.warn({ key: loggedKey(key) }, 'Start lease left to run out: its run is not recorded in it')
    else await table(dynamodb.endLease(key, holder)).catch(err => logger.warn({ err, key: loggedKey(key) }, 'Could not end a start lease; it ends by itself'))
  }
}

/** Both guards: this process's lock, then the lease shared by all API copies. */
async function guarded<T>(key: string, fn: (guard: Guard) => Promise<T>): Promise<T> {
  try {
    return await withKeyLock(key, () => withLease(key, fn))
  } catch (err) {
    // A start route says what happened to the start: Temporal failed before
    // it (a start whose outcome is unknown says so itself).
    // A duplicate we could not end keeps its own answer (DuplicateLeft is not a TemporalUnavailable).
    if (err instanceof temporal.TemporalUnavailable && !(err instanceof temporal.StartUnknown)) {
      throw err instanceof temporal.TemporalBusy
        ? new temporal.TemporalBusy(err, 'The workflow service (Temporal) is busy (rate limit); nothing was started. Try again in a few seconds.')
        : new temporal.TemporalUnavailable(err, 'The workflow service (Temporal) did not answer; nothing was started. Try again.')
    }
    throw err
  }
}

/**
 * Start, and remember the run at once (here and in the lease): an error later
 * in the request must not hide it from the next start. The lease is renewed
 * first: if another copy took it over meanwhile, nothing is started (503).
 * A start whose outcome is unknown is remembered by id, as it may still land.
 */
async function startRemembered(key: string, guard: Guard, workflowType: string, workflowId: string, input: Record<string, unknown>): Promise<string> {
  if (!(await guard.hold())) throw new StartBusy()
  const record = async (run: temporal.OpenRun) => {
    remember(key, run)
    // Two tries. If the run still is not recorded (the table hung, throttled
    // or failed), the lease is not ended early: it runs out by itself, so
    // another copy waits instead of starting while the list may still lag.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if (await guard.hold(run)) return
        // Our lease ended while the start was in flight (a stall, or a copy
        // whose clock is far ahead) and another copy took it: its run, if it
        // made one, is in the item now. The second look weighs it against ours.
        logger.warn({ workflowId, key: loggedKey(key) }, 'A start outlived its lease; checking the run another copy recorded')
        try {
          guard.run = await table(dynamodb.leaseRun(key))
        } catch (err) {
          // We cannot see whether that copy started a run: our run must not stay (see afterStart).
          logger.warn({ err, workflowId, key: loggedKey(key) }, 'Could not read the run of the copy that took over the lease')
          guard.blind = true
        }
        return
      } catch (err) {
        logger.warn({ err, workflowId, attempt }, 'Could not record a run in its start lease')
      }
    }
    guard.keep = true
  }
  try {
    const runId = await temporal.startWorkflow(workflowType, workflowId, [input])
    await record({ workflowId, runId, startTime: new Date().toISOString() })
    return runId
  } catch (err) {
    // Any failure but "already started" may come after the run was created
    // (a dropped connection, an internal error): remember the id, so the next
    // start asks Temporal about it. If no such run exists it is forgotten.
    if (alreadyStarted(err)) throw err
    await record({ workflowId, runId: '', startTime: new Date().toISOString() })
    if (err instanceof temporal.StartUnknown) throw err
    // The call failed with an answer (an internal error, a rate limit from a
    // proxy, anything): the run may still have been created first. Ask
    // Temporal, so the answer never says "nothing was started" for a run
    // that is open.
    let landed: Awaited<ReturnType<typeof temporal.describeRun>>
    try {
      landed = await temporal.describeRun(workflowId)
    } catch (e) {
      if (e instanceof temporal.WorkflowNotFound) throw err
      logger.warn({ err: e, workflowId }, 'A start failed and Temporal could not say whether its run exists')
      throw Object.assign(new temporal.StartUnknown(err, workflowId), err instanceof temporal.TemporalBusy ? { retryAfter: err.retryAfter } : {})
    }
    if (landed.status !== 'RUNNING' && landed.status !== 'PAUSED') throw err
    logger.warn({ err, workflowId, runId: landed.runId }, 'A start call failed, but its run was created; answering as started')
    await record({ workflowId, runId: landed.runId, startTime: landed.startTime })
    return landed.runId
  }
}

/**
 * Runs of a key that may be open, oldest first: the visibility list (keyed as
 * `keyOf` says), the run this process remembers and the run recorded in the
 * lease. List rows are not yet checked: firstOpen asks Temporal.
 */
async function openRunsOf(key: string, workflowType: string, keyOf: (r: temporal.OpenRun) => Promise<string>, guard?: Guard, withPaused = true): Promise<temporal.OpenRun[]> {
  const open = await temporal.listOpenRuns(workflowType, withPaused)
  const keys = await mapLimit(open, HISTORY_READS, keyOf)
  const found = open.filter((_, i) => keys[i] === key)
  for (const extra of [await rememberedOpen(key), guard?.run && await stillOpen(guard.run)]) {
    if (extra && !found.some(r => r.runId === extra.runId)) found.push(extra)
  }
  return found.sort(older)
}
const openSingleRuns = (key: string, guard?: Guard, withPaused = true) => openRunsOf(key, 'InvestigateSingleRepoWorkflow', cachedKeyOfRun, guard, withPaused)
const BATCH_KEY = '#batch'
const openBatchRuns = (guard?: Guard, withPaused = true) => openRunsOf(BATCH_KEY, 'InvestigateReposWorkflow', async () => BATCH_KEY, guard, withPaused)

// Why a repo_name is refused for its credential, or undefined. A URL name the
// API reads as a repo (nameKey) goes to the worker as its key, with no
// userinfo; any other name goes on as typed, there and into the workflow id.
const nameCredential = (name: string) =>
  hasScpPassword(name) ? 'holds a password (user:password@host:path); name the repo without it'
    : hasRawCredential(name) ? RAW_CREDENTIAL
      : hasUncutUserinfo(name) || (nameKey(name) === undefined && hasUserinfo(name)) ? 'holds a user or password (user:password@); put it in repo_url only'
        : undefined

// Text goes into answers only cut short and scrubbed: it can carry a token.
const shownText = (s: string) => scrub(s.length > 200 ? s.slice(0, 200) + '...' : s)
// A repo as the caller named it: without its credential too. The credential goes first: the cut could take its '@', and
// scrub() does not see one that holds a raw '/'.
const shown = (repo: string) => shownText(nameCredential(repo) ? behindCredential(repo) : withoutUserinfo(repo))

function runningAnswer(repo: string, run: { workflowId: string; runId?: string }): RunResult {
  return {
    repo: shown(repo), status: 'already_running', workflowId: run.workflowId, ...(run.runId ? { runId: run.runId } : {}),
    error: `an investigation of '${shown(repo)}' is already running (${shownText(run.workflowId)})`,
  }
}

interface RunResult { repo: string; status: 'started' | 'already_running' | 'rejected' | 'failed'; workflowId?: string; runId?: string; error?: string; mayExist?: boolean }

// The UI proxy and the CLI put the id in one URL path segment: no '/', '\', '%', '?', '#' or control characters.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const idSafe = (s: string) => s.replace(/[/\\%?#\u0000-\u001f\u007f]/g, '_')

/** Start one InvestigateSingleRepoWorkflow. Never throws for bad input or a duplicate. */
async function startSingleRun(repoName: string, repoUrl: unknown, opts: RunOptions): Promise<RunResult> {
  const repo = repoName.trim()
  // A name with a credential that would go into the workflow id, the worker's
  // repo_name and the 409 text: refused, and the answer names the repo without it.
  const credential = nameCredential(repo)
  if (credential) return { repo: shown(repo), status: 'rejected', error: `repo_name ${credential}` }
  let url = repoUrl
  // Where the URL came from, as error texts name it: the field the caller sent, or the row.
  let urlFrom = 'repo_url'
  if (!url) {
    // If repo_name looks like a URL, use it directly
    if (repo.startsWith('http://') || repo.startsWith('https://') || repo.startsWith('git@')) {
      url = repo
      urlFrom = 'repo_name'
    } else {
      const found = await tableGetRepo(repo)
      if (found) { url = found.url; urlFrom = `the URL registered for '${shown(repo)}'` }
    }
  }
  // A pasted repo_url (mapRepo did the same for a row's URL).
  url = trimmedUrl(url)
  // The worker refuses an empty or non-http(s) URL.
  if (!url) return { repo: shown(repo), status: 'rejected', error: `repo_url is required: no repo named '${shown(repo)}' is registered` }
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
    return { repo: shown(repo), status: 'rejected', error: `${urlFrom} must start with http:// or https://` }
  }
  // Such a URL does not clone (its host is read wrong), and its key would hold the secret.
  if (hasRawCredential(url)) return { repo: shown(repo), status: 'rejected', error: `${urlFrom} ${RAW_CREDENTIAL}` }
  if (Buffer.byteLength(url, 'utf8') > MAX_REPO_URL_BYTES || Buffer.byteLength(repoKey(url), 'utf8') > MAX_REPO_URL_BYTES) {
    return { repo: shown(repo), status: 'rejected', error: `${urlFrom} must be at most ${MAX_REPO_URL_BYTES} bytes` }
  }

  // After decoding, a name (or a URL name's path) the worker, the wiki and
  // the CLI can carry: no control character, NUL, '\\', '?', '#', '%' or bidi control.
  // The URL's userinfo is not checked, and a plain name's repo_url is not:
  // the docs go under the plain name.
  if (looksLikeUrl(repo) ? unsafeUrlPath(repo) : unsafeText(repo)) {
    return { repo: shown(repo), status: 'rejected', error: `${looksLikeUrl(repo) ? 'the path of the repo_name URL' : 'repo_name'} holds a character docs cannot be saved under (a control character, \\, ?, #, %, or a bidi control, also percent-encoded)` }
  }
  // The one rule (nameRuleError): a key-shaped name (a URL, or host~owner~repo)
  // must name the same repository as the URL the run clones.
  const ruleError = nameRuleError(repo, url)
  if (ruleError) return { repo: shown(repo), status: 'rejected', error: ruleError }
  // A run with a key-shaped name saves its docs under the URL's repo key
  // ('~' for '/'), not the name as typed, so the wiki finds them (R5-3).
  let docName = repo
  if (nameKey(repo) !== undefined) {
    // A URL with no host the API can read has no '~' doc name a row could
    // not also take as a plain name: such a URL runs by a plain name only.
    if (isRawKey(docKey(url))) return { repo: shown(repo), status: 'rejected', error: `${urlFrom} has no host the API can read (e.g. a port out of range); start it by a plain repo name` }
    docName = docRepoName(url)
    // A repo registered under that very name (another URL) owns those docs.
    const owner = await tableGetRepo(docName)
    if (owner && (!owner.url || docKey(owner.url) !== docKey(url))) {
      return { repo: shown(repo), status: 'rejected', error: `a different repository is registered as '${shownText(docName)}'; start this URL by a registered name` }
    }
  }

  // InvestigateSingleRepoRequest: repo_name, repo_url, repo_type, force,
  // config_overrides { claude_model, max_tokens, temperature, sleep_hours,
  // chunk_size, force_section }. No override: the worker uses its own
  // configured model (ANTHROPIC_MODEL) and max tokens.
  const workflowInput: Record<string, unknown> = { repo_name: docName, repo_url: url, force: opts.force }
  const overrides: Record<string, unknown> = {}
  if (opts.model) overrides.claude_model = opts.model
  if (opts.maxTokens !== undefined) overrides.max_tokens = opts.maxTokens
  if (Object.keys(overrides).length) workflowInput.config_overrides = overrides

  // One run per repository. The repo is its URL key, so every name and
  // spelling of one repo, and the worker's own runs of it, count as one.
  // 1. An open run of the repo: 409 naming it.
  const key = repoKey(url)
  return guarded(key, guard => guardedStart(repo, key, guard, workflowInput))
}

async function guardedStart(repo: string, key: string, guard: Guard, workflowInput: Record<string, unknown>): Promise<RunResult> {
  const open = await firstOpen(await openSingleRuns(key, guard))
  if (open) return runningAnswer(repo, open)

  // 2. Each run keeps its own id (start second, as before). Two starts of one
  // name in one second share it, and Temporal refuses the second.
  const ts = Math.floor(Date.now() / 1000)
  // scrub: a token pasted into repo_name must not become part of a workflow id.
  const workflowId = `investigate-single-${idSafe(scrub(looksLikeUrl(repo) ? key : repo))}-${ts}`
  let runId: string
  try {
    runId = await startRemembered(key, guard, 'InvestigateSingleRepoWorkflow', workflowId, workflowInput)
  } catch (err: any) {
    if (alreadyStarted(err)) return runningAnswer(repo, { workflowId })
    throw err
  }

  // 3. Two starts that both passed step 1 (neither saw the other yet): look
  // again. The oldest open run wins; a newer one ends itself at once. Both
  // racers order runs the same way (start time, then run id), so they agree.
  // The lock, the lease and the remembered runs already rule out a racer
  // from this API; the second look is for a run the worker or another
  // client started.
  // The second look skips the paused list: a run paused now was open, and listed, at the first look.
  const winner = await afterStart(key, guard, workflowId, runId, () => openSingleRuns(key, guard, false))
  if (winner) return runningAnswer(repo, winner)
  return { repo: shown(repo), status: 'started', workflowId, runId }
}

/**
 * The second look, after our start. If it fails (Temporal down or rate
 * limited, the table, anything) our run has started and is remembered, so
 * the answer is still "started", naming it; only the tie-break is skipped.
 * The one error kept: a duplicate we could not end (two runs open).
 */
async function afterStart(key: string, guard: Guard, workflowId: string, runId: string, look: () => Promise<temporal.OpenRun[]>): Promise<temporal.OpenRun | undefined> {
  // Another copy took our lease while our start was in flight, and the table
  // will not say what it started: ours could be a second run. End it, and say
  // so; no run is better than two (the caller tries again).
  if (guard.blind) {
    await endOurs(workflowId, runId, 'Duplicate risk: another API copy took over the start lease and its run could not be read')
    throw new StartAbandoned()
  }
  try {
    const mine = await temporal.describeRun(workflowId, runId)
    remember(key, { workflowId, runId, startTime: mine.startTime })
    return await endIfNewer(workflowId, { runId, startTime: mine.startTime }, await look())
  } catch (err: any) {
    if (err instanceof DuplicateLeft) throw err
    logger.warn({ workflowId, runId, err }, 'The second look after a start failed; the run is kept, the tie-break was skipped')
    return undefined
  }
}

/** Our start ended itself because it could not rule out a duplicate: 503, try again. */
export class StartAbandoned extends PublicError {
  status = 503
  constructor() { super('Another start of this repository took over while this one was in flight, and the repository table (DynamoDB) did not answer; this run was stopped to avoid a duplicate. Try again.') }
}

/**
 * Our new run may be a duplicate and could not be ended (three terminate
 * tries failed, for any reason): 500, naming our run. Never "nothing was
 * started": something was.
 */
export class DuplicateLeft extends PublicError {
  status = 500
  duplicateLeft = true
  constructor(cause: unknown, workflowId: string, runId: string, other?: temporal.OpenRun) {
    super(`This start made a run that may be a duplicate, and it could not be stopped: a duplicate run may be open (workflowId ${workflowId}, runId ${runId})${other ? `, next to ${other.workflowId} (run ${other.runId})` : ''}. Terminate one of them.`, { cause })
  }
}

/** Terminate our own new run (three tries); if that fails, two runs may be open: the error says so. */
async function endOurs(workflowId: string, runId: string, reason: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await temporal.terminateWorkflow(workflowId, reason, runId)
      return
    } catch (err) {
      if (err instanceof temporal.RunClosed || err instanceof temporal.WorkflowNotFound) return
      if (attempt >= 3) {
        logger.error({ workflowId, runId }, 'Could not end a possible duplicate run')
        throw new DuplicateLeft(err, workflowId, runId)
      }
      await new Promise(r => setTimeout(r, 200 * attempt))
    }
  }
}

/** After our start: the oldest open run older than ours ends ours, and is returned. */
async function endIfNewer(workflowId: string, mine: { runId: string; startTime: string }, open: temporal.OpenRun[]): Promise<temporal.OpenRun | undefined> {
  const runId = mine.runId
  // Only an older run Temporal says is open: never end ours for a closed one.
  const first = await firstOpen(open.filter(r => r.runId !== runId && older(r, mine) < 0).sort(older))
  if (!first) return undefined
  // Three tries: a failed terminate leaves two runs. If it still fails, the
  // error (500) names both runs.
  for (let attempt = 1; ; attempt++) {
    try {
      await temporal.terminateWorkflow(workflowId, `Duplicate start: ${first.workflowId} (run ${first.runId}) of the same repository is already running`, runId)
      return first
    } catch (err) {
      if (err instanceof temporal.RunClosed || err instanceof temporal.WorkflowNotFound) return first
      if (attempt >= 3) {
        logger.error({ workflowId, runId, older: first.workflowId, olderRunId: first.runId }, 'Could not end a duplicate run; two runs of one repository are open')
        throw new DuplicateLeft(err, workflowId, runId, first)
      }
      await new Promise(r => setTimeout(r, 200 * attempt))
    }
  }
}

// Temporal refuses a start whose workflow ID is already running. The client
// throws WorkflowExecutionAlreadyStartedError (no `code`); a raw gRPC error
// carries code 6 (ALREADY_EXISTS), on itself or as the cause.
function alreadyStarted(err: any): boolean {
  return err?.name === 'WorkflowExecutionAlreadyStartedError' || err?.code === 6 || err?.cause?.code === 6
}

function firstError(checks: Record<string, Check>): string | undefined {
  return Object.values(checks).find(c => c.error)?.error
}

router.post('/investigate/single', async (req, res) => {
  // Accept both snake_case (CLI) and camelCase (UI) parameter formats
  const { repo_name, repoName, repo_url, repoUrl, model, chunk_size, chunkSize, max_tokens, maxTokens, force } = req.body || {}
  const name = repo_name || repoName

  const nameError = repoNameError(name)
  if (nameError) { res.status(400).json({ error: nameError }); return }
  const checks = {
    model: optionalModel(model),
    max_tokens: optionalNumber('max_tokens', max_tokens ?? maxTokens, 100, 21000, true),
    force: optionalBoolean('force', force),
  }
  const error = firstError(checks)
  if (error) { res.status(400).json({ error }); return }

  const warnings: string[] = []
  const result = await startSingleRun(name, repo_url || repoUrl, {
    model: modelOverride(checks.model.value, warnings),
    maxTokens: checks.max_tokens.value as number | undefined,
    force: checks.force.value as boolean,
  })
  if (result.status === 'rejected') { res.status(400).json({ error: result.error }); return }
  if (result.status === 'already_running') { res.status(409).json({ error: result.error, workflowId: result.workflowId, ...(result.runId ? { runId: result.runId } : {}) }); return }

  // chunk_size is how many repos run in parallel; a single-repo run has no
  // use for it and the worker ignores it there. Clients (CLI, UI) still send
  // it, so it is accepted, not forwarded, and named in the response.
  const ignored = (chunk_size ?? chunkSize) !== undefined ? ['chunk_size'] : []
  res.status(202).json({ data: {
    workflowId: result.workflowId, status: 'started',
    ...(result.runId ? { runId: result.runId } : {}),
    ...(ignored.length ? { ignored } : {}),
    ...(warnings.length ? { warnings } : {}),
  } })
})

router.post('/investigate/daily', async (req, res) => {
  // Accept both snake_case (CLI) and camelCase (UI) parameter formats
  const body = req.body || {}
  const {
    sleep_hours, sleepHours,
    chunk_size, chunkSize,
    model,
    max_tokens, maxTokens,
    force,
    repos,
  } = body

  const checks = {
    sleep_hours: optionalNumber('sleep_hours', sleep_hours ?? sleepHours ?? 24, 0.1, 168, false),
    chunk_size: optionalNumber('chunk_size', chunk_size ?? chunkSize ?? 10, 1, 20, true),
    max_tokens: optionalNumber('max_tokens', max_tokens ?? maxTokens, 100, 21000, true),
    model: optionalModel(model),
    force: optionalBoolean('force', force),
  }
  const error = firstError(checks)
  if (error) { res.status(400).json({ error }); return }
  const warnings: string[] = []
  const chosenModel = modelOverride(checks.model.value, warnings)

  // A repos list (the UI's custom trigger): the worker's batch run cannot
  // take one and would run every enabled repo, so start one single-repo run
  // per listed repo instead. null and [] mean no list.
  if (repos !== undefined && repos !== null && !(Array.isArray(repos) && repos.length === 0)) {
    if (!Array.isArray(repos)) { res.status(400).json({ error: 'repos must be a list of repo names' }); return }
    const badIndex = repos.findIndex(r => repoNameError(r))
    if (badIndex >= 0) {
      res.status(400).json({ error: `repos[${badIndex}]: ${repoNameError(repos[badIndex])!.replace('repo_name ', '')}` }); return
    }
    const trimmed = repos.map((r: string) => r.trim())
    const names = [...new Set(trimmed)]
    const duplicates = [...new Set(trimmed.filter((r, i) => trimmed.indexOf(r) !== i))]
    if (names.length > MAX_REPOS) {
      res.status(400).json({ error: `repos may list at most ${MAX_REPOS} repos; got ${names.length}` }); return
    }
    const runs: RunResult[] = []
    for (const name of names) {
      try {
        runs.push(await startSingleRun(name, undefined, {
          model: chosenModel,
          maxTokens: checks.max_tokens.value as number | undefined,
          force: checks.force.value as boolean,
        }))
      } catch (err) {
        // Keep going: report the runs that did start, and this one as failed.
        logError(req, err, `fan-out: could not start the run for ${shown(name)}`)
        // An answer that says a run may exist (a duplicate left, a start of unknown outcome) keeps its text.
        const said = err instanceof DuplicateLeft || err instanceof temporal.StartUnknown || err instanceof StartAbandoned
        runs.push({ repo: shown(name), status: 'failed', error: said ? (err as Error).message : 'could not start the run (workflow service error); retry this repo', ...(said && !(err instanceof StartAbandoned) ? { mayExist: true } : {}) })
      }
    }
    const started = runs.filter(r => r.status === 'started').length
    // sleep_hours and chunk_size belong to the batch run; one run per repo has no use for them.
    const ignored = [
      ...((sleep_hours ?? sleepHours) !== undefined ? ['sleep_hours'] : []),
      ...((chunk_size ?? chunkSize) !== undefined ? ['chunk_size'] : []),
    ]
    const data = {
      status: started ? 'started' : 'not_started',
      mode: 'per_repo',
      started,
      runs,
      ...(duplicates.length ? { duplicates_removed: duplicates.map(shown) } : {}),
      ...(ignored.length ? { ignored } : {}),
      ...(warnings.length ? { warnings } : {}),
    }
    if (started) { res.status(202).json({ data }); return }
    // A failed entry whose run may be open (a duplicate left, an unknown outcome): never "no run started".
    if (runs.some(r => r.mayExist)) {
      res.status(503).json({ error: 'a run may have started: the workflow service failed (see runs)', data: { ...data, status: 'unknown' } }); return
    }
    if (runs.some(r => r.status === 'failed')) {
      res.status(503).json({ error: 'no run started: the workflow service failed', data }); return
    }
    if (runs.some(r => r.status === 'already_running')) {
      res.status(409).json({ error: 'no run started: ' + runs.filter(r => r.status === 'already_running').map(r => r.error).join('; '), data }); return
    }
    res.status(400).json({ error: 'no run started: ' + runs.map(r => `${r.repo}: ${r.error}`).join('; '), data })
    return
  }

  // One batch loop at a time: an open one answers 409 naming it, and a loop
  // that raced past that check ends itself if an older one is open (as for a
  // single run). The batch loop does not check single runs: its children
  // (investigate-single-repo-<repo>) can still run beside an open single run
  // of the same repo; only the worker can refuse that.
  // InvestigateReposRequest: force, claude_model, max_tokens, sleep_hours,
  // chunk_size, iteration_count
  const workflowInput: Record<string, unknown> = {
    force: checks.force.value,
    sleep_hours: checks.sleep_hours.value,
    chunk_size: checks.chunk_size.value,
    iteration_count: 0,
  }
  if (chosenModel) workflowInput.claude_model = chosenModel
  if (checks.max_tokens.value !== undefined) workflowInput.max_tokens = checks.max_tokens.value

  const running = (run: { workflowId: string; runId?: string }) => ({ status: 409, body: {
    error: `a daily investigation is already running (${run.workflowId})`, workflowId: run.workflowId, ...(run.runId ? { runId: run.runId } : {}),
  } })
  const answer = await guarded(BATCH_KEY, async (guard): Promise<{ status: number; body: object }> => {
    const open = await firstOpen(await openBatchRuns(guard))
    if (open) return running(open)
    const workflowId = `investigate-daily-${Date.now()}`
    let runId: string
    try {
      runId = await startRemembered(BATCH_KEY, guard, 'InvestigateReposWorkflow', workflowId, workflowInput)
    } catch (err) {
      if (!alreadyStarted(err)) throw err
      return running({ workflowId })
    }
    const winner = await afterStart(BATCH_KEY, guard, workflowId, runId, () => openBatchRuns(guard, false))
    if (winner) return running(winner)
    return { status: 202, body: { data: {
      workflowId,
      runId,
      status: 'started',
      sleepHours: checks.sleep_hours.value,
      chunkSize: checks.chunk_size.value,
      force: checks.force.value,
      ...(warnings.length ? { warnings } : {}),
    } } }
  })
  res.status(answer.status).json(answer.body)
})

export default router
