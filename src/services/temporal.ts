import { Connection, Client } from '@temporalio/client'
import { config } from '../config.js'
import { logger } from '../middleware/logger.js'
import { PublicError, expectedOutage } from '../middleware/error-handler.js'
import { WorkflowEvent, WorkflowExecution, WorkflowHistory } from '../types/index.js'
import { formatStartedAgo, isWorkflowStale } from '../utils/helpers.js'
import { within } from '../utils/timeout.js'

let grpcClient: Client | null = null

async function getGrpcClient(): Promise<Client> {
  if (!grpcClient) {
    let connection: Connection
    try {
      connection = await bounded(Connection.connect({ address: config.temporalServerUrl }))
    } catch (e) {
      throw new TemporalUnavailable(e) // nothing was sent
    }
    grpcClient = new Client({ connection, namespace: config.temporalNamespace })
  }
  return grpcClient
}

function normalizeStatus(raw: string): string {
  return raw
    .replace('WORKFLOW_EXECUTION_STATUS_', '')
    .toLowerCase()
    .replace(/^\w/, c => c.toUpperCase())
}

// === HTTP reads (Temporal UI proxy) ===

// A Temporal call (HTTP or gRPC) that takes longer than this is given up (503).
const HTTP_TIMEOUT_MS = config.temporalTimeoutMs

/** Temporal is down, slow, busy or failing: 503. A start route says nothing was started. */
export class TemporalUnavailable extends PublicError {
  status = 503
  constructor(cause?: unknown, message = 'The workflow service (Temporal) did not answer. Try again.') { super(message, { cause }) }
}

/** Temporal's rate limit (HTTP 429, e.g. "namespace rate limit exceeded"): 503 with Retry-After. */
export class TemporalBusy extends TemporalUnavailable {
  retryAfter = 2
  constructor(cause?: unknown, message = 'The workflow service (Temporal) is busy (rate limit). Try again in a few seconds.') { super(cause, message) }
}

/** A start Temporal did not answer in time: it may still land. */
export class StartUnknown extends TemporalUnavailable {
  constructor(cause: unknown, readonly workflowId: string) {
    super(cause, 'The workflow service (Temporal) did not answer in time; the run may have started. Check the workflow list before you try again.')
  }
}

const START_MARGIN_MS = 1000

/** Temporal's HTTP API refused the API itself (401/403): a setup problem, not a missing workflow. */
export class TemporalForbidden extends PublicError {
  status = 502
  constructor(httpStatus: number) {
    super(`The workflow service (Temporal) refused the API's request (HTTP ${httpStatus}); nothing was started. Check TEMPORAL_HTTP_URL and any access rule in front of it.`)
  }
}

class TimedOut extends Error { constructor() { super(`Temporal did not answer within ${HTTP_TIMEOUT_MS} ms`) } }

/**
 * Every Temporal call, HTTP or gRPC, ends within HTTP_TIMEOUT_MS. The fetch
 * also carries an abort signal; this timer does not rely on it.
 */
const bounded = <T>(call: Promise<T> | T): Promise<T> => within(call, HTTP_TIMEOUT_MS, () => new TimedOut())


async function temporalGet(path: string): Promise<any> {
  const url = `${config.temporalHttpUrl}/api/v1/namespaces/${config.temporalNamespace}${path}`
  let res: Response
  try {
    res = await bounded(fetch(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) }))
  } catch (e) {
    throw new TemporalUnavailable(e) // refused, reset, DNS, or timed out
  }
  if (!res.ok) {
    const err = Object.assign(new Error(`Temporal HTTP ${res.status}: ${await bounded(res.text()).catch(() => '')}`), { httpStatus: res.status })
    // httpStatus, not status: the error handler answers with `status`, and
    // only the workflow reads below turn Temporal's 404 into ours.
    if (res.status >= 500) throw new TemporalUnavailable(err)
    if (res.status === 429) throw new TemporalBusy(err)
    if (res.status === 401 || res.status === 403) {
      logger.warn({ err }, 'Temporal HTTP API refused the request')
      throw new TemporalForbidden(res.status)
    }
    throw err
  }
  try {
    return await bounded(res.json())
  } catch (e) {
    throw new TemporalUnavailable(e) // body cut off or timed out mid-read
  }
}

