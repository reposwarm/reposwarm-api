// AUD-API-32: a failed run was answered with "Workflow execution failed", the outer text of the
// Temporal client's error, and not with its reason. The real client reads a faked close event here.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { AUTH_TOKEN, mockFetch, connect, closeEvent } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api32-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'silent'
  return { AUTH_TOKEN: 'api32-test-bearer-0123456789', mockFetch: vi.fn(), connect: vi.fn(), closeEvent: vi.fn() }
})

vi.mock('@temporalio/client', async (original) => ({ ...await original<object>(), Connection: { connect } }))
vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))
vi.mock('@aws-sdk/lib-dynamodb', () => ({ DynamoDBDocumentClient: { from: () => ({ send: async () => ({}) }) } }))
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { resetClient } from '../../src/services/temporal.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }

// Failures as the worker's Python SDK writes them.
const TRACE = '  File "/app/src/workflows/investigate_single_repo_workflow.py", line 180, in run\n'
const app = (message: string, cause?: object) => ({ message, stackTrace: TRACE, applicationFailureInfo: { type: 'StepFailed' }, cause })
const activity = (name: string, cause?: object) => ({ message: 'Activity task failed', activityFailureInfo: { activityType: { name } }, cause })
const child = (cause?: object) => ({
  message: 'Child Workflow execution failed', cause,
  childWorkflowExecutionFailureInfo: { workflowType: { name: 'Child' }, workflowExecution: { workflowId: 'c', runId: 'c1' } },
})
const failedWith = (failure: object) => closeEvent.mockResolvedValue({ history: { events: [{ workflowExecutionFailedEventAttributes: { failure } }] } })

/** Temporal's HTTP API lists and describes one run with this status, and no failure. */
function aRun(status: string) {
  const run = { execution: { workflowId: 'w1', runId: 'r1' }, type: { name: 'T' }, status: `WORKFLOW_EXECUTION_STATUS_${status}`, startTime: '2026-12-25T10:00:00Z' }
  mockFetch.mockImplementation(async (url: string) => ({
    ok: true, status: 200, json: async () => String(url).includes('/workflows?') ? { executions: [run] } : { workflowExecutionInfo: run },
  }))
}

/** The failure the run page gets; the Errors page (the list) must get the same. */
async function shownFailure() {
  const page = await request.get('/v1/workflows/w1').set(AUTH)
  const list = await request.get('/v1/workflows?enrichFailed=true').set(AUTH)
  expect([page.status, list.status]).toEqual([200, 200])
  expect(list.body.data.executions[0].failure).toEqual(page.body.data.failure)
  return page.body.data.failure
}

describe('AUD-API-32: why a run failed', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetClient()
    connect.mockResolvedValue({ workflowService: { getWorkflowExecutionHistory: closeEvent } })
    aRun('FAILED')
  })

  it('a step that names its cause: its message, with the cause below it', async () => {
    failedWith(app('DynamoDB health check failed: Unable to locate credentials', activity('check_dynamodb_health', app('Unable to locate credentials'))))
    expect(await shownFailure()).toEqual({
      message: 'DynamoDB health check failed: Unable to locate credentials', stackTrace: TRACE, cause: { message: 'Unable to locate credentials' },
    })
  })

  it('a failed activity: the message of its error, and which activity it was', async () => {
    failedWith(activity('clone_repository_activity', app('Failed to clone repository: not found')))
    expect(await shownFailure()).toEqual({
      message: 'Failed to clone repository: not found', source: 'Activity: clone_repository_activity', stackTrace: TRACE,
    })
  })

  it('an activity that failed in a child run: the message of its error', async () => {
    failedWith(child(activity('clone_repository_activity', app('Failed to clone repository: not found'))))
    expect(await shownFailure()).toMatchObject({ message: 'Failed to clone repository: not found', source: 'Activity: clone_repository_activity' })
  })

  it('an activity with no error of its own: what Temporal says about it', async () => {
    failedWith(activity('clone_repository_activity'))
    expect(await shownFailure()).toEqual({ message: 'Activity task failed', source: 'Activity: clone_repository_activity' })
  })

  it('an error with no message, or no error at all: the text as before', async () => {
    failedWith(app(''))
    expect((await shownFailure()).message).toBe('Workflow execution failed')
    closeEvent.mockResolvedValue({ history: { events: [{ workflowExecutionFailedEventAttributes: {} }] } })
    expect(await shownFailure()).toEqual({ message: 'Workflow execution failed' })
  })

  it('an error with a blank message: the message of the error below it', async () => {
    failedWith(app(' \n', activity('clone_repository_activity', app('Failed to clone repository: not found'))))
    expect((await shownFailure()).message).toBe('Failed to clone repository: not found')
  })

  it('a run that was tried again: its own error, not that of the next try', async () => {
    const attempt = (message: string, newExecutionRunId = '') => ({ history: { events: [{ workflowExecutionFailedEventAttributes: { failure: app(message), newExecutionRunId } }] } })
    closeEvent.mockImplementation(async (asked) => asked.execution.runId === 'r1' ? attempt('first try', 'r2') : attempt('second try'))
    expect((await shownFailure()).message).toBe('first try')
  })

  it('secrets in the message, the cause and the stack trace are hidden', async () => {
    const secret = 'clone https://user:S3cretPw99@github.com/o/r failed, token=ghp_abcdefghijkl0123456789'
    const hidden = 'clone https://[redacted]@github.com/o/r failed, token=[redacted]'
    failedWith({ ...app(secret, app(secret)), stackTrace: secret })
    expect(await shownFailure()).toEqual({ message: hidden, stackTrace: hidden, cause: { message: hidden } })
  })

  it('a terminated run: the reason that was given', async () => {
    aRun('TERMINATED')
    closeEvent.mockResolvedValue({ history: { events: [{ workflowExecutionTerminatedEventAttributes: { reason: 'Terminated via UI' } }] } })
    expect(await shownFailure()).toEqual({ message: 'Terminated via UI' })
  })

  it.each(['CANCELED', 'TIMED_OUT'])('a %s run has no failure, as before', async (status) => {
    aRun(status)
    expect(await shownFailure()).toBeUndefined()
  })

  it('Temporal cannot be reached: that is not shown as the reason of the run', async () => {
    connect.mockRejectedValue(new Error('Failed to connect before the deadline'))
    expect(await shownFailure()).toBeUndefined()
  })

  it('Temporal stops answering: that is not shown as the reason of the run', async () => {
    closeEvent.mockRejectedValue(Object.assign(new Error('14 UNAVAILABLE: connection refused'), { code: 14, details: 'connection refused', metadata: {} }))
    expect(await shownFailure()).toBeUndefined()
  })
})
