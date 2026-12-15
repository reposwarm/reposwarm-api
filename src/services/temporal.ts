import { Connection, Client } from '@temporalio/client'
import { config } from '../config.js'
import { logger } from '../middleware/logger.js'
import { PublicError } from '../middleware/error-handler.js'
import { WorkflowExecution, WorkflowHistory } from '../types/index.js'
import { formatStartedAgo, isWorkflowStale } from '../utils/helpers.js'

let grpcClient: Client | null = null

async function getGrpcClient(): Promise<Client> {
  if (!grpcClient) {
    const connection = await Connection.connect({ address: config.temporalServerUrl })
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

async function temporalGet(path: string): Promise<any> {
  const url = `${config.temporalHttpUrl}/api/v1/namespaces/${config.temporalNamespace}${path}`
  const res = await fetch(url)
  if (!res.ok) {
    // httpStatus, not status: the error handler answers with `status`, and
    // only the workflow reads below turn Temporal's 404 into ours.
    throw Object.assign(new Error(`Temporal HTTP ${res.status}: ${await res.text()}`), { httpStatus: res.status })
  }
  return res.json()
}

/** Temporal has no workflow (or run) with this id: the route answers 404. */
export class WorkflowNotFound extends PublicError {
  status = 404
  constructor(cause?: unknown) { super('Workflow not found', { cause }) }
}

// Temporal's HTTP API answers 404 for an unknown workflow or run; the gRPC
// client throws WorkflowNotFoundError (gRPC NOT_FOUND), also for a terminate
// of a run that has already closed.
function notFound(err: any): boolean {
  return err?.httpStatus === 404 || err?.name === 'WorkflowNotFoundError'
}

function runQuery(runId?: string): string {
  return runId ? `?runId=${encodeURIComponent(runId)}` : ''
}

export async function listWorkflows(limit = 50, enrichFailed = false): Promise<{ executions: WorkflowExecution[] }> {
  const data = await temporalGet(`/workflows?maximumPageSize=${limit}`)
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

  return { executions }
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
        const handle = client.workflow.getHandle(workflowId, execution.runId || undefined)
        await handle.result()
      } catch (err: any) {
        // The error from result() contains the actual failure details
        if (err?.cause || err?.message) {
          const failure: any = {
            message: err.message || 'Unknown error',
            source: err.cause?.source,
            stackTrace: err.cause?.stackTrace,
          }
          if (err.cause?.cause) {
            failure.cause = {
              message: err.cause.cause.message,
              activityFailureInfo: err.cause.cause.activityFailureInfo,
              applicationFailureInfo: err.cause.cause.applicationFailureInfo,
            }
          }
          execution.failure = extractFailureMessage(failure) || {
            message: err.message || 'Unknown error',
          }
        }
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

export async function getWorkflowHistory(workflowId: string, runId?: string): Promise<WorkflowHistory> {
  const encodedId = encodeURIComponent(workflowId)
  let data: any
  try {
    data = await temporalGet(`/workflows/${encodedId}/history${runQuery(runId)}`)
  } catch (e) {
    if (notFound(e)) throw new WorkflowNotFound(e)
    throw e
  }
  return {
    events: (data.history?.events || []).map((e: any) => {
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
    })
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
  const client = await getGrpcClient()
  const handle = await client.workflow.start(workflowType, {
    taskQueue: config.temporalTaskQueue,
    workflowId,
    args,
    workflowIdConflictPolicy: 'FAIL',
    workflowIdReusePolicy: 'ALLOW_DUPLICATE',
  })
  return handle.firstExecutionRunId
}

/** Whether the latest run of this id is open (running or paused). Not found, or any error, is false: callers rely on startWorkflow's own refusal. */
export async function isWorkflowRunning(workflowId: string): Promise<boolean> {
  try {
    const client = await getGrpcClient()
    const info = await client.workflow.getHandle(workflowId).describe()
    return info.status?.name === 'RUNNING' || info.status?.name === 'PAUSED'
  } catch (e) {
    if (!notFound(e)) logger.warn({ err: e, workflowId }, 'Could not check whether the workflow is running')
    return false
  }
}

export async function terminateWorkflow(workflowId: string, reason?: string): Promise<void> {
  const client = await getGrpcClient()
  const handle = client.workflow.getHandle(workflowId)
  try {
    await handle.terminate(reason || 'Terminated via API')
  } catch (e) {
    if (notFound(e)) throw new WorkflowNotFound(e)
    throw e
  }
}

export async function healthCheck(): Promise<boolean> {
  try {
    await temporalGet('/workflows?maximumPageSize=1')
    return true
  } catch (e) {
    logger.error({ err: e }, 'Temporal health check failed')
    return false
  }
}

export async function getTaskQueuePollers(taskQueue: string): Promise<{ identity: string; lastAccessTime: string }[]> {
  try {
    const encoded = encodeURIComponent(taskQueue)
    const data = await temporalGet(`/task-queues/${encoded}?taskQueueType=WORKFLOW`)
    return data.pollers || []
  } catch (e) {
    logger.error({ err: e, taskQueue }, 'Failed to get task queue pollers')
    return []
  }
}

export function resetClient() { grpcClient = null }