// gRPC: UNAVAILABLE (14) or DEADLINE_EXCEEDED (4), on the error or its cause,
// or a failed connect.
function grpcUnavailable(err: any): boolean {
  const code = err?.code ?? err?.cause?.code
  return err instanceof TimedOut || code === 14 || code === 4 || err?.name === 'TransportError'
}

// gRPC RESOURCE_EXHAUSTED (8), on the error or its cause: Temporal's rate
// limit. The server refuses before it acts, so a start was not created.
function grpcBusy(err: any): boolean {
  return (err?.code ?? err?.cause?.code) === 8
}

/** Temporal has no workflow (or run) with this id: the route answers 404. */
export class WorkflowNotFound extends PublicError {
  status = 404
  constructor(cause?: unknown) { super('Workflow not found', { cause }) }
}

// Temporal's HTTP API answers 404 for an unknown workflow or run; the gRPC
// client throws WorkflowNotFoundError (gRPC NOT_FOUND), also for a terminate
// of a run that has already closed. A run id that is no UUID names no run
// either: Temporal calls it invalid (HTTP 400, gRPC INVALID_ARGUMENT).
function notFound(err: any): boolean {
  const refused = err?.httpStatus === 400 || (err?.code ?? err?.cause?.code) === 3
  const invalidRunId = refused && /invalid run ?id/i.test(`${err.message} ${err.cause?.message}`)
  return err?.httpStatus === 404 || err?.name === 'WorkflowNotFoundError' || invalidRunId
}

// Temporal's own name for it. It ignores a name it does not know, such as `runId`, and answers with the newest run.
function runQuery(runId?: string): string {
  return runId ? `?execution.runId=${encodeURIComponent(runId)}` : ''
}

/** A page token Temporal did not take (made up, cut, or from another query): 400. */
export class BadPageToken extends PublicError {
  status = 400
  constructor(cause?: unknown) { super('nextPageToken is not valid: pass back the nextPageToken of an earlier answer, unchanged', { cause }) }
}

export async function listWorkflows(limit = 50, enrichFailed = false, pageToken = ''): Promise<{ executions: WorkflowExecution[]; nextPageToken?: string }> {
  // pageSize: the name Temporal's HTTP API takes (maximumPageSize is ignored).
  let data: any
  try {
    data = await temporalGet(`/workflows?pageSize=${limit}${pageToken ? `&nextPageToken=${encodeURIComponent(pageToken)}` : ''}`)
  } catch (e: any) {
    // Temporal answers 400 (InvalidArgument) to a token it cannot read.
    if (pageToken && e?.httpStatus === 400) throw new BadPageToken(e)
    throw e
  }
  const executions: WorkflowExecution[] = (data.executions || []).map((exec: any) => {
    const startTime = exec.startTime || ''
    const status = normalizeStatus(exec.status || 'Running')
    return {
      workflowId: exec.execution?.workflowId || '',
      runId: exec.execution?.runId || '',
      type: exec.type?.name || '',
      status,
      startTime,
      closeTime: exec.closeTime,
      taskQueueName: exec.taskQueue || config.temporalTaskQueue,
      stale: isWorkflowStale(status, startTime),
      startedAgo: formatStartedAgo(startTime)
    }
  })

  if (enrichFailed) {
    const enrichPromises = executions
      .filter(e => e.status === 'Failed' || e.status === 'Terminated')
      .map(async (e) => {
        try {
          const detail = await getWorkflow(e.workflowId, e.runId)
          if (detail?.failure) e.failure = detail.failure
        } catch { /* ignore enrichment failures */ }
      })
    await Promise.all(enrichPromises)
  }

  // Temporal sends the token for the next page while there may be more rows.
  const next = typeof data.nextPageToken === 'string' ? data.nextPageToken : ''
  return { executions, ...(next ? { nextPageToken: next } : {}) }
}

function extractFailureMessage(failure: any): { message: string; source?: string; stackTrace?: string; cause?: any } | undefined {
  if (!failure) return undefined

  let message = failure.message || 'Unknown error'
  let source = failure.source
  let stackTrace = failure.stackTrace
  const cause = failure.cause

  // Extract nested activity failure details
  if (failure.cause?.activityFailureInfo) {
    const activityInfo = failure.cause.activityFailureInfo
    source = `Activity: ${activityInfo.activityType?.name || 'unknown'}`

    // Drill down to the actual error message
    if (activityInfo.failure) {
      message = activityInfo.failure.message || message
      stackTrace = activityInfo.failure.stackTrace || stackTrace

      // Check for nested application failure with more specific details
      if (activityInfo.failure.cause?.applicationFailureInfo) {
        const appFailure = activityInfo.failure.cause.applicationFailureInfo
        const appMessage = appFailure.details?.message || appFailure.type
        if (appMessage) {
          message = appFailure.nonRetryable ? `[Non-retryable] ${appMessage}` : appMessage
        }
      }
    }
  }

  // Extract application failure info (top-level)
  if (failure.applicationFailureInfo && !failure.cause?.activityFailureInfo) {
    const appInfo = failure.applicationFailureInfo
    message = appInfo.details?.message || appInfo.type || message
    if (appInfo.nonRetryable) {
      message = `[Non-retryable] ${message}`
    }
  }

  return { message, source, stackTrace, cause }
}

/**
 * A failed activity or child run says only "Activity task failed"; the error below it says why.
 * Returns that error, and the name of the activity it came from.
 */
function belowSteps(error: any): { error: any; activity?: string } {
  let activity: string | undefined
  while (error?.name === 'ActivityFailure' || error?.name === 'ChildWorkflowFailure') {
    activity = error.activityType ?? activity
    if (!error.cause) break
    error = error.cause
  }
  return { error, activity }
}

/** What to show for the client's WorkflowFailedError: its own text says only "Workflow execution failed". */
function whyRunFailed(err: any): WorkflowExecution['failure'] {
  const { error, activity } = belowSteps(err.cause)
  const cause = belowSteps(error?.cause).error
  return {
    message: error?.message?.trim() || cause?.message?.trim() || err.message,
    source: activity && `Activity: ${activity}`,
    stackTrace: error?.failure?.stackTrace || undefined,
    cause: cause?.message ? { message: cause.message } : undefined,
  }
}

export async function getWorkflow(workflowId: string, runId?: string): Promise<WorkflowExecution | null> {
  try {
    const encodedId = encodeURIComponent(workflowId)
    const path = `/workflows/${encodedId}${runQuery(runId)}`
    const data = await temporalGet(path)
    const info = data.workflowExecutionInfo || data
    const startTime = info.startTime || ''
    const status = normalizeStatus(info.status || 'Running')

    const execution: WorkflowExecution = {
      workflowId: info.execution?.workflowId || workflowId,
      runId: info.execution?.runId || runId || '',
      type: info.type?.name || '',
      status,
      startTime,
      closeTime: info.closeTime,
      taskQueueName: info.taskQueue || config.temporalTaskQueue,
      input: data.input,
      result: data.result,
      memo: data.memo,
      stale: isWorkflowStale(status, startTime),
      startedAgo: formatStartedAgo(startTime)
    }

    // Extract failure information if workflow failed
    if (info.failure) {
      execution.failure = extractFailureMessage(info.failure)
    }

    // If failed but no failure info from HTTP API, use gRPC to get the failure
    if ((status === 'Failed' || status === 'Terminated') && !execution.failure) {
      try {
        const client = await getGrpcClient()
        // followRuns: false, or a run that was tried again gives the error of the next try.
        const handle = client.workflow.getHandle(workflowId, execution.runId || undefined, { followRuns: false })
        await handle.result()
      } catch (err: any) {
        // Any other error is about reaching Temporal, not about the run.
        if (err?.name === 'WorkflowFailedError') execution.failure = whyRunFailed(err)
        else logger.debug({ error: err?.cause?.message ?? err?.message }, 'Could not read from Temporal why a run failed')
      }
    }

    return execution
  } catch (e) {
    // Not found is null (the route answers 404); any other failure is a
    // server error, not a missing workflow.
    if (notFound(e)) return null
    throw e
  }
}

/** One event of Temporal's HTTP API, as our own answer shows it. */
function historyEvent(e: any): WorkflowEvent {
  // Temporal HTTP API returns attributes under type-specific keys like
  // workflowExecutionFailedEventAttributes, activityTaskFailedEventAttributes, etc.
  // Find the first key ending in "EventAttributes" as the details.
  let details = e.attributes || e.details
  if (!details || Object.keys(details).length === 0) {
    for (const key of Object.keys(e)) {
      if (key.endsWith('EventAttributes') || key.endsWith('eventAttributes')) {
        details = e[key]
        break
      }
    }
  }
  return {
    eventId: e.eventId || '',
    eventTime: e.eventTime || '',
    eventType: e.eventType || '',
    details: details || undefined
  }
}

/**
 * The events of a run, oldest first. Temporal sends them in pages of at most 256 writes,
 * which is about 25 repos of a daily run; the 20 pages read here hold about 550.
 *
 * `scrub` runs on each page as it comes, not on the whole history: a page can hold
 * megabytes of wiki text, and most of it is not kept. That also leaves time for
 * other requests in between.
 */
export async function getWorkflowHistory(workflowId: string, runId: string | undefined, scrub: (events: WorkflowEvent[]) => WorkflowEvent[]): Promise<WorkflowHistory> {
  const path = `/workflows/${encodeURIComponent(workflowId)}/history${runQuery(runId)}`
  const stopAt = performance.now() + HTTP_TIMEOUT_MS
  const events: WorkflowEvent[] = []
  let token = ''
  try {
    for (let page = 1; ; page++) {
      const data = await temporalGet(token ? `${path}${runId ? '&' : '?'}nextPageToken=${encodeURIComponent(token)}` : path)
      for (const event of scrub((data.history?.events || []).map(historyEvent))) events.push(event)
      token = data.nextPageToken || ''
      if (!token) return { events }
      if (page >= MAX_PAGES || performance.now() >= stopAt) return { events, truncated: true }
    }
  } catch (e) {
    if (notFound(e)) throw new WorkflowNotFound(e)
    throw e
  }
}

// === gRPC writes ===

/**
 * Start a workflow; returns its run id. While a workflow with this id runs,
 * Temporal refuses the start (WorkflowExecutionAlreadyStartedError); once it
 * has closed, in any state, the id may start again. These are Temporal's
 * defaults, set here so the one-run-per-id rule does not rest on them.
 */
export async function startWorkflow(workflowType: string, workflowId: string, args: any[]): Promise<string> {
  try {
    const client = await getGrpcClient()
    // The server gets a deadline too, so a start it has not taken in by
    // then fails there instead of landing later, after the next start looked.
    // Our own timer fires a little after it.
    const handle = await within(client.withDeadline(Date.now() + HTTP_TIMEOUT_MS, () => client.workflow.start(workflowType, {
      taskQueue: config.temporalTaskQueue,
      workflowId,
      args,
      workflowIdConflictPolicy: 'FAIL',
      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    })), HTTP_TIMEOUT_MS + START_MARGIN_MS, () => new TimedOut())
    return handle.firstExecutionRunId
  } catch (e) {
    // Sent but not answered, or the connection dropped: the start may still
    // have landed (UNAVAILABLE can come after the server created the run).
    if (grpcBusy(e)) throw new TemporalBusy(e)
    if (grpcUnavailable(e)) throw new StartUnknown(e, workflowId)
    throw e
  }
}

/** An open run as Temporal's visibility list shows it. */
export interface OpenRun { workflowId: string; runId: string; startTime: string }

/**
 * Every open run of one workflow type. The query uses only `=` and `AND` on
 * WorkflowType and ExecutionStatus, which SQL and Elasticsearch visibility
 * both take (Temporal 1.29, the version the deploy templates pin). The list
 * lags a start by the visibility delay (usually well under a second).
 */
// A server without workflow pause (Temporal 1.29.7 on AWS) answers 400 to
// ExecutionStatus='Paused'. After that, the paused list is skipped for this long.
const PAUSED_SKIP_MS = 10 * 60_000
let pausedRefusedAt = -Infinity
/** Tests only: forget a refused paused list. */
export function forgetPausedRefusal() { pausedRefusedAt = -Infinity }

/**
 * withPaused: false skips the paused list (the second look after a start: a
 * run cannot be paused before the first look and unseen there).
 */
export async function listOpenRuns(workflowType: string, withPaused = true): Promise<OpenRun[]> {
  const running = await listRuns(workflowType, 'Running')
  // A paused run is open too. Servers without workflow pause refuse the
  // value (400); then there are no paused runs to find. Any other failure
  // (429, 5xx, timeout) fails the look, as the running list does.
  if (!withPaused || performance.now() - pausedRefusedAt < PAUSED_SKIP_MS) return running
  let paused: OpenRun[]
  try {
    paused = await listRuns(workflowType, 'Paused')
  } catch (err: any) {
    if (err?.httpStatus !== 400) throw err
    pausedRefusedAt = performance.now()
    logger.info('Temporal refused the paused-run list (no workflow pause on this server); skipping it for 10 minutes')
    return running
  }
  return [...running, ...paused.filter(p => !running.some(r => r.runId === p.runId))]
}

const MAX_PAGES = 20

async function listRuns(workflowType: string, status: string): Promise<OpenRun[]> {
  const query = encodeURIComponent(`WorkflowType='${workflowType}' AND ExecutionStatus='${status}'`)
  const runs: OpenRun[] = []
  let token = ''
  for (let page = 0; ; page++) {
    // More open runs than we read means a run we did not see: fail the start, do not guess.
    if (page >= MAX_PAGES) throw new Error(`more than ${MAX_PAGES * 1000} ${status} ${workflowType} runs`)
    const data = await temporalGet(`/workflows?query=${query}&pageSize=1000${token ? `&nextPageToken=${encodeURIComponent(token)}` : ''}`)
    for (const e of data.executions || []) {
      // Check each row against the query: a server or proxy that ignored
      // `query` would list closed runs and other types too.
      if (e.status && normalizeStatus(String(e.status)) !== status) continue
      if (e.type?.name && e.type.name !== workflowType) continue
      if (e.execution?.workflowId && e.execution?.runId) {
        runs.push({ workflowId: e.execution.workflowId, runId: e.execution.runId, startTime: e.startTime || '' })
      }
    }
    token = data.nextPageToken || ''
    if (!token) break
  }
  return runs
}

// Temporal's HTTP API shows a payload either as the JSON value itself
// (payload shorthand) or as { metadata, data: base64 }.
function decodePayload(p: any): unknown {
  if (p && typeof p === 'object' && typeof p.data === 'string' && p.metadata) {
    try { return JSON.parse(Buffer.from(p.data, 'base64').toString('utf-8')) } catch { return undefined }
  }
  return p
}

/** The first argument a run was started with (from its first history event), or undefined. */
export async function startInput(workflowId: string, runId: string): Promise<any> {
  // The same request as GET /workflows/:id/history without runId (main's form,
  // proven on AWS run 3). An open run is the latest run of its id (Temporal
  // never has two open runs of one id), so runId is not sent.
  void runId
  let data: any
  try {
    data = await temporalGet(`/workflows/${encodeURIComponent(workflowId)}/history`)
  } catch (e) {
    if (notFound(e)) throw new WorkflowNotFound(e)
    throw e
  }
  const first = data.history?.events?.[0]
  const key = first && Object.keys(first).find(k => /eventattributes$/i.test(k))
  const attrs = (key && first[key]) || first?.attributes
  const payloads = attrs?.input?.payloads
  return Array.isArray(payloads) ? decodePayload(payloads[0]) : undefined
}

/** Status and start time of one run (gRPC describe). */
export async function describeRun(workflowId: string, runId?: string): Promise<{ status: string; startTime: string; runId: string }> {
  try {
    const client = await getGrpcClient()
    const info = await bounded(client.workflow.getHandle(workflowId, runId).describe())
    return { status: info.status?.name || 'UNKNOWN', startTime: new Date(info.startTime).toISOString(), runId: info.runId ?? runId ?? '' }
  } catch (e) {
    if (notFound(e)) throw new WorkflowNotFound(e)
    if (grpcBusy(e)) throw new TemporalBusy(e)
    if (grpcUnavailable(e)) throw new TemporalUnavailable(e)
    throw e
  }
}

/** A terminate of a run that is not open: 409, the caller named a closed run. */
export class RunClosed extends PublicError {
  status = 409
  constructor(status: string) { super(`Workflow run is not running (${status.toLowerCase()}); nothing to terminate`) }
}

/**
 * Terminate a workflow. With runId only that run, and only while it is open
 * (a closed run is refused with 409). Without runId, the open run of the id
 * (Temporal's own choice, as before).
 */
export async function terminateWorkflow(workflowId: string, reason?: string, runId?: string): Promise<void> {
  const client = await getGrpcClient()
  // With or without runId: a closed run is 409, an unknown one 404 (describe
  // without runId asks about the id's latest run, the one terminate would end).
  const { status } = await describeRun(workflowId, runId)
  if (status !== 'RUNNING' && status !== 'PAUSED') throw new RunClosed(status)
  const handle = client.workflow.getHandle(workflowId, runId)
  try {
    await bounded(handle.terminate(reason || 'Terminated via API'))
  } catch (e) {
    if (notFound(e)) throw new WorkflowNotFound(e)
    if (grpcBusy(e)) throw new TemporalBusy(e, 'The workflow service (Temporal) is busy (rate limit); the run was not ended. Try again in a few seconds.')
    if (grpcUnavailable(e)) throw new TemporalUnavailable(e, 'The workflow service (Temporal) did not answer; the run may not have ended. Try again.')
    throw e
  }
}

export async function healthCheck(): Promise<boolean> {
  try {
    await temporalGet('/workflows?pageSize=1')
    return true
  } catch (e) {
    // Busy or not answering is expected now and then: warn, no stack (R5-6).
    if (e instanceof TemporalUnavailable && expectedOutage(e.cause)) logger.warn({ error: e.message, detail: String((e.cause as any)?.message ?? '').slice(0, 300) }, 'Temporal health check failed')
    else logger.error({ err: e }, 'Temporal health check failed')
    return false
  }
}

export interface Poller { identity: string; lastAccessTime: string }

// taskQueueType as a number (1 workflow, 2 activity), as the Temporal UI sends
// it: Temporal's HTTP API takes an enum's number or its full name
// (TASK_QUEUE_TYPE_WORKFLOW), and refuses a short one such as WORKFLOW (R3-8).
const QUEUE_TYPE = { workflow: 1, activity: 2 } as const

/** The pollers Temporal lists on one task queue (it drops a poller about 5 minutes after its last poll). Throws if it cannot tell. */
export async function queuePollers(taskQueue: string, type: keyof typeof QUEUE_TYPE): Promise<Poller[]> {
  const data = await temporalGet(`/task-queues/${encodeURIComponent(taskQueue)}?taskQueueType=${QUEUE_TYPE[type]}`)
  // An answer of another shape is not "no pollers": it says nothing (unknown).
  // `{}` and `pollers: null` are Temporal's own empty answer (protojson leaves out an empty list).
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Temporal sent a task queue description of an unknown shape')
  if (data.pollers === undefined || data.pollers === null) return []
  if (!Array.isArray(data.pollers)) throw new Error('Temporal sent pollers that are not a list')
  return data.pollers.map((p: any) => {
    if (!p || typeof p.identity !== 'string' || !p.identity) throw new Error('Temporal sent a poller without an identity')
    return { identity: p.identity, lastAccessTime: typeof p.lastAccessTime === 'string' ? p.lastAccessTime : '' }
  })
}

export function resetClient() { grpcClient = null }
