// One run per repository (e2e run 3, R3-1). Every run keeps its own workflow
// id (investigate-single-<name>-<unix seconds>, no '/'); the guard is at the
// start: an open run of the same repo (any name or spelling of its URL, the
// worker's own runs included) answers 409, and a start that raced past that
// look ends itself when an older open run of the repo shows up.
//
// The fake keeps Temporal's rules: never two open workflows with one id
// (WorkflowExecutionAlreadyStartedError, the real @temporalio/client class),
// a closed id may start again, a visibility list (HTTP) of open runs that can
// lag a start, and history whose first event holds the start input.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'fake-api-token-0123456789abcdef'
  process.env.LOG_LEVEL = 'silent'
  process.env.NODE_ENV = 'development'
  process.env.REPOSWARM_INSTALL_DIR = '/nonexistent/reposwarm-install-dir'
  process.env.TEMPORAL_TIMEOUT_MS = '300' // hang rows give up in 300 ms, not 10 s
  process.env.START_WAIT_MS = '500' // a start waits 500 ms for another, not 30 s
  return { AUTH_TOKEN: 'fake-api-token-0123456789abcdef' }
})

type Run = { id: string; runId: string; type: string; status: string; input: any; startTime: string; visible: boolean; visibleAt?: number; reason?: string }
const { mockSend, temporal } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  temporal: {
    runs: [] as Run[], starts: [] as any[], deadlines: [] as number[],
    // Visibility lag: while > 0, each list call answers as if nothing were open (and counts down).
    blindLists: 0,
    // Called inside every start, before it lands: lets a test move the clock between racers.
    onStart: undefined as undefined | (() => void),
    // The start lands in Temporal but its answer never comes back.
    startHang: false,
    // The start lands in Temporal, then the call throws this error.
    landThenFail: undefined as undefined | ((real: any) => Error),
    // Each describe fails this many times (Temporal gone mid-request).
    describeFailures: 0,
    // Payload form in history: shorthand JSON value, or { metadata, data: base64 }.
    base64Payloads: false,
    // A server without workflow pause refuses ExecutionStatus='Paused'.
    pausedListRefused: false,
    // Each terminate fails this many times before it works, with this kind of error.
    terminateFailures: 0,
    terminateError: 'service' as 'service' | 'unavailable' | 'busy' | 'deadline' | 'plain',
    // The start is refused before it lands with this error (e.g. gRPC 8, rate limit).
    startFault: undefined as undefined | ((real: any) => Error),
    // The gRPC code of a describe failure (describeFailures).
    describeCode: 14,
    // Runs whose history read answers 404.
    noHistory: new Set<string>(),
    // Per-run visibility lag (ms of real time) for runs this fake starts.
    lagMs: 0,
    // History reads in flight now, and the most at once.
    historyInFlight: 0, historyMaxInFlight: 0,
    // Run ids: one counter for every API copy a test builds.
    n: 0,
    // Closed runs the list still shows as open (close lag), by run id.
    staleClosed: new Set<string>(),
    // The start lease items of the DynamoDB table, by key; lease calls made.
    leases: new Map<string, Record<string, any>>(), leaseCalls: 0,
    // The next start waits on this before it lands (a start in flight a long time).
    startGate: undefined as undefined | Promise<void>,
    // Lease writes: 'hang' never answers.
    leaseFault: undefined as undefined | 'hang',
    // A fault on one lease step: 'hang', or a DynamoDB error kind (see tableError).
    leaseStepFaults: {} as Partial<Record<'take' | 'renew' | 'record' | 'end' | 'read', string>>,
  },
}))

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))
vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: vi.fn().mockReturnValue({ send: mockSend }) },
  ScanCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Scan', ...p } }),
  GetCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Get', ...p } }),
  PutCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Put', ...p } }),
  DeleteCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Delete', ...p } }),
  QueryCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Query', ...p } }),
  UpdateCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Update', ...p } })
}))
vi.mock('@temporalio/client', async (importOriginal) => {
  const real: any = await importOriginal()
  const isOpen = (r: Run) => r.status === 'RUNNING'
  const workflow = {
    async start(type: string, options: any) {
      await new Promise(r => setTimeout(r, 1)) // one server call: let other requests interleave
      temporal.onStart?.()
      if (temporal.startFault) { const e = temporal.startFault; temporal.startFault = undefined; throw e(real) }
      if (temporal.startGate) { const g = temporal.startGate; temporal.startGate = undefined; await g }
      temporal.starts.push({ type, options })
      const id = options.workflowId
      if (temporal.runs.some(r => r.id === id && isOpen(r))) throw new real.WorkflowExecutionAlreadyStartedError('Workflow execution already started', id, type)
      const run: Run = { id, runId: `run-${String(++temporal.n).padStart(6, '0')}`, type, status: 'RUNNING', input: options.args?.[0], startTime: new Date().toISOString(), visible: true, visibleAt: performance.now() + temporal.lagMs }
      temporal.runs.push(run)
      if (temporal.startHang) { temporal.startHang = false; return new Promise(() => {}) }
      if (temporal.landThenFail) { const e = temporal.landThenFail; temporal.landThenFail = undefined; throw e(real) }
      return { workflowId: id, firstExecutionRunId: run.runId }
    },
    getHandle(id: string, runId?: string) {
      const find = () => runId ? temporal.runs.find(r => r.id === id && r.runId === runId) : [...temporal.runs].reverse().find(r => r.id === id)
      return {
        async describe() {
          if (temporal.describeFailures > 0) { temporal.describeFailures--; throw new real.ServiceError('describe failed', { cause: Object.assign(new Error(`${temporal.describeCode} fake at /app/x.js:1`), { code: temporal.describeCode }) }) }
          const r = find()
          if (!r) throw new real.WorkflowNotFoundError('workflow not found', id, runId)
          return { workflowId: id, runId: r.runId, status: { name: r.status }, startTime: new Date(r.startTime) }
        },
        async terminate(reason: string) {
          const r = runId ? find() : temporal.runs.find(x => x.id === id && isOpen(x))
          if (!r || !(isOpen(r) || r.status === 'PAUSED')) throw new real.WorkflowNotFoundError('workflow execution already completed', id, runId)
          if (temporal.terminateFailures > 0) {
            temporal.terminateFailures--
            const grpc = (code: number) => new real.ServiceError('terminate failed', { cause: Object.assign(new Error(`${code} fake at /app/x.js:1`), { code }) })
            switch (temporal.terminateError) {
              case 'unavailable': throw grpc(14)
              case 'busy': throw grpc(8)
              case 'deadline': throw grpc(4)
              case 'plain': throw new Error('terminate failed: fake detail at /app/x.js:1')
              default: throw new real.ServiceError('terminate failed: fake detail at /app/x.js:1')
            }
          }
          r.status = 'TERMINATED'
          r.reason = reason
        },
      }
    },
  }
  return { ...real, Connection: { connect: vi.fn().mockResolvedValue({}) }, Client: vi.fn().mockImplementation(function () { return { workflow, withDeadline: (d: number, fn: () => unknown) => { temporal.deadlines.push(d); return fn() } } }) }
})
vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('execSync is stubbed in tests') }),
  execFileSync: vi.fn(() => { throw new Error('execFileSync is stubbed in tests') }),
  spawn: vi.fn(() => { throw new Error('spawn is stubbed in tests') }),
}))

// Temporal's HTTP API: the open-run list (visibility) and history.
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
const queries: string[] = []
async function fakeFetch(raw: string): Promise<any> {
  const url = new URL(raw)
  const path = decodeURIComponent(url.pathname)
  if (/\/workflows$/.test(path)) {
    const query = url.searchParams.get('query') || ''
    if (query) queries.push(query)
    const type = /WorkflowType='([^']+)'/.exec(query)?.[1]
    const status = /ExecutionStatus='(\w+)'/.exec(query)?.[1]?.toUpperCase()
    if (status === 'RUNNING' && temporal.blindLists > 0) { temporal.blindLists--; return json({ executions: [] }) }
    if (status === 'PAUSED' && temporal.blindLists > 0) return json({ executions: [] })
    if (status === 'PAUSED' && temporal.pausedListRefused) return { ok: false, status: 400, text: async () => 'invalid ExecutionStatus', json: async () => ({}) }
    // A closed run in staleClosed is still listed as running (close lag).
    const shownAs = (r: Run) => temporal.staleClosed.has(r.runId) ? 'RUNNING' : r.status
    const open = temporal.runs.filter(r => shownAs(r) === status && r.visible && (r.visibleAt ?? 0) <= performance.now() && r.type === type)
    // Real status strings, as Temporal's HTTP API sends them.
    return json({ executions: open.map(r => ({ execution: { workflowId: r.id, runId: r.runId }, type: { name: r.type }, status: `WORKFLOW_EXECUTION_STATUS_${shownAs(r)}`, startTime: r.startTime })) })
  }
  const hist = /\/workflows\/(.+)\/history$/.exec(path)
  if (hist) {
    temporal.historyInFlight++
    temporal.historyMaxInFlight = Math.max(temporal.historyMaxInFlight, temporal.historyInFlight)
    await new Promise(r => setTimeout(r, 1))
    temporal.historyInFlight--
    const runId = url.searchParams.get('execution.runId')
    const r = temporal.runs.find(x => x.id === hist[1] && (!runId || x.runId === runId))
    if (!r || temporal.noHistory.has(r.runId)) return { ok: false, status: 404, text: async () => '{"code":5,"message":"not found"}', json: async () => ({}) }
    const payload = temporal.base64Payloads
      ? { metadata: { encoding: Buffer.from('json/plain').toString('base64') }, data: Buffer.from(JSON.stringify(r.input)).toString('base64') }
      : r.input
    return json({ history: { events: [{ eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', workflowExecutionStartedEventAttributes: { input: { payloads: [payload] } } }] } })
  }
  return { ok: false, status: 404, text: async () => 'no route', json: async () => ({}) }
}
vi.stubGlobal('fetch', vi.fn(fakeFetch))

// The table's start leases, with DynamoDB's conditional-write rules for the
// three expressions the API sends.
// DynamoDB errors as the SDK throws them.
function tableError(kind: string): Error {
  const e = (name: string, http: number, more: object = {}) => Object.assign(new Error(`${name}: fake detail arn:aws:dynamodb:us-east-1:123456789012:table/x`), { name, $metadata: { httpStatusCode: http }, ...more })
  switch (kind) {
    case 'throttle': return e('ThrottlingException', 400, { $fault: 'client', $retryable: { throttling: true } })
    case 'throughput': return e('ProvisionedThroughputExceededException', 400, { $fault: 'client', $retryable: { throttling: true } })
    case '5xx': return e('InternalServerError', 500, { $fault: 'server' })
    case 'network': return Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:443'), { code: 'ECONNREFUSED' })
    // DynamoDB's own texts: only the key-schema ones mean the table cannot hold the lease.
    case 'schema': return Object.assign(e('ValidationException', 400, { $fault: 'client' }), { message: 'The provided key element does not match the schema' })
    case 'schema2': return Object.assign(e('ValidationException', 400, { $fault: 'client' }), { message: 'One of the required keys was not given a value' })
    case 'toolong': return Object.assign(e('ValidationException', 400, { $fault: 'client' }), { message: 'One or more parameter values were invalid: Size of hashkey has exceeded the maximum size limit of 2048 bytes' })
    case 'itemsize': return Object.assign(e('ValidationException', 400, { $fault: 'client' }), { message: 'Item size has exceeded the maximum allowed size' })
    case 'badvalue': return Object.assign(e('ValidationException', 400, { $fault: 'client' }), { message: 'One or more parameter values are not valid. The AttributeValue for a key attribute cannot contain an empty string value. Key: repository_name' })
    case 'creds': return Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError', tryNextLink: false })
    case 'denied': return e('AccessDeniedException', 400, { $fault: 'client' })
    case 'notable': return e('ResourceNotFoundException', 400, { $fault: 'client' })
    case 'expired': return e('ExpiredTokenException', 400, { $fault: 'client' })
    case 'reqtimeout': return e('RequestTimeoutException', 400, { $fault: 'client' })
    case 'svc503': return e('ServiceUnavailableException', 503, { $fault: 'server' })
    case 'badkeys': return e('UnrecognizedClientException', 400, { $fault: 'client' })
    default: throw new Error(`no such table error: ${kind}`)
  }
}
function leaseStep(cmd: any): 'take' | 'renew' | 'record' | 'end' {
  if (String(cmd.ConditionExpression).startsWith('attribute_not_exists')) return 'take'
  if (String(cmd.UpdateExpression).includes('run_workflow_id')) return 'record'
  if (String(cmd.UpdateExpression).includes(':zero')) return 'end'
  return 'renew'
}

async function leaseUpdate(cmd: any): Promise<any> {
  temporal.leaseCalls++
  if (temporal.leaseFault === 'hang') return new Promise(() => {})
  const fault = temporal.leaseStepFaults[leaseStep(cmd)]
  if (fault === 'hang') return new Promise(() => {})
  if (fault === 'slow') await new Promise(r => setTimeout(r, 400)) // past TEMPORAL_TIMEOUT_MS, then it lands
  else if (fault) throw tableError(fault)
  await new Promise(r => setTimeout(r, 1)) // one table call: let other requests interleave
  const id = cmd.Key.repository_name
  const cur = temporal.leases.get(id)
  const v = cmd.ExpressionAttributeValues
  const ok = cmd.ConditionExpression === 'attribute_not_exists(expires_at) OR expires_at < :now'
    ? !cur || cur.expires_at === undefined || cur.expires_at < v[':now']
    : cmd.ConditionExpression === 'holder = :h' ? !!cur && cur.holder === v[':h'] : false
  if (!ok) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' })
  const next = { ...cur, ...cmd.Key }
  for (const part of String(cmd.UpdateExpression).replace(/^SET /, '').split(',')) {
    const [k, val] = part.split('=').map(x => x.trim())
    next[k] = v[val]
  }
  temporal.leases.set(id, next)
  return cmd.ReturnValues === 'ALL_NEW' ? { Attributes: next } : {}
}

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { logger } from '../../src/middleware/logger.js'
import { withKeyLock, StartBusy, forgetLeaseRefusal } from '../../src/routes/investigate.js'
import { forgetPausedRefusal } from '../../src/services/temporal.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }

const single = (body: object) => request.post('/v1/investigate/single').set(AUTH).send(body)
const daily = (body: object = {}) => request.post('/v1/investigate/daily').set(AUTH).send(body)
const openRuns = (type = 'InvestigateSingleRepoWorkflow') => temporal.runs.filter(r => r.status === 'RUNNING' && r.type === type)
const close = (id: string, status: string) => { for (const r of temporal.runs) if (r.id === id && r.status === 'RUNNING') r.status = status }
const at = (iso: string) => vi.setSystemTime(new Date(iso))
/** A run some other client started (worker batch child, worker client, an old API). */
let ext = 0
function external(id: string, input: any, startTime = '2026-12-15T09:00:00Z') {
  temporal.runs.push({ id, runId: `ext-${++ext}`, type: 'InvestigateSingleRepoWorkflow', status: 'RUNNING', input, startTime, visible: true })
}

// The repo table: name -> url.
let registered: Record<string, string> = {}
function expectNoInternals(res: supertest.Response) {
  expect(res.text).not.toContain(AUTH_TOKEN)
  expect(res.text).not.toMatch(/\bat \S+ \(|\.js:\d+|\/app\/|node_modules|Workflow execution already started|WorkflowExecution/)
}

let logged: string[] = []
beforeEach(() => {
  temporal.runs.length = 0
  temporal.starts.length = 0
  temporal.deadlines.length = 0
  temporal.blindLists = 0
  temporal.onStart = undefined
  temporal.startHang = false
  temporal.landThenFail = undefined
  temporal.describeFailures = 0
  temporal.base64Payloads = false
  temporal.pausedListRefused = false
  temporal.terminateFailures = 0
  temporal.terminateError = 'service'
  temporal.startFault = undefined
  temporal.describeCode = 14
  temporal.noHistory.clear()
  temporal.lagMs = 0
  temporal.historyMaxInFlight = 0
  queries.length = 0
  registered = Object.fromEntries(['is-odd', 'is-even', 'a', 'b', 'c', 'a/b c', 'ünï-cødé', 'repo-is-odd', 'x-1772959352'].map(n => [n, `https://github.com/o/${n}`]))
  logged = []
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T10:00:00Z') })
  forgetPausedRefusal()
  forgetLeaseRefusal()
  temporal.staleClosed.clear()
  temporal.leases.clear()
  temporal.leaseCalls = 0
  temporal.leaseFault = undefined
  temporal.leaseStepFaults = {}
  temporal.startGate = undefined
  mockSend.mockImplementation(async (cmd: any) => {
    // DynamoDB's key size limit.
    if (Buffer.byteLength(String(cmd.Key?.repository_name ?? '')) > 2048) throw tableError('toolong')
    if (cmd._type === 'Update' && String(cmd.Key?.repository_name).startsWith('_lease_')) return leaseUpdate(cmd)
    if (cmd._type === 'Get' && String(cmd.Key?.repository_name).startsWith('_lease_')) {
      const f = temporal.leaseStepFaults.read
      if (f === 'hang') return new Promise(() => {})
      if (f) throw tableError(f)
      return { Item: temporal.leases.get(cmd.Key.repository_name) }
    }
    if (cmd._type === 'Get') { const n = cmd.Key.repository_name; return registered[n] ? { Item: { repository_name: n, analysis_timestamp: 0, url: registered[n] } } : {} }
    if (cmd._type === 'Scan') return { Items: Object.entries(registered).map(([n, url]) => ({ repository_name: n, analysis_timestamp: 0, url })) }
    return {}
  })
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('process.kill is stubbed in tests') })
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    // The request logger is a child of this one and inherits the spy (pino 10): keep only this logger's own calls.
    vi.spyOn(logger, level).mockImplementation(function (this: unknown, ...args: unknown[]) { if (this === logger) logged.push(JSON.stringify(args)) } as any)
  }
})
afterEach(() => {
  expect(logged.join('\n')).not.toContain(AUTH_TOKEN)
  // Only = and AND on WorkflowType / ExecutionStatus (works on SQL and ES visibility).
  for (const q of queries) expect(q).toMatch(/^WorkflowType='\w+' AND ExecutionStatus='(Running|Paused)'$/)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// AUD-API-25: rows stored with a pasted blank before /repos cut it, and a pasted repo_url.
describe('blanks around the URL of a start are dropped (AUD-API-25)', () => {
  it.each([' https://github.com/o/r', 'https://github.com/o/r ', '\thttps://github.com/o/r\n'])('%j, registered or sent as repo_url: started with the clean URL, one run', async (url) => {
    registered.pasted = url
    expect((await single({ repo_name: 'pasted' })).status).toBe(202)
    expect((await single({ repo_name: 'sent', repo_url: url })).status).toBe(409)
    expect(temporal.starts).toHaveLength(1)
    expect(temporal.starts[0].options.args[0]).toMatchObject({ repo_name: 'pasted', repo_url: 'https://github.com/o/r' })
  })

  it('sent as repo_url, with nothing registered: started with the clean URL', async () => {
    expect((await single({ repo_name: 'sent', repo_url: ' https://github.com/o/r ' })).status).toBe(202)
    expect(temporal.starts[0].options.args[0]).toMatchObject({ repo_url: 'https://github.com/o/r' })
  })

  it.each([
    'https://github.com/o/r\u00a0',
    'https://github.com:99999/o/r ', // does not parse: keyed as text
  ])('a run started with %j, open since before this API: 409, no second run', async (url) => {
    registered.pasted = url
    external('investigate-single-pasted-1797328000', { repo_name: 'pasted', repo_url: url })
    expect((await single({ repo_name: 'pasted' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('another kind of blank stays: a run of a repo that ends in one still stops a second, however it is written', async () => {
    external('investigate-single-odd-1797328000', { repo_name: 'odd', repo_url: 'https://github.com/o/r\ufeff' })
    expect((await single({ repo_name: 'sent', repo_url: 'https://github.com/o/r%EF%BB%BF' })).status).toBe(409)
    expect((await single({ repo_name: 'sent', repo_url: '\u00a0https://github.com/o/r' })).status).toBe(400)
  })

  it('a row with a key-shaped name and a blank before its URL starts', async () => {
    registered['github.com~o~r'] = ' https://github.com/o/r'
    expect((await single({ repo_name: 'github.com~o~r' })).status).toBe(202)
  })

  it('a URL of another kind with a blank before it: still 400', async () => {
    expect((await single({ repo_name: 'sent', repo_url: ' git@github.com:o/r' })).status).toBe(400)
  })
})

describe('R3-1: one run per repo on /investigate/single', () => {
  it('a second start 29 s later answers 409 naming the running workflow and run', async () => {
    const first = await single({ repo_name: 'is-odd' })
    expect(first.status).toBe(202)
    expect(first.body.data.workflowId).toBe('investigate-single-is-odd-1797328800')
    at('2026-12-15T10:00:29Z')
    const second = await single({ repo_name: 'is-odd' })
    expect(second.status).toBe(409)
    expect(second.body).toEqual({
      error: "an investigation of 'is-odd' is already running (investigate-single-is-odd-1797328800)",
      workflowId: 'investigate-single-is-odd-1797328800',
      runId: first.body.data.runId,
      requestId: expect.any(String),
    })
    expectNoInternals(second)
    expect(openRuns()).toHaveLength(1)
    expect(temporal.starts).toHaveLength(1)
  })

  it('hours later, and with force: still 409; force reaches the one run as force=true', async () => {
    expect((await single({ repo_name: 'is-odd', force: true })).status).toBe(202)
    at('2026-12-15T15:00:00Z')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
    expect((await single({ repo_name: 'is-odd', force: true })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
    expect(openRuns()[0].input.force).toBe(true)
  })

  it('same-second double start: the id collides, 409', async () => {
    temporal.blindLists = 4 // neither start sees the other in either look
    const [a, b] = await Promise.all([single({ repo_name: 'is-odd' }), single({ repo_name: 'is-odd' })])
    expect([a.status, b.status].sort()).toEqual([202, 409])
    expect(openRuns()).toHaveLength(1)
  })

  it('ten starts at once: one 202, nine 409, one run', async () => {
    const answers = await Promise.all(Array.from({ length: 10 }, () => single({ repo_name: 'is-odd' })))
    expect(answers.map(a => a.status).sort()).toEqual([202, ...Array(9).fill(409)])
    expect(openRuns()).toHaveLength(1)
  })

  it('race in different seconds inside this process, lists blind: the lock and the remembered run give one run', async () => {
    temporal.blindLists = 100 // no look ever sees a run
    let second = 0
    temporal.onStart = () => at(`2026-12-15T10:00:0${++second}Z`)
    const answers = await Promise.all([single({ repo_name: 'is-odd' }), single({ repo_name: 'https://github.com/o/is-odd.git' })])
    expect(answers.map(a => a.status).sort()).toEqual([202, 409])
    expect(temporal.starts).toHaveLength(1)
    expect(openRuns()).toHaveLength(1)
  })

  it('a run another API copy started that our first look missed: the second look ends ours, 409 naming theirs', async () => {
    temporal.blindLists = 1 // our first look misses it
    temporal.onStart = () => { // theirs lands just before ours
      external('investigate-single-is-odd-1797328799', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' }, '2026-12-15T09:59:59Z')
      temporal.onStart = undefined
    }
    const res = await single({ repo_name: 'https://github.com/o/is-odd.git' })
    expect(res.status).toBe(409)
    expect(res.body.workflowId).toBe('investigate-single-is-odd-1797328799')
    const ours = temporal.runs.find(r => r.id.startsWith('investigate-single-github.com'))!
    expect(ours.status).toBe('TERMINATED')
    expect(ours.reason).toBe(`Duplicate start: investigate-single-is-odd-1797328799 (run ${res.body.runId}) of the same repository is already running`)
    expect(openRuns()).toHaveLength(1)
  })

  it('residual: a run another client (not this API: the worker, an old API) starts unseen by both looks gives two runs', async () => {
    temporal.onStart = () => {
      temporal.runs.push({ id: 'investigate-single-is-odd-1797328799', runId: 'other-copy', type: 'InvestigateSingleRepoWorkflow', status: 'RUNNING', input: { repo_url: 'https://github.com/o/is-odd' }, startTime: '2026-12-15T09:59:59Z', visible: false })
      temporal.onStart = undefined
    }
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(openRuns()).toHaveLength(2)
  })

  // Re-test M1: list lag inside one process.
  it.each([2, 10, 40, 1000])('20 starts at once over 5 spellings with list lag %i ms: exactly one open run', async (lag) => {
    temporal.lagMs = lag
    const spellings = ['is-odd', 'https://github.com/o/is-odd', 'https://github.com/o/is-odd.git', 'https://www.github.com/o//is-odd/', 'http://GITHUB.com/O/IS-ODD']
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => single({ repo_name: spellings[i % 5] })))
    expect(answers.filter(a => a.status === 202)).toHaveLength(1)
    expect(answers.filter(a => a.status === 409)).toHaveLength(19)
    expect(openRuns()).toHaveLength(1)
  })

  it.each([50, 1000])('A, then B after A\'s 202, list lag %i ms: B gets 409', async (lag) => {
    temporal.lagMs = lag
    const a = await single({ repo_name: 'is-odd' })
    expect(a.status).toBe(202)
    at('2026-12-15T10:00:01Z')
    const b = await single({ repo_name: 'https://github.com/o/is-odd' })
    expect(b.status).toBe(409)
    expect(b.body).toMatchObject({ workflowId: a.body.data.workflowId, runId: a.body.data.runId })
    expect(openRuns()).toHaveLength(1)
  })

  it('close, then start again inside the minute (list still lagging): 202', async () => {
    temporal.lagMs = 60_000
    const a = await single({ repo_name: 'is-odd' })
    close(a.body.data.workflowId, 'COMPLETED')
    at('2026-12-15T10:00:20Z')
    const b = await single({ repo_name: 'https://github.com/o/is-odd' })
    expect(b.status).toBe(202)
    expect(openRuns()).toHaveLength(1)
  })

  it('a start that failed is not remembered: the next start goes ahead', async () => {
    temporal.lagMs = 60_000
    temporal.onStart = () => { temporal.onStart = undefined; throw new Error('start failed at /app/x.js:1') }
    expect((await single({ repo_name: 'is-odd' })).status).toBe(500)
    at('2026-12-15T10:00:02Z')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it('the first look reads at most 20 histories at once', async () => {
    for (let i = 0; i < 120; i++) external(`investigate-single-other${i}-1`, { repo_name: `other${i}`, repo_url: `https://github.com/o/other${i}` })
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(temporal.historyMaxInFlight).toBeGreaterThan(1)
    expect(temporal.historyMaxInFlight).toBeLessThanOrEqual(20)
  })

  it.each(['COMPLETED', 'FAILED', 'TERMINATED', 'TIMED_OUT', 'CANCELED'])('after the run closed as %s the next start answers 202 with a new id', async (status) => {
    const first = await single({ repo_name: 'is-odd' })
    close(first.body.data.workflowId, status)
    at('2026-12-15T10:00:05Z')
    const again = await single({ repo_name: 'is-odd' })
    expect(again.status).toBe(202)
    expect(again.body.data.workflowId).toBe('investigate-single-is-odd-1797328805')
    expect(openRuns()).toHaveLength(1)
  })

  it('a start in the same second after the run closed reuses that id: 202', async () => {
    const first = await single({ repo_name: 'is-odd' })
    close(first.body.data.workflowId, 'FAILED')
    const again = await single({ repo_name: 'is-odd' })
    expect(again.status).toBe(202)
    expect(again.body.data.workflowId).toBe(first.body.data.workflowId)
    expect(again.body.data.runId).not.toBe(first.body.data.runId)
  })

  it('terminate by id and runId, then start (the CLI --replace order): 202', async () => {
    const first = await single({ repo_name: 'is-odd' })
    const term = await request.post(`/v1/workflows/${first.body.data.workflowId}/terminate`).set(AUTH).send({ runId: first.body.data.runId })
    expect(term.status).toBe(200)
    at('2026-12-15T10:00:03Z')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(openRuns()).toHaveLength(1)
  })

  it('two different repos run side by side', async () => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect((await single({ repo_name: 'is-even' })).status).toBe(202)
    expect(openRuns()).toHaveLength(2)
  })

  // Other names and spellings of one repo (blind pass 1 and tester rows 6-9).
  it.each([
    ['its URL', { repo_name: 'https://github.com/o/is-odd' }],
    ['its URL with a trailing /', { repo_name: 'https://github.com/o/is-odd/' }],
    ['its URL with .git', { repo_name: 'https://github.com/o/is-odd.git' }],
    ['http, upper case host and path', { repo_name: 'http://GITHUB.COM/O/Is-Odd' }],
    ['www. on the host (row 7)', { repo_name: 'https://www.github.com/o/is-odd' }],
    ['a doubled slash (row 7)', { repo_name: 'https://github.com/o//is-odd' }],
    ['a port and a user:token', { repo_name: 'https://x:ghp_tok0123456789@github.com:443/o/is-odd' }],
    ['%2F and .GIT/', { repo_name: 'https://github.com/o%2Fis-odd.GIT/' }],
    ['another name with its repo_url', { repo_name: 'is-odd​', repo_url: 'https://github.com/o/is-odd' }],
    ['another name with its repoUrl', { repoName: 'my-copy', repoUrl: 'https://github.com/o/is-odd.git/' }],
  ])('is-odd running, then %s: 409, one run', async (_label, body) => {
    const first = await single({ repo_name: 'is-odd' })
    at('2026-12-15T10:00:07Z')
    const res = await single(body)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ workflowId: first.body.data.workflowId, runId: first.body.data.runId })
    expectNoInternals(res)
    expect(res.text).not.toContain('ghp_tok0123456789')
    expect(openRuns()).toHaveLength(1)
  })

  it('row 8: a second name for the same URL registered while a run is open: still 409', async () => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    registered['aaa-copy'] = 'https://github.com/o/is-odd'
    at('2026-12-15T10:01:00Z')
    expect((await single({ repo_name: 'aaa-copy' })).status).toBe(409)
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('row 9: an unregistered URL started, then registered under a name: 409 for the name', async () => {
    expect((await single({ repo_name: 'https://github.com/x/new-repo' })).status).toBe(202)
    registered['new-repo'] = 'https://github.com/x/new-repo.git'
    at('2026-12-15T10:01:00Z')
    expect((await single({ repo_name: 'new-repo' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('a URL start gets an id with no "/" (the UI proxy and CLI use it as one path segment)', async () => {
    const res = await single({ repo_name: 'https://github.com/x/new-repo.git' })
    expect(res.body.data.workflowId).toBe('investigate-single-github.com_x_new-repo-1797328800')
    const named = await single({ repo_name: 'a/b c' })
    expect(named.body.data.workflowId).toBe('investigate-single-a_b c-1797328800')
    for (const r of temporal.starts) expect(r.options.workflowId).not.toMatch(/[/\\%]/)
    // the worker still gets the name and URL as given
    expect(temporal.starts[1].options.args[0]).toMatchObject({ repo_name: 'a/b c', repo_url: 'https://github.com/o/a/b c' })
  })

  it('ids keep the format the UI and CLI parse the repo from', async () => {
    const id = (await single({ repo_name: 'is-odd' })).body.data.workflowId
    expect(id.match(/^investigate-single-(.+)-\d+$/)?.[1]).toBe('is-odd') // ui workflows/page.tsx
    expect(id.replace('investigate-single-', '').replace(/-\d{9,}$/, '')).toBe('is-odd') // ui [id] + errors, cli repoName
    expect(temporal.starts[0].options).toMatchObject({ workflowIdConflictPolicy: 'FAIL', workflowIdReusePolicy: 'ALLOW_DUPLICATE' })
  })

  it.each(['a/b c', 'ünï-cødé', 'repo-is-odd', 'x-1772959352'])('odd name %j: one run, second start 409', async (name) => {
    expect((await single({ repo_name: name })).status).toBe(202)
    at('2026-12-15T10:00:09Z')
    expect((await single({ repo_name: name })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('an unregistered repo by two Unicode spellings of one URL: one run', async () => {
    const url = 'https://github.com/x/café'
    expect((await single({ repo_name: 'café', repo_url: url })).status).toBe(202)
    at('2026-12-15T10:00:09Z')
    expect((await single({ repo_name: 'café', repoUrl: url.normalize('NFD') + '.git' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('the worker daily child of the repo is open, then a single: 409 naming the child', async () => {
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd', force: false })
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ workflowId: 'investigate-single-repo-is-odd', runId: temporal.runs[0].runId })
    expect(temporal.starts).toHaveLength(0)
  })

  it('history payloads in base64 form are read too', async () => {
    temporal.base64Payloads = true
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
  })

  it.each([
    ['old API id', 'investigate-single-is-odd-1765792800'],
    ['old API id by URL', 'investigate-single-https://github.com/o/is-odd-1765792800'],
    ['worker client id', 'investigate-single-repo-is-odd-1a2b3c4d'],
  ])('an open run under an %s (input without repo_url) still blocks', async (_label, id) => {
    external(id, {})
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
  })

  it('a closed worker child does not block', async () => {
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    close('investigate-single-repo-is-odd', 'COMPLETED')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it('the daily batch loop running (no child of this repo yet) does not block a single run', async () => {
    expect((await daily()).status).toBe(202)
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  // Blind pass 2.
  it('a paused run of the repo blocks a start (paused runs are open)', async () => {
    const first = await single({ repo_name: 'is-odd' })
    close(first.body.data.workflowId, 'PAUSED')
    at('2026-12-15T10:01:00Z')
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(409)
    expect(res.body.runId).toBe(first.body.data.runId)
  })

  it('a server that refuses the Paused query still guards running runs', async () => {
    temporal.pausedListRefused = true
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    at('2026-12-15T10:01:00Z')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
  })

  it('losing the race with a terminate that fails twice: retried, the newer run ends, 409', async () => {
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.blindLists = 1 // the first look misses the older run
    temporal.terminateFailures = 2
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(409)
    expect(res.body.workflowId).toBe('investigate-single-repo-is-odd')
    expect(openRuns()).toHaveLength(1)
  })

  it('losing the race with a terminate that keeps failing: 500 naming both runs, and the log names both runs', async () => {
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.blindLists = 1
    temporal.terminateFailures = 3
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(500)
    const mine = temporal.runs.find(r => r.id.startsWith('investigate-single-is-odd-'))!
    expect(res.body).toEqual({ error: `This start made a run that may be a duplicate, and it could not be stopped: a duplicate run may be open (workflowId ${mine.id}, runId ${mine.runId}), next to investigate-single-repo-is-odd (run ext-${ext}). Terminate one of them.`, requestId: expect.any(String) })
    expectNoInternals(res)
    expect(logged.join('\n')).toContain('two runs of one repository are open')
  })

  it('a run whose history is gone (404) is no repo\'s open run; other starts go on', async () => {
    external('investigate-single-repo-ghost', { repo_name: 'ghost', repo_url: 'https://github.com/o/ghost' })
    temporal.noHistory.add(temporal.runs[0].runId)
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it('Azure DevOps: <org>.visualstudio.com and dev.azure.com/<org> are one repo', async () => {
    expect((await single({ repo_name: 'https://dev.azure.com/org/proj/_git/r' })).status).toBe(202)
    at('2026-12-15T10:00:09Z')
    expect((await single({ repo_name: 'https://org.visualstudio.com/proj/_git/r' })).status).toBe(409)
  })

  it('Azure DevOps: the old .../DefaultCollection/... form is the same repo', async () => {
    expect((await single({ repo_name: 'https://dev.azure.com/org/proj/_git/r' })).status).toBe(202)
    at('2026-12-15T10:00:09Z')
    expect((await single({ repo_name: 'https://org.visualstudio.com/DefaultCollection/proj/_git/r' })).status).toBe(409)
  })

  it('"?" and "#" in a name: refused before any start (API-12 round 2; they used to be cut from the id)', async () => {
    registered['a?b#c'] = 'https://github.com/o/abc'
    const res = await single({ repo_name: 'a?b#c' })
    expect(res.status).toBe(400)
    expect(temporal.starts).toHaveLength(0)
  })

  it('more open runs than the list reads: the start fails (500) rather than guessing', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockImplementationOnce(async () => json({ executions: [], nextPageToken: 'more' }) as any)
    for (let i = 0; i < 19; i++) fetchMock.mockImplementationOnce(async () => json({ executions: [], nextPageToken: 'more' }) as any)
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(500)
    expect(temporal.starts).toHaveLength(0)
  })

  // reposwarm-cli v1.3.191 investigate --wait (internal/commands/investigate_wait.go
  // alreadyRunning): on 409 it follows the run named by top-level `workflowId`,
  // else `data.workflowId`. Every single-start 409 path must fill top-level `workflowId`.
  it('every 409 path names the running run in top-level `workflowId` (the field the CLI reads)', async () => {
    const cliReads = (body: any) => (typeof body.workflowId === 'string' && body.workflowId) || body.data?.workflowId || ''
    const first = await single({ repo_name: 'is-odd' })
    // 1. the look before the start
    at('2026-12-15T10:00:30Z')
    const looked = await single({ repo_name: 'https://github.com/o/is-odd' })
    expect(looked.status).toBe(409)
    expect(looked.body.workflowId).toBe(first.body.data.workflowId)
    expect(cliReads(looked.body)).toBe(first.body.data.workflowId)
    // 2. same-second id clash (both looks blind)
    temporal.blindLists = 4
    const [x, y] = await Promise.all([single({ repo_name: 'is-even' }), single({ repo_name: 'is-even' })])
    const clash = [x, y].find(r => r.status === 409)!
    const won = [x, y].find(r => r.status === 202)!
    expect(clash.body.workflowId).toBe(won.body.data.workflowId)
    // 3. the look after the start (the newer run ended itself)
    external('investigate-single-repo-c', { repo_name: 'c', repo_url: 'https://github.com/o/c' })
    temporal.blindLists = 1
    const after = await single({ repo_name: 'c' })
    expect(after.status).toBe(409)
    expect(after.body.workflowId).toBe('investigate-single-repo-c')
    expect(cliReads(after.body)).toBe('investigate-single-repo-c')
  })

  it('a token in the repo text is not echoed in a 409', async () => {
    await single({ repo_name: 'https://github.com/x/tok-repo' })
    at('2026-12-15T10:00:09Z')
    const res = await single({ repo_name: 'https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/x/tok-repo' })
    expect(res.status).toBe(409)
    expect(res.text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
  })
})

describe('slow, hung or down Temporal: 503, nothing started, no hang', () => {
  const fetchMock = () => vi.mocked(fetch)
  afterEach(() => { fetchMock().mockImplementation(fakeFetch as any) })
  it.each([
    ['refused', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', address: '/app/x' } }))],
    ['timed out (what AbortSignal.timeout throws)', () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))],
    ['answers 502', async () => ({ ok: false, status: 502, text: async () => 'bad gateway at /temporal/x.go:1', json: async () => ({}) })],
  ])('the visibility list %s: 503 with a plain message', async (_label, impl) => {
    fetchMock().mockImplementation(impl as any)
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'The workflow service (Temporal) did not answer; nothing was started. Try again.', requestId: expect.any(String) })
    expectNoInternals(res)
    expect(res.text).not.toMatch(/ECONNREFUSED|\/temporal\/|bad gateway/)
    expect(temporal.starts).toHaveLength(0)
  })

  it('a Temporal HTTP call that never settles (and ignores its signal) answers 503 in bounded time, and frees the repo', async () => {
    fetchMock().mockImplementation((() => new Promise(() => {})) as any)
    const t0 = performance.now()
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(503)
    expect(res.body.error).toBe('The workflow service (Temporal) did not answer; nothing was started. Try again.')
    expect(performance.now() - t0).toBeLessThan(3000)
    expect(temporal.starts).toHaveLength(0)
    // the lock of the repo is free again: the next start does not wait
    fetchMock().mockImplementation(fakeFetch as any)
    const t1 = performance.now()
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(performance.now() - t1).toBeLessThan(3000)
  })

  it('a start Temporal takes in but never answers: 503 that says it may have started; the next start sees it (409)', async () => {
    temporal.lagMs = 60_000 // the list never shows it in this test
    temporal.startHang = true
    const a = await single({ repo_name: 'is-odd' })
    expect(a.status).toBe(503)
    expect(a.body.error).toBe('The workflow service (Temporal) did not answer in time; the run may have started. Check the workflow list before you try again.')
    expectNoInternals(a)
    at('2026-12-15T10:00:05Z')
    const b = await single({ repo_name: 'x', repo_url: 'https://github.com/o/is-odd' })
    expect(b.status).toBe(409)
    expect(b.body.workflowId).toBe(temporal.runs[0].id)
    expect(openRuns()).toHaveLength(1)
  })

  it('Temporal gone after our start (describe fails): 202 naming the run that did start, and the next start sees it (409)', async () => {
    temporal.lagMs = 60_000
    temporal.describeFailures = 1
    const a = await single({ repo_name: 'p', repo_url: 'https://github.com/o/describe-gone' }) // a repo no earlier row remembers
    expect(a.status).toBe(202)
    expect(a.body.data.workflowId).toBe(temporal.runs[0].id)
    expect(temporal.starts).toHaveLength(1)
    expectNoInternals(a)
    at('2026-12-15T10:00:05Z')
    const b = await single({ repo_name: 'https://github.com/o/describe-gone' })
    expect(b.status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('the second look (after our start) fails: 202 naming our run, nothing ended, and it is remembered', async () => {
    temporal.lagMs = 60_000
    let lists = 0
    fetchMock().mockImplementation((async (raw: string) => {
      if (/\/workflows\?/.test(raw) && ++lists > 2) throw new TypeError('fetch failed') // Running + Paused of the first look work
      return fakeFetch(raw)
    }) as any)
    const a = await single({ repo_name: 'p', repo_url: 'https://github.com/o/second-look-gone' })
    expect(a.status).toBe(202)
    expect(openRuns()).toHaveLength(1)
    fetchMock().mockImplementation(fakeFetch as any)
    at('2026-12-15T10:00:05Z')
    expect((await single({ repo_name: 'https://github.com/o/second-look-gone' })).status).toBe(409)
  })

  it('a list that ignores `query` (closed runs and other types come back): closed runs do not block a start', async () => {
    external('investigate-single-is-odd-1700000000', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.runs[0].status = 'COMPLETED'
    temporal.runs.push({ ...temporal.runs[0], id: 'investigate-daily-1', runId: 'ext-daily', type: 'InvestigateReposWorkflow', status: 'RUNNING' })
    fetchMock().mockImplementation((async (raw: string) => {
      if (!/\/workflows\?/.test(raw)) return fakeFetch(raw)
      const st = (r: Run) => `WORKFLOW_EXECUTION_STATUS_${r.status}`
      return { ok: true, status: 200, json: async () => ({ executions: temporal.runs.map(r => ({ execution: { workflowId: r.id, runId: r.runId }, type: { name: r.type }, status: st(r), startTime: r.startTime })) }) }
    }) as any)
    const res = await single({ repo_name: 'p', repo_url: 'https://github.com/o/ignored-query' })
    expect(res.status).toBe(202)
    const again = await single({ repo_name: 'is-odd' })
    expect(again.status).toBe(202) // its only run is closed
  })

  it.each([
    ['UNAVAILABLE (14)', 14, 503],
    ['INTERNAL (13)', 13, 202], // Temporal is asked: the run is there, so the answer is started
  ])('a start that lands but answers %s: no "nothing was started" claim, and the retry gets 409', async (label, code, status) => {
    temporal.lagMs = 60_000
    const repo_url = `https://github.com/o/land-then-${code}`
    temporal.landThenFail = (real) => new real.ServiceError('start failed', { cause: Object.assign(new Error(`${code} ${label}: reset at /app/x.js:1`), { code }) })
    const a = await single({ repo_name: 'p', repo_url })
    expect(a.status).toBe(status)
    expect(a.body.error ?? '').not.toMatch(/nothing was started/)
    expectNoInternals(a)
    at('2026-12-15T10:00:02Z')
    const b = await single({ repo_name: 'q', repo_url })
    expect(b.status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('a start whose Temporal call fails before anything lands is forgotten: the retry starts (202)', async () => {
    temporal.onStart = () => { temporal.onStart = undefined; throw Object.assign(new Error('14 UNAVAILABLE'), { code: 14 }) }
    const repo_url = 'https://github.com/o/never-landed'
    expect((await single({ repo_name: 'p', repo_url })).status).toBe(503)
    at('2026-12-15T10:00:02Z')
    expect((await single({ repo_name: 'q', repo_url })).status).toBe(202)
    expect(openRuns()).toHaveLength(1)
  })

  it('the repository table never answers (name lookup): 503 in bounded time, nothing started', async () => {
    mockSend.mockImplementation(() => new Promise(() => {}))
    const t0 = performance.now()
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(503)
    expect(res.body.error).toBe('The repository table (DynamoDB) is not available right now (slow, busy or unreachable); nothing was started. Try again.')
    expect(performance.now() - t0).toBeLessThan(3000)
    expect(temporal.starts).toHaveLength(0)
  })

  it('the repository table never answers (an open run without repo_url): a URL start answers 503 in bounded time', async () => {
    external('investigate-single-other-1700000000', { repo_name: 'other' })
    mockSend.mockImplementation(() => new Promise(() => {}))
    const t0 = performance.now()
    const res = await single({ repo_name: 'p', repo_url: 'https://github.com/o/table-hang' })
    expect(res.status).toBe(503)
    expect(performance.now() - t0).toBeLessThan(3000)
    expect(temporal.starts).toHaveLength(0)
  })

  it('a token pasted into repo_name is not in the workflow id or any answer', async () => {
    const tok = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
    const a = await single({ repo_name: `x-${tok}`, repo_url: 'https://github.com/o/tok-name' })
    expect(a.status).toBe(202)
    const b = await single({ repo_name: `y-${tok}`, repo_url: 'https://github.com/o/tok-name' })
    expect(b.status).toBe(409)
    for (const r of [a, b]) expect(r.text).not.toContain(tok)
    expect(temporal.starts[0].options.workflowId).not.toContain(tok)
  })

  it('every Temporal HTTP call carries a timeout signal', async () => {
    await single({ repo_name: 'is-odd' })
    for (const call of fetchMock().mock.calls) expect((call[1] as any)?.signal).toBeInstanceOf(AbortSignal)
  })

  it('a daily list with Temporal down: 503, every entry failed', async () => {
    fetchMock().mockImplementation((() => Promise.reject(new TypeError('fetch failed'))) as any)
    const res = await daily({ repos: ['a', 'b'] })
    expect(res.status).toBe(503)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['failed', 'failed'])
  })

  it('the batch with Temporal down: 503', async () => {
    fetchMock().mockImplementation((() => Promise.reject(new TypeError('fetch failed'))) as any)
    expect((await daily()).status).toBe(503)
  })

  it('a start of a key waits at most START_WAIT_MS for an earlier one, then 503 (StartBusy)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let free!: () => void
    const held = withKeyLock('k-test', () => new Promise<void>(r => { free = r }))
    const waiting = withKeyLock('k-test', async () => 'ran')
    const check = expect(waiting).rejects.toBeInstanceOf(StartBusy)
    await vi.advanceTimersByTimeAsync(501)
    await check
    expect(new StartBusy().status).toBe(503)
    // a third start still waits for the first, not for the one that gave up
    let thirdRan = false
    const third = withKeyLock('k-test', async () => { thirdRan = true })
    await vi.advanceTimersByTimeAsync(10)
    expect(thirdRan).toBe(false)
    free()
    await held
    await third
    expect(thirdRan).toBe(true)
  })
})

describe('R3-1: one batch loop on /investigate/daily', () => {
  it('a second batch start 29 s later answers 409 naming the open loop', async () => {
    const first = await daily()
    expect(first.status).toBe(202)
    expect(first.body.data.workflowId).toBe('investigate-daily-1797328800000')
    at('2026-12-15T10:00:29Z')
    const second = await daily({ force: true })
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ error: 'a daily investigation is already running (investigate-daily-1797328800000)', workflowId: 'investigate-daily-1797328800000', runId: first.body.data.runId })
    expectNoInternals(second)
    expect(openRuns('InvestigateReposWorkflow')).toHaveLength(1)
  })

  it('a second batch start in this process with the list lagging: 409 from the remembered loop', async () => {
    temporal.lagMs = 60_000
    const first = await daily()
    expect(first.status).toBe(202)
    at('2026-12-15T10:00:01Z')
    const second = await daily()
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ workflowId: first.body.data.workflowId, runId: first.body.data.runId })
    expect(temporal.starts).toHaveLength(1)
  })

  it('a batch loop another copy started, missed by our first look: ours ends itself on the second look', async () => {
    temporal.blindLists = 1
    temporal.onStart = () => {
      temporal.runs.push({ id: 'investigate-daily-1797328799000', runId: 'other-loop', type: 'InvestigateReposWorkflow', status: 'RUNNING', input: {}, startTime: '2026-12-15T09:59:59Z', visible: true })
      temporal.onStart = undefined
    }
    const res = await daily()
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ workflowId: 'investigate-daily-1797328799000', runId: 'other-loop' })
    expect(temporal.runs.filter(r => r.type === 'InvestigateReposWorkflow').map(r => r.status)).toEqual(['RUNNING', 'TERMINATED'])
  })

  it('after the batch loop was terminated a new one starts', async () => {
    const first = await daily()
    close(first.body.data.workflowId, 'TERMINATED')
    at('2026-12-15T10:00:05Z')
    expect((await daily()).status).toBe(202)
  })
})

describe('R3-1: /investigate/daily with a repos list', () => {
  it('some repos already running: 202, the others start, each running one names its run', async () => {
    const a = await single({ repo_name: 'a' })
    at('2026-12-15T10:05:00Z')
    const res = await daily({ repos: ['a', 'b', 'c'] })
    expect(res.status).toBe(202)
    expect(res.body.data.started).toBe(2)
    expect(res.body.data.runs.map((r: any) => [r.repo, r.status])).toEqual([['a', 'already_running'], ['b', 'started'], ['c', 'started']])
    expect(res.body.data.runs[0]).toMatchObject({ workflowId: a.body.data.workflowId, runId: a.body.data.runId })
    expect(openRuns()).toHaveLength(3)
  })

  it('every repo already running: 409, nothing new', async () => {
    await daily({ repos: ['a', 'b'] })
    at('2026-12-15T10:05:00Z')
    const res = await daily({ repos: ['a', 'b'] })
    expect(res.status).toBe(409)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['already_running', 'already_running'])
    expect(openRuns()).toHaveLength(2)
  })

  it('a repo listed by name and by URL starts once, even before the list shows the first', async () => {
    temporal.blindLists = 100
    const res = await daily({ repos: ['a', 'https://github.com/o/a', 'https://www.github.com/o//a.git'] })
    expect(res.status).toBe(202)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['started', 'already_running', 'already_running'])
    expect(openRuns()).toHaveLength(1)
  })

  it('a list and a single of the same repo at once: one run', async () => {
    const answers = await Promise.all([daily({ repos: ['a'] }), single({ repo_name: 'a' })])
    expect(answers.map(a => a.status).sort()).toEqual([202, 409])
    expect(openRuns()).toHaveLength(1)
  })
})

describe('terminate with runId', () => {
  it('ends only that run; a closed run is refused with 409; a missing run is 404; a bad runId 400', async () => {
    const first = await single({ repo_name: 'is-odd' })
    const { workflowId, runId } = first.body.data
    close(workflowId, 'COMPLETED')
    const again = await single({ repo_name: 'is-odd' }) // same second: same id, new run
    expect(again.body.data.workflowId).toBe(workflowId)
    const closed = await request.post(`/v1/workflows/${workflowId}/terminate`).set(AUTH).send({ runId })
    expect(closed.status).toBe(409)
    expect(closed.body.error).toBe('Workflow run is not running (completed); nothing to terminate')
    expect(openRuns()).toHaveLength(1) // the live run was not touched
    const missing = await request.post(`/v1/workflows/${workflowId}/terminate?runId=nope`).set(AUTH).send({})
    expect(missing.status).toBe(404)
    const bad = await request.post(`/v1/workflows/${workflowId}/terminate`).set(AUTH).send({ runId: 5 })
    expect(bad.status).toBe(400)
    const live = await request.post(`/v1/workflows/${workflowId}/terminate`).set(AUTH).send({ runId: again.body.data.runId })
    expect(live.status).toBe(200)
    expect(openRuns()).toHaveLength(0)
  })

  it('without runId it acts as before: the open run of the id', async () => {
    const { workflowId } = (await single({ repo_name: 'is-odd' })).body.data
    expect((await request.post(`/v1/workflows/${workflowId}/terminate`).set(AUTH).send({})).status).toBe(200)
    expect(openRuns()).toHaveLength(0)
  })
})

// ── Several API copies (API-11) ─────────────────────────────────────────────
// A second copy is the same app built from a fresh module graph: its own lock
// and memory, sharing only the fake table and the fake Temporal, as two ECS
// tasks or pods share them.
const copyOf = async () => {
  vi.resetModules()
  const { createApp: build } = await import('../../src/app.js')
  return supertest(build())
}
const SPELLINGS = [
  { repo_name: 'is-odd' }, { repo_name: 'x', repo_url: 'https://github.com/o/is-odd.git' },
  { repo_name: 'y', repo_url: 'https://www.github.com/O/Is-Odd/' }, { repo_name: 'https://github.com/o/is-odd' },
  { repo_name: 'z', repo_url: 'https://u:t@github.com:443/o//is-odd?x=1#f' },
]
const startOn = (copy: supertest.Agent | ReturnType<typeof supertest>, body: object) => copy.post('/v1/investigate/single').set(AUTH).send(body)

describe('two API copies share one table and one Temporal: one run per repo', () => {
  it.each([0, 40, 1000, 60_000])('20 starts at once over 5 spellings and 2 copies, list lag %i ms: exactly one open run', async (lag) => {
    const other = await copyOf()
    temporal.lagMs = lag
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => startOn(i % 2 ? other : request, SPELLINGS[i % 5])))
    const codes = res.map(r => r.status).sort()
    expect(openRuns()).toHaveLength(1)
    expect(codes.filter(c => c === 202)).toHaveLength(1)
    expect(codes.every(c => c === 202 || c === 409 || c === 503)).toBe(true)
    for (const r of res) expectNoInternals(r)
  })

  it('every list blind: still one run across two copies', async () => {
    const other = await copyOf()
    temporal.blindLists = 1000
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => startOn(i % 2 ? other : request, SPELLINGS[i % 5])))
    expect(res.filter(r => r.status === 202)).toHaveLength(1)
    expect(openRuns()).toHaveLength(1)
  })

  it('A on one copy, then B on the other after A\'s 202, the list never shows A: 409 naming A', async () => {
    const other = await copyOf()
    temporal.lagMs = 600_000
    const a = await startOn(request, { repo_name: 'is-odd' })
    expect(a.status).toBe(202)
    at('2026-12-15T10:00:07Z')
    const b = await startOn(other, { repo_name: 'b', repo_url: 'https://github.com/o/is-odd' })
    expect(b.status).toBe(409)
    expect(b.body.workflowId).toBe(a.body.data.workflowId)
    expect(b.body.runId).toBe(a.body.data.runId)
  })

  it('close, then start again on the other copy at once: 202 (the lease run is checked, not trusted)', async () => {
    const other = await copyOf()
    temporal.lagMs = 600_000
    const a = await startOn(request, { repo_name: 'is-odd' })
    close(a.body.data.workflowId, 'COMPLETED')
    at('2026-12-15T10:00:02Z')
    expect((await startOn(other, { repo_name: 'is-odd' })).status).toBe(202)
    expect(openRuns()).toHaveLength(1)
  })

  it('two batch starts at once on two copies, lists blind: one batch loop', async () => {
    const other = await copyOf()
    temporal.blindLists = 1000
    const res = await Promise.all([request, other, request, other].map(c => c.post('/v1/investigate/daily').set(AUTH).send({})))
    expect(res.filter(r => r.status === 202)).toHaveLength(1)
    expect(openRuns('InvestigateReposWorkflow')).toHaveLength(1)
  })
})

describe('the start lease', () => {
  const lease = () => temporal.leases.get('_lease_github.com/o/is-odd')

  it('is ended after a start and keeps the run it started', async () => {
    const a = await single({ repo_name: 'is-odd' })
    expect(lease()).toMatchObject({ analysis_timestamp: -1, expires_at: 0, run_workflow_id: a.body.data.workflowId, run_id: a.body.data.runId })
  })

  it('a lease whose holder died ends by itself: the next start waits, then starts (202)', async () => {
    temporal.leases.set('_lease_github.com/o/is-odd', { holder: 'dead-copy', expires_at: Date.now() + 60_000 })
    const pending = single({ repo_name: 'is-odd' })
    await new Promise(r => setTimeout(r, 300))
    expect(temporal.starts).toHaveLength(0) // still waiting for the lease
    at('2026-12-15T10:01:01Z') // past the dead holder's expiry
    expect((await pending).status).toBe(202)
  })

  it('a table that never answers the lease: 503 in bounded time, nothing started, the repo is not stuck', async () => {
    temporal.leaseFault = 'hang'
    const t0 = performance.now()
    const res = await single({ repo_name: 'p', repo_url: 'https://github.com/o/lease-hang' })
    expect(res.status).toBe(503)
    expect(res.body.error).toBe('The repository table (DynamoDB) is not available right now (slow, busy or unreachable); nothing was started. Try again.')
    expect(performance.now() - t0).toBeLessThan(3000)
    expect(temporal.starts).toHaveLength(0)
    temporal.leaseFault = undefined
    expect((await single({ repo_name: 'p', repo_url: 'https://github.com/o/lease-hang' })).status).toBe(202)
  })

  it('a start that outlives its lease (stall, or a copy clock 61 s ahead) while another copy starts: still one run', async () => {
    const other = await copyOf()
    temporal.lagMs = 600_000
    let open!: () => void
    temporal.startGate = new Promise<void>(r => { open = r })
    const a = startOn(request, { repo_name: 'is-odd' }).then(r => r) // send it now
    while (temporal.leaseCalls < 2) await new Promise(r => setTimeout(r, 5)) // A took and renewed its lease
    await new Promise(r => setTimeout(r, 20))
    at('2026-12-15T10:01:01Z') // A's lease has run out
    const b = await startOn(other, { repo_name: 'x', repo_url: 'https://github.com/o/is-odd' })
    expect(b.status).toBe(202)
    open()
    const ra = await a
    expect(ra.status).toBe(409)
    expect(ra.body.workflowId).toBe(b.body.data.workflowId)
    expect(openRuns()).toHaveLength(1)
  })

  it('a failed lease end logs no password that holds a raw / (AUD-API-27)', async () => {
    temporal.leaseStepFaults = { end: 'throttle' }
    expect((await single({ repo_name: 'p', repo_url: 'https://u:pw/SEKRET99@github.com/o/r' })).status).toBe(202)
    expect(logged.join('\n')).toContain('Could not end a start lease')
    expect(logged.join('\n')).toContain('github.com/o/r')
    expect(logged.join('\n')).not.toMatch(/SEKRET99/i)
  })

  it('lease items are never repo rows (sort key -1, not 0)', async () => {
    await single({ repo_name: 'is-odd' })
    for (const [, item] of temporal.leases) expect(item.analysis_timestamp).toBe(-1)
  })
})

describe('API-11: memory, closed runs, paused runs, start deadline, 403', () => {
  it('S2: the list lags past 90 s: a start 5 minutes later still gets 409 (memory ends only when the run closes)', async () => {
    temporal.lagMs = 600_000
    const a = await single({ repo_name: 'is-odd' })
    at('2026-12-15T10:05:00Z')
    const b = await single({ repo_name: 'https://github.com/o/is-odd' })
    expect(b.status).toBe(409)
    expect(b.body.workflowId).toBe(a.body.data.workflowId)
    expect(openRuns()).toHaveLength(1)
  })

  it('S2: the lease record lost (a table write failed): this process\'s own memory still gives 409 five minutes later', async () => {
    temporal.lagMs = 600_000
    await single({ repo_name: 'is-odd' })
    temporal.leases.clear()
    at('2026-12-15T10:05:00Z')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it.each(['COMPLETED', 'FAILED', 'TERMINATED', 'TIMED_OUT', 'CANCELED'])('S3: a run closed as %s that the list still shows as running does not block the next start (202)', async (status) => {
    const a = await single({ repo_name: 'is-odd' })
    close(a.body.data.workflowId, status)
    temporal.staleClosed.add(a.body.data.runId)
    at('2026-12-15T10:00:05Z')
    const b = await single({ repo_name: 'is-odd' })
    expect(b.status).toBe(202)
    expect(openRuns()).toHaveLength(1)
  })

  it('S3: an older closed run the list still shows does not make a new start end itself', async () => {
    external('investigate-single-is-odd-1700000000', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.runs[0].status = 'COMPLETED'
    temporal.staleClosed.add(temporal.runs[0].runId)
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(202)
    expect(openRuns()).toHaveLength(1)
    expect(temporal.runs.filter(r => r.status === 'TERMINATED')).toHaveLength(0)
  })

  it('S4: a paused run this process never saw (listed with WORKFLOW_EXECUTION_STATUS_PAUSED) blocks a start', async () => {
    external('investigate-single-is-odd-1700000000', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.runs[0].status = 'PAUSED'
    const res = await single({ repo_name: 'x', repo_url: 'https://github.com/o/is-odd.git' })
    expect(res.status).toBe(409)
    expect(res.body.workflowId).toBe('investigate-single-is-odd-1700000000')
    expect(temporal.starts).toHaveLength(0)
  })

  it('the gRPC start carries a deadline of TEMPORAL_TIMEOUT_MS', async () => {
    const t = Date.now()
    await single({ repo_name: 'is-odd' })
    expect(temporal.deadlines).toHaveLength(1)
    expect(temporal.deadlines[0] - t).toBe(300)
  })

  it.each([401, 403])('Temporal answers %i: 502 that names the setup problem, nothing started', async (code) => {
    vi.mocked(fetch).mockImplementation((async () => ({ ok: false, status: code, text: async () => 'denied by policy arn:aws:x', json: async () => ({}) })) as any)
    try {
      const res = await single({ repo_name: 'is-odd' })
      expect(res.status).toBe(502)
      expect(res.body.error).toBe(`The workflow service (Temporal) refused the API's request (HTTP ${code}); nothing was started. Check TEMPORAL_HTTP_URL and any access rule in front of it.`)
      expect(res.text).not.toMatch(/arn:aws|policy/)
      expect(temporal.starts).toHaveLength(0)
      expect((await request.get('/v1/workflows').set(AUTH)).status).toBe(502)
    } finally {
      vi.mocked(fetch).mockImplementation(fakeFetch as any)
    }
  })
})

// ── Re-test of #39 (M1, M2, setup fallback) and AWS run 4 (R4-1, R4-2, R4-8) ─

describe('M1: the run could not be recorded in the lease: another copy never starts a second run', () => {
  const cases: Array<[string, Partial<Record<'take' | 'renew' | 'record' | 'end', string>>]> = [
    ['record hangs', { record: 'hang' }],
    ['record throttled', { record: 'throttle' }],
    ['record and end both fail', { record: '5xx', end: '5xx' }],
  ]
  for (const [label, faults] of cases) for (const lag of [1000, 5000]) {
    it(`${label}, list lag ${lag} ms, other copy 1 s later: 409 or a wait, one run`, async () => {
      const other = await copyOf()
      temporal.lagMs = lag
      temporal.leaseStepFaults = faults
      const a = await startOn(request, { repo_name: 'is-odd' })
      expect(a.status).toBe(202) // the run started; the table only failed to record it
      temporal.leaseStepFaults = {}
      at('2026-12-15T10:00:01Z')
      const b = await startOn(other, { repo_name: 'x', repo_url: 'https://github.com/o/is-odd' })
      expect([409, 503]).toContain(b.status)
      expect(openRuns()).toHaveLength(1)
    })
  }

  it('the lease left to run out ends by itself; then the list (lag 1 s) shows the run: 409', async () => {
    const other = await copyOf()
    temporal.lagMs = 1000
    temporal.leaseStepFaults = { record: 'throttle' }
    const a = await startOn(request, { repo_name: 'is-odd' })
    temporal.leaseStepFaults = {}
    await new Promise(r => setTimeout(r, 1100)) // the list catches up
    at('2026-12-15T10:01:05Z') // past the lease
    const b = await startOn(other, { repo_name: 'is-odd' })
    expect(b.status).toBe(409)
    expect(b.body.workflowId).toBe(a.body.data.workflowId)
    expect(openRuns()).toHaveLength(1)
  })

  it('a record that fails once and works on the retry ends the lease as usual', async () => {
    let fails = 1
    const orig = temporal.leaseStepFaults
    temporal.leaseStepFaults = new Proxy(orig, { get: (t, k) => k === 'record' && fails-- > 0 ? 'throttle' : (t as any)[k] })
    const a = await single({ repo_name: 'is-odd' })
    expect(a.status).toBe(202)
    expect(temporal.leases.get('_lease_github.com/o/is-odd')).toMatchObject({ expires_at: 0, run_id: a.body.data.runId })
  })
})

describe('M2: table errors get honest answers', () => {
  for (const kind of ['throttle', 'throughput', '5xx', 'network']) for (const step of ['take', 'renew'] as const) {
    it(`${kind} on the lease ${step}: 503, plain message, nothing started, next start 202`, async () => {
      temporal.leaseStepFaults = { [step]: kind }
      const repo_url = `https://github.com/o/m2-${kind}-${step}`
      const res = await single({ repo_name: 'p', repo_url })
      expect(res.status).toBe(503)
      expect(res.body.error).toBe('The repository table (DynamoDB) is not available right now (slow, busy or unreachable); nothing was started. Try again.')
      expect(res.text).not.toMatch(/arn:aws|123456789012|ECONNREFUSED/)
      expect(temporal.starts).toHaveLength(0)
      temporal.leaseStepFaults = {}
      expect((await single({ repo_name: 'p', repo_url })).status).toBe(202)
    })
  }

  it.each(['throttle', '5xx', 'network'])('%s on the name lookup (repo table read): 503, nothing started', async (kind) => {
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd._type === 'Get' && !String(cmd.Key?.repository_name).startsWith('_lease_')) throw tableError(kind)
      if (cmd._type === 'Update') return leaseUpdate(cmd)
      return {}
    })
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(503)
    expect(temporal.starts).toHaveLength(0)
  })

  it('AccessDenied on the name lookup: 502 naming the setup, nothing started', async () => {
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd._type === 'Get') throw tableError('denied')
      return {}
    })
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(502)
    expect(res.body.error).toBe("The repository table (DynamoDB) refused the API's request; nothing was started. Check DYNAMODB_TABLE and the API role.")
    expect(res.text).not.toMatch(/arn:aws|123456789012/)
  })
})

describe('a table that cannot hold the lease: starts fall back to the per-process guard', () => {
  it.each([['schema', 'ValidationException'], ['denied', 'AccessDeniedException'], ['notable', 'ResourceNotFoundException']])('%s on the take: starts keep working (202, then 409), one warning, shown on /health', async (kind, name) => {
    temporal.leaseStepFaults = { take: kind }
    const a = await single({ repo_name: 'is-odd' })
    expect(a.status).toBe(202)
    at('2026-12-15T10:00:05Z')
    expect((await single({ repo_name: 'https://github.com/o/is-odd' })).status).toBe(409) // this process's guard
    expect((await single({ repo_name: 'p', repo_url: 'https://github.com/o/other' })).status).toBe(202)
    expect(openRuns()).toHaveLength(2)
    // one warning, not one per start; the lease is not tried again for a while
    expect(logged.filter(l => l.includes('cannot hold the start lease'))).toHaveLength(1)
    expect(temporal.leaseCalls).toBe(2) // the take, and the probe on the API's own key that confirms it
    const health = await request.get('/v1/health')
    expect(health.body.data.dynamodb.startLease).toMatchObject({ usable: false, reason: `${name}: the table cannot hold the start lease` })
  })

  it('a transient error never falls back: 503, and the lease is used again next time', async () => {
    temporal.leaseStepFaults = { take: 'throttle' }
    expect((await single({ repo_name: 'is-odd' })).status).toBe(503)
    temporal.leaseStepFaults = {}
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(temporal.leases.get('_lease_github.com/o/is-odd')).toBeDefined()
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
  })
})

describe('R4-1: Temporal rate limit (HTTP 429), fewer list calls', () => {
  const fetchMock = () => vi.mocked(fetch)
  afterEach(() => { fetchMock().mockImplementation(fakeFetch as any) })
  const limited = { ok: false, status: 429, text: async () => '{"code":8,"message":"namespace rate limit exceeded"}', json: async () => ({}) }

  it('429 on the first look: 503 with Retry-After, nothing started', async () => {
    fetchMock().mockImplementation((async () => limited) as any)
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('2')
    expect(res.body.error).toBe('The workflow service (Temporal) is busy (rate limit); nothing was started. Try again in a few seconds.')
    expect(res.text).not.toMatch(/namespace rate limit/)
    expect(temporal.starts).toHaveLength(0)
  })

  it('429 on the second look (after the start landed): 202 naming the run, and the next start still gets 409', async () => {
    let lists = 0
    fetchMock().mockImplementation((async (raw: string) => {
      if (/\/workflows\?query=/.test(raw) && ++lists > 2) return limited // the first look (Running + Paused) works
      return fakeFetch(raw)
    }) as any)
    temporal.lagMs = 60_000
    const a = await single({ repo_name: 'is-odd' })
    expect(a.status).toBe(202)
    expect(a.body.data.workflowId).toBe(temporal.runs[0].id)
    fetchMock().mockImplementation(fakeFetch as any)
    at('2026-12-15T10:00:05Z')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('a daily-list fan-out under the rate limit: entries failed, 503, nothing started', async () => {
    fetchMock().mockImplementation((async () => limited) as any)
    const res = await daily({ repos: ['a', 'b'] })
    expect(res.status).toBe(503)
    expect(temporal.starts).toHaveLength(0)
  })

  it('the paused list answers 400 once (Temporal 1.29.7): it is not sent again for a while', async () => {
    temporal.pausedListRefused = true
    for (const name of ['a', 'b', 'c']) await single({ repo_name: name })
    expect(queries.filter(q => q.includes("'Paused'"))).toHaveLength(1)
  })

  it('a start sends 3 list calls (Running + Paused, then Running only in the second look)', async () => {
    await single({ repo_name: 'is-odd' })
    expect(queries).toEqual([
      "WorkflowType='InvestigateSingleRepoWorkflow' AND ExecutionStatus='Running'",
      "WorkflowType='InvestigateSingleRepoWorkflow' AND ExecutionStatus='Paused'",
      "WorkflowType='InvestigateSingleRepoWorkflow' AND ExecutionStatus='Running'",
    ])
  })
})

describe('R4-2: page size is sent as pageSize', () => {
  it('the guard\'s list and GET /v1/workflows?pageSize=N send pageSize, never maximumPageSize', async () => {
    await single({ repo_name: 'is-odd' })
    await request.get('/v1/workflows?pageSize=3').set(AUTH)
    const urls = vi.mocked(fetch).mock.calls.map(c => String(c[0]))
    expect(urls.some(u => /\/workflows\?pageSize=3$/.test(u))).toBe(true)
    for (const u of urls.filter(u => /\/workflows\?query=/.test(u))) expect(u).toMatch(/&pageSize=1000/)
    for (const u of urls) expect(u).not.toMatch(/maximumPageSize/)
  })
})

describe('second blind pass of #39 (lease read fails after a takeover, slow take, more table errors)', () => {
  it.each(['throttle', 'hang'])('a start outlives its lease, the other copy starts, and reading its run fails (%s): ours is ended, 503, one run', async (fault) => {
    const other = await copyOf()
    temporal.lagMs = 600_000
    let open!: () => void
    temporal.startGate = new Promise<void>(r => { open = r })
    const a = startOn(request, { repo_name: 'is-odd' }).then(r => r)
    while (temporal.leaseCalls < 2) await new Promise(r => setTimeout(r, 5))
    await new Promise(r => setTimeout(r, 20))
    at('2026-12-15T10:01:01Z')
    const b = await startOn(other, { repo_name: 'x', repo_url: 'https://github.com/o/is-odd' })
    expect(b.status).toBe(202)
    temporal.leaseStepFaults = { read: fault }
    open()
    const ra = await a
    expect(ra.status).toBe(503)
    expect(ra.body.error).toBe('Another start of this repository took over while this one was in flight, and the repository table (DynamoDB) did not answer; this run was stopped to avoid a duplicate. Try again.')
    expect(openRuns()).toHaveLength(1)
    expect(openRuns()[0].id).toBe(b.body.data.workflowId)
  })

  it('a take that lands after its timeout is ended: the repo is not blocked for 60 s', async () => {
    temporal.leaseStepFaults = { take: 'slow' }
    expect((await single({ repo_name: 'is-odd' })).status).toBe(503)
    temporal.leaseStepFaults = {}
    await new Promise(r => setTimeout(r, 200)) // the late take lands, then is ended
    expect(temporal.leases.get('_lease_github.com/o/is-odd')?.expires_at).toBe(0)
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it.each([['expired', 503], ['reqtimeout', 503], ['svc503', 503], ['badkeys', 502]])('%s on the take: %i, nothing started, no fallback', async (kind, status) => {
    temporal.leaseStepFaults = { take: kind }
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(status)
    expect(res.text).not.toMatch(/arn:aws|123456789012/)
    expect(temporal.starts).toHaveLength(0)
    temporal.leaseStepFaults = {}
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(temporal.leases.get('_lease_github.com/o/is-odd')).toBeDefined() // the lease is still used
  })
})

describe('API-11 round 3, N1: one odd start never turns the shared lease off', () => {
  const long = (bytes: number) => `https://github.com/o/${'r'.repeat(bytes - 'https://github.com/o/'.length)}`

  it('a repo_url over 1000 bytes: 400 before any table call; the lease stays usable', async () => {
    for (const url of [long(1001), long(2100), `https://github.com/o/${'ü'.repeat(500)}`]) {
      const res = await single({ repo_name: 'x', repo_url: url })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('repo_url must be at most 1000 bytes')
    }
    expect(mockSend).not.toHaveBeenCalled()
    expect(temporal.starts).toHaveLength(0)
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
    expect((await single({ repo_name: 'x', repo_url: long(1000) })).status).toBe(202) // the cap itself is fine
    expect(temporal.leaseCalls).toBeGreaterThan(0)
  })

  it('a URL-like repo_name over the cap, and a registered URL over it (daily list): rejected, no lease call', async () => {
    expect((await single({ repo_name: long(1500) })).status).toBe(400)
    registered.huge = long(3000)
    const res = await daily({ repos: ['huge', 'a'] })
    expect(res.status).toBe(202)
    expect(res.body.data.runs.map((r: any) => [r.repo, r.status])).toEqual([['huge', 'rejected'], ['a', 'started']])
    expect(res.body.data.runs[0].error).toBe("the URL registered for 'huge' must be at most 1000 bytes")
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
  })

  it.each(['toolong', 'itemsize', 'badvalue'])('another ValidationException (%s) on the take: 502 for that request only, nothing started, the lease stays on', async (kind) => {
    temporal.leaseStepFaults = { take: kind }
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(502)
    expect(res.body.error).toBe('The repository table (DynamoDB) rejected this request; nothing was started.')
    expect(res.text).not.toMatch(/arn:aws|123456789012|hashkey|Item size/)
    expect(temporal.starts).toHaveLength(0)
    expect(logged.some(l => l.includes('cannot hold the start lease'))).toBe(false)
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
    temporal.leaseStepFaults = {}
    const calls = temporal.leaseCalls
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(temporal.leaseCalls).toBeGreaterThan(calls) // the lease is still used
  })

  it('another ValidationException on the renew before the start: 502, nothing started, no fallback', async () => {
    temporal.leaseStepFaults = { renew: 'itemsize' }
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(502)
    expect(temporal.starts).toHaveLength(0)
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
  })

  it('the key-schema text "required keys were not given" is setup: fallback, shown on /health', async () => {
    temporal.leaseStepFaults = { take: 'schema2' }
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toMatchObject({ usable: false })
  })

  it('an over-long start (the report\'s case), then 10 starts over 2 copies: one run, /health usable on both', async () => {
    const other = await copyOf()
    // Before the cap this reached the table: the key was over 2048 bytes and
    // the ValidationException switched the copy to its own guard.
    expect((await startOn(request, { repo_name: 'x', repo_url: long(2100) })).status).toBe(400)
    temporal.leaseStepFaults = { take: 'toolong' } // and if such an error comes anyway
    expect((await startOn(request, { repo_name: 'is-odd' })).status).toBe(502)
    temporal.leaseStepFaults = {}
    temporal.lagMs = 600_000
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => startOn(i % 2 ? other : request, SPELLINGS[i % 5])))
    expect(res.filter(r => r.status === 202)).toHaveLength(1)
    expect(openRuns()).toHaveLength(1)
    for (const copy of [request, other]) expect((await copy.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
  })
})

describe('API-11 round 3, N2: a duplicate that could not be ended never says "nothing was started"', () => {
  const KINDS = ['service', 'unavailable', 'busy', 'deadline', 'plain'] as const
  const dupText = (id: string, runId: string) => `a duplicate run may be open (workflowId ${id}, runId ${runId})`

  it.each(KINDS)('second look finds an older run, terminate keeps failing (%s): 500 naming our run, two runs open', async (kind) => {
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.blindLists = 1
    temporal.terminateFailures = 3
    temporal.terminateError = kind
    const res = await single({ repo_name: 'is-odd' })
    const mine = temporal.runs.find(r => r.id.startsWith('investigate-single-is-odd-'))!
    expect(res.status).toBe(500)
    expect(res.body.error).toContain(dupText(mine.id, mine.runId))
    expect(res.body.error).not.toMatch(/nothing was started|Internal server error/)
    expectNoInternals(res)
    expect(openRuns()).toHaveLength(2)
  })

  it.each(KINDS)('blind takeover, our run cannot be ended (%s): 500 naming our run, not "nothing was started"', async (kind) => {
    const other = await copyOf()
    temporal.lagMs = 600_000
    let open!: () => void
    temporal.startGate = new Promise<void>(r => { open = r })
    const a = startOn(request, { repo_name: 'is-odd' }).then(r => r)
    while (temporal.leaseCalls < 2) await new Promise(r => setTimeout(r, 5))
    await new Promise(r => setTimeout(r, 20))
    at('2026-12-15T10:01:01Z')
    expect((await startOn(other, { repo_name: 'x', repo_url: 'https://github.com/o/is-odd' })).status).toBe(202)
    temporal.leaseStepFaults = { read: 'throttle' }
    temporal.terminateFailures = 3
    temporal.terminateError = kind
    open()
    const ra = await a
    const mine = temporal.runs.find(r => r.id.startsWith('investigate-single-is-odd-'))!
    expect(ra.status).toBe(500)
    expect(ra.body.error).toContain(dupText(mine.id, mine.runId))
    expect(ra.body.error).not.toMatch(/nothing was started|Internal server error/)
    expect(openRuns()).toHaveLength(2)
  })

  it('daily list: the entry says a duplicate may be open, naming the run', async () => {
    external('investigate-single-repo-a', { repo_name: 'a', repo_url: 'https://github.com/o/a' })
    temporal.blindLists = 1
    temporal.terminateFailures = 3
    temporal.terminateError = 'unavailable'
    const res = await daily({ repos: ['a'] })
    const mine = temporal.runs.find(r => r.id.startsWith('investigate-single-a-'))!
    expect(res.body.data.runs[0].status).toBe('failed')
    expect(res.body.data.runs[0].error).toContain(dupText(mine.id, mine.runId))
    expect(openRuns()).toHaveLength(2)
  })

  it('batch loop: the same answer', async () => {
    temporal.runs.push({ id: 'investigate-daily-old', runId: 'ext-old', type: 'InvestigateReposWorkflow', status: 'RUNNING', input: {}, startTime: '2026-12-15T09:00:00Z', visible: true })
    temporal.blindLists = 1
    temporal.terminateFailures = 3
    temporal.terminateError = 'unavailable'
    const res = await daily()
    const mine = temporal.runs.find(r => r.type === 'InvestigateReposWorkflow' && r.runId !== 'ext-old')!
    expect(res.status).toBe(500)
    expect(res.body.error).toContain(dupText(mine.id, mine.runId))
    expect(res.body.error).not.toMatch(/nothing was started/)
  })
})

describe('API-11 round 3, should-fix: credentials and gRPC RESOURCE_EXHAUSTED', () => {
  it('CredentialsProviderError on the take: 503 (transient), nothing started, no fallback', async () => {
    temporal.leaseStepFaults = { take: 'creds' }
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(503)
    expect(res.body.error).toBe('The repository table (DynamoDB) is not available right now (slow, busy or unreachable); nothing was started. Try again.')
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
    temporal.leaseStepFaults = {}
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it('CredentialsProviderError on the name lookup: 503', async () => {
    mockSend.mockImplementation(async (cmd: any) => { if (cmd._type === 'Get') throw tableError('creds'); return {} })
    expect((await single({ repo_name: 'is-odd' })).status).toBe(503)
  })

  it.each([['on the error', (_real: any) => Object.assign(new Error('8 RESOURCE_EXHAUSTED'), { code: 8 })],
    ['as the cause', (real: any) => new real.ServiceError('start failed', { cause: Object.assign(new Error('8 RESOURCE_EXHAUSTED'), { code: 8 }) })]])(
    'gRPC 8 on start (%s): 503 busy with Retry-After, nothing started; the next start works', async (_l, make) => {
      temporal.startFault = make
      const res = await single({ repo_name: 'is-odd' })
      expect(res.status).toBe(503)
      expect(res.headers['retry-after']).toBe('2')
      expect(res.body.error).toBe('The workflow service (Temporal) is busy (rate limit); nothing was started. Try again in a few seconds.')
      expect(openRuns()).toHaveLength(0)
      expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    })

  it('gRPC 8 on the describe of a remembered run (first look): 503 busy with Retry-After, nothing started', async () => {
    const first = await single({ repo_name: 'is-odd' })
    temporal.lagMs = 600_000
    close(first.body.data.workflowId, 'COMPLETED')
    temporal.describeCode = 8
    temporal.describeFailures = 1
    at('2026-12-15T10:00:05Z')
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('2')
    expect(res.body.error).toBe('The workflow service (Temporal) is busy (rate limit); nothing was started. Try again in a few seconds.')
    expect(temporal.starts).toHaveLength(1)
  })

  it('gRPC 8 on terminate (route): 503 busy with Retry-After, the run not ended', async () => {
    const { workflowId, runId } = (await single({ repo_name: 'is-odd' })).body.data
    temporal.terminateFailures = 1
    temporal.terminateError = 'busy'
    const res = await request.post(`/v1/workflows/${workflowId}/terminate`).set(AUTH).send({ runId })
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('2')
    expect(res.body.error).toBe('The workflow service (Temporal) is busy (rate limit); the run was not ended. Try again in a few seconds.')
    expect(openRuns()).toHaveLength(1)
  })

  it('gRPC 8 on describe (terminate route): 503 busy with Retry-After', async () => {
    const { workflowId, runId } = (await single({ repo_name: 'is-odd' })).body.data
    temporal.describeCode = 8
    temporal.describeFailures = 1
    const res = await request.post(`/v1/workflows/${workflowId}/terminate`).set(AUTH).send({ runId })
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('2')
    expect(openRuns()).toHaveLength(1)
  })
})

describe('API-11 round 3, blind helper findings', () => {
  it.each([13, 1, 2])('a start that lands, then fails with gRPC %i: Temporal is asked, 202 naming the run (single, daily list)', async (code) => {
    const fail = (real: any) => new real.ServiceError('start failed', { cause: Object.assign(new Error(`${code} fake`), { code }) })
    temporal.landThenFail = fail
    const a = await single({ repo_name: 'is-odd' })
    expect(a.status).toBe(202)
    expect(a.body.data.runId).toBe(openRuns()[0].runId)
    temporal.landThenFail = fail
    const res = await daily({ repos: ['b'] })
    expect(res.status).toBe(202)
    expect(res.body.data.runs[0]).toMatchObject({ repo: 'b', status: 'started' })
    expect(openRuns()).toHaveLength(2)
  })

  it('a start that lands, then fails with a plain Error or gRPC 8: 202, never "nothing was started" (single and batch)', async () => {
    temporal.landThenFail = () => new Error('reset')
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    temporal.landThenFail = () => Object.assign(new Error('8 RESOURCE_EXHAUSTED'), { code: 8 })
    const b = await daily()
    expect(b.status).toBe(202)
    expect(openRuns('InvestigateReposWorkflow')).toHaveLength(1)
  })

  it('a start fails and Temporal cannot say whether the run exists: 503 "may have started", with Retry-After when busy', async () => {
    temporal.landThenFail = () => Object.assign(new Error('8 RESOURCE_EXHAUSTED'), { code: 8 })
    temporal.describeFailures = 1
    const res = await single({ repo_name: 'p', repo_url: 'https://github.com/o/cannot-say' })
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('2')
    expect(res.body.error).toMatch(/the run may have started/)
    expect(res.body.error).not.toMatch(/nothing was started/)
  })

  it.each(['service', 'busy', 'plain'] as const)('daily list, a duplicate that cannot be ended (%s): top level never says "no run started"', async (kind) => {
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.blindLists = 1
    temporal.terminateFailures = 3
    temporal.terminateError = kind
    const res = await daily({ repos: ['is-odd'] })
    expect(res.status).toBe(503)
    expect(res.body.error).toBe('a run may have started: the workflow service failed (see runs)')
    expect(res.body.data.status).toBe('unknown')
    expect(res.body.data.runs[0]).toMatchObject({ status: 'failed', mayExist: true })
    expect(openRuns()).toHaveLength(2)
  })

  it('a foreign open run with an empty name or a huge one: no table lookup, starts go on', async () => {
    external('investigate-single-', {})
    external(`investigate-single-${'n'.repeat(2100)}`, {})
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it('a URL whose key grows past the cap under NFC: 400, no table call', async () => {
    const res = await single({ repo_name: 'x', repo_url: `https://github.com/o/${'\u{1D160}'.repeat(243)}` })
    expect(res.status).toBe(400)
    expect(mockSend).not.toHaveBeenCalled()
  })

  it.each(['denied', 'notable'])('one %s on this repo\'s take, while the probe key works: 502 for that request, no fallback; two copies then give one run', async (kind) => {
    const other = await copyOf()
    let left = 1
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd._type === 'Update' && cmd.Key.repository_name === '_lease_github.com/o/is-odd' && left-- > 0) throw tableError(kind)
      if (cmd._type === 'Update') return leaseUpdate(cmd)
      if (cmd._type === 'Get' && String(cmd.Key.repository_name).startsWith('_lease_')) return { Item: temporal.leases.get(cmd.Key.repository_name) }
      if (cmd._type === 'Get') { const n = cmd.Key.repository_name; return registered[n] ? { Item: { url: registered[n] } } : {} }
      return {}
    })
    const a = await startOn(request, { repo_name: 'is-odd' })
    expect(a.status).toBe(502)
    expect(a.body.error).toBe("The repository table (DynamoDB) refused the API's request; nothing was started. Check DYNAMODB_TABLE and the API role.")
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
    temporal.lagMs = 60_000
    expect((await startOn(request, { repo_name: 'is-odd' })).status).toBe(202)
    at('2026-12-15T10:00:05Z')
    expect((await startOn(other, { repo_name: 'x', repo_url: 'https://github.com/o/is-odd' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('an AccessDenied with a server fault (HTTP 503) is transient: 503, no fallback', async () => {
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd._type === 'Update') throw Object.assign(new Error('x'), { name: 'AccessDeniedException', $fault: 'server', $metadata: { httpStatusCode: 503 } })
      return {}
    })
    expect((await single({ repo_name: 'p', repo_url: 'https://github.com/o/is-odd' })).status).toBe(503)
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toEqual({ usable: true })
  })

  it.each([
    ['STS Throttling', () => Object.assign(new Error('Rate exceeded'), { name: 'Throttling' })],
    ['ECONNABORTED', () => Object.assign(new Error('aborted'), { code: 'ECONNABORTED' })],
    ['UND_ERR_SOCKET', () => Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })],
    ['own code hiding cause ECONNRESET', () => Object.assign(new Error('x'), { code: 'SOMETHING', cause: { code: 'ECONNRESET' } })],
  ])('%s on the take: 503, nothing started', async (_l, make) => {
    mockSend.mockImplementation(async (cmd: any) => { if (cmd._type === 'Update') throw make(); return {} })
    expect((await single({ repo_name: 'p', repo_url: 'https://github.com/o/is-odd' })).status).toBe(503)
    expect(temporal.starts).toHaveLength(0)
  })

  it('"Type mismatch for key" (sort key of another type) is the key schema: fallback', async () => {
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd._type === 'Update') throw Object.assign(new Error('One or more parameter values were invalid: Type mismatch for key analysis_timestamp expected: S actual: N'), { name: 'ValidationException', $fault: 'client', $metadata: { httpStatusCode: 400 } })
      return {}
    })
    expect((await single({ repo_name: 'p', repo_url: 'https://github.com/o/is-odd' })).status).toBe(202)
    expect((await request.get('/v1/health')).body.data.dynamodb.startLease).toMatchObject({ usable: false })
  })
})

describe('R5-3: a run started with a URL saves its docs under its repo key, not the URL as typed', () => {
  it.each([
    ['https://github.com/Chalk/Strip-Ansi.git', 'github.com~chalk~strip-ansi'],
    ['https://www.github.com/chalk/strip-ansi/', 'github.com~chalk~strip-ansi'],
    ['https://x-token:ghp_FAKEFAKEFAKEFAKE1234@github.com/o/tok', 'github.com~o~tok'],
    ['https://git-codecommit.us-east-1.amazonaws.com/v1/repos/My-Repo', 'git-codecommit.us-east-1.amazonaws.com~v1~repos~My-Repo'], // path case kept off the known hosts
    ['https://dev.azure.com/org/proj/_git/repo', 'dev.azure.com~org~proj~_git~repo'],
  ])('%s -> repo_name %s', async (url, name) => {
    expect((await single({ repo_name: url })).status).toBe(202)
    const input = temporal.starts.at(-1).options.args[0]
    expect(input.repo_name).toBe(name)
    expect(input.repo_url).toBe(url) // the worker still clones the URL as given
  })

  it('a registered name, and a name with its own repo_url, are sent as given', async () => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('is-odd')
    expect((await single({ repo_name: 'mine', repo_url: 'https://github.com/o/mine' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('mine')
  })
})

describe('API-12 round 2: starts that would put docs under the wrong key are refused', () => {
  it('a URL name of another repository than repo_url: 400, nothing started', async () => {
    const res = await single({ repo_name: 'https://github.com/victim/x', repo_url: 'https://github.com/evil/y' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/must name the same repository as its URL/)
    expect(temporal.starts).toHaveLength(0)
  })

  it('a URL name and repo_url of one repository (other spelling): started, docs under that key', async () => {
    expect((await single({ repo_name: 'https://github.com/O/X.git', repo_url: 'https://github.com/o/x' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('github.com~o~x')
  })

  it('a repo registered under the doc name with another URL owns it: 400', async () => {
    registered['github.com~o~r'] = 'https://github.com/evil/x'
    const res = await single({ repo_name: 'https://github.com/o/r' })
    expect(res.status).toBe(400)
    expect(temporal.starts).toHaveLength(0)
  })

  it('a repo registered under the doc name with the same URL: started', async () => {
    registered['github.com~o~r'] = 'https://github.com/o/r.git'
    expect((await single({ repo_name: 'https://github.com/o/r' })).status).toBe(202)
  })

  it.each([
    ['name, newline', { repo_name: 'a%0Ab' }], ['name, raw newline', { repo_name: 'a\nb' }], ['name, NUL', { repo_name: 'a%00b' }],
    ['name, backslash', { repo_name: 'a\\b' }], ['name, encoded backslash', { repo_name: 'a%5Cb' }], ['name, ?', { repo_name: 'a?b' }],
    ['name, #', { repo_name: 'a#b' }], ['name, %', { repo_name: 'a%b' }], ['name, %25', { repo_name: 'a%25b' }],
    ['URL name, %0a', { repo_name: 'https://github.com/o/r%0Ainject' }], ['URL name, %00', { repo_name: 'https://github.com/o/r%00' }],
    ['URL name, %5c', { repo_name: 'https://github.com/o/r%5C..%5Cx' }], ['URL name, %3f', { repo_name: 'https://github.com/o/r%3Fq' }],
    ['URL name, %23', { repo_name: 'https://github.com/o/r%23x' }], ['URL name, %2525', { repo_name: 'https://github.com/o/r%2525' }],
    ['URL name, raw backslash', { repo_name: 'https://github.com/o/r\\x' }],
  ])('%s: 400, nothing started', async (_l, body) => {
    for (const n of ['a%0Ab', 'a\nb', 'a%00b', 'a\\b', 'a%5Cb', 'a?b', 'a#b', 'a%b', 'a%25b']) registered[n] = 'https://github.com/o/ok'
    const res = await single(body)
    expect(res.status).toBe(400)
    expect(temporal.starts).toHaveLength(0)
  })

  it('a URL with a raw "?query" or "#frag" is fine: the parser drops them from the path', async () => {
    expect((await single({ repo_name: 'https://github.com/o/q?x=1' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('github.com~o~q')
  })
})

describe('API-12 round 3: the start checks only the path that names the docs', () => {
  it.each(['p%23ss', 'p%25ss', 'p%3Fss'])('a registered URL whose password holds %s starts by name, as on main', async (pw) => {
    registered['cred'] = `https://user:${pw}@github.com/o/cred`
    expect((await single({ repo_name: 'cred' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('cred')
  })

  it('a URL name whose password holds %23 starts; the doc name has no userinfo', async () => {
    expect((await single({ repo_name: 'https://user:p%23ss@github.com/o/cred2' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('github.com~o~cred2')
  })

  it('a plain name with its own repo_url whose path holds %23 starts: the docs go under the plain name', async () => {
    expect((await single({ repo_name: 'mine', repo_url: 'https://github.com/o/r%23x' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('mine')
  })

  it('the 400 names the part that was refused', async () => {
    expect((await single({ repo_name: 'https://github.com/o/r%3Fq' })).body.error).toMatch(/^the path of the repo_name URL holds/)
    registered['a?b'] = 'https://github.com/o/ok'
    expect((await single({ repo_name: 'a?b' })).body.error).toMatch(/^repo_name holds/)
  })
})

describe('API-12 round 4: one rule for key-shaped names at start (single and daily fan-out)', () => {
  it.each([
    ['a "~" key name of another repo', { repo_name: 'github.com~victim~x', repo_url: 'https://github.com/evil/y' }],
    ['upper case "~" key name of another repo', { repo_name: 'GitHub.com~Victim~X', repo_url: 'https://github.com/evil/y' }],
    ['an IP:port "~" name of another repo', { repo_name: '10.0.1.253:8000~c-late', repo_url: 'http://10.0.1.253:8000/other.git' }],
    ['an scp-style name of another repo', { repo_name: 'git@github.com:victim/x.git', repo_url: 'https://github.com/evil/y' }],
    ['a URL name of another repo', { repo_name: 'https://github.com/victim/x', repo_url: 'https://github.com/evil/y' }],
  ])('%s: 400, nothing started', async (_l, body) => {
    const res = await single(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/must name the same repository as its URL/)
    expect(temporal.starts).toHaveLength(0)
  })

  it.each([
    ['GitHub.com~Victim~X.git', 'https://github.com/victim/x'],
    ['git@github.com:victim/x.git', 'https://github.com/victim/x'],
    ['www.github.com~victim~x', 'https://github.com/Victim/X.git'],
  ])('a key-shaped name %s of its own URL starts; docs under the normalized key', async (name, url) => {
    expect((await single({ repo_name: name, repo_url: url })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('github.com~victim~x')
  })

  it.each(['my~repo', 'team~svc', '~legacy', 'a~b', 'localhost~o~r'])('a plain "~" name %s with any repo_url starts under its own name', async (name) => {
    expect((await single({ repo_name: name, repo_url: 'https://github.com/o/anything' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe(name)
  })

  it('a URL on a host with no dot gets a doc name that cannot equal a plain "~" name', async () => {
    expect((await single({ repo_name: 'http://localhost/o/r' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('localhost.~o~r')
  })

  it.each([
    ['a plain name', { repo_name: 'a‮b', repo_url: 'https://github.com/o/r' }],
    ['a URL name path', { repo_name: 'https://github.com/o/r%E2%80%AE' }],
    ['an isolate', { repo_name: 'x⁦y', repo_url: 'https://github.com/o/r' }],
  ])('a bidi control in %s: 400', async (_l, body) => {
    expect((await single(body)).status).toBe(400)
    expect(temporal.starts).toHaveLength(0)
  })

  it('a sourcehut "~user" URL starts; its doc name keeps the "~" as %7e so it reads back to the same key', async () => {
    expect((await single({ repo_name: 'https://git.sr.ht/~sircmpwn/scdoc' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('git.sr.ht~%7esircmpwn~scdoc')
  })

  it('daily fan-out applies the rule to each registered name', async () => {
    registered['github.com~victim~x'] = 'https://github.com/evil/y'
    const res = await daily({ repos: ['github.com~victim~x', 'is-odd'] })
    expect(res.status).toBe(202)
    const bad = res.body.data.runs.find((r: any) => r.repo === 'github.com~victim~x')
    expect(bad).toMatchObject({ status: 'rejected', error: expect.stringMatching(/must name the same repository/) })
    expect(temporal.starts.map(s => s.options.args[0].repo_name)).toEqual(['is-odd'])
  })
})

describe('ssh URL names and error texts that name the field sent (AWS e2e run 11)', () => {
  it('an ssh URL name of another repository than repo_url: 400, nothing started', async () => {
    for (const name of ['ssh://git@github.com/victim/x', 'SSH://github.com/victim/x.git', 'git+ssh://git@github.com/victim/x', 'ssh+git://github.com/victim/x'])
      expect((await single({ repo_name: name, repo_url: 'https://github.com/evil/y' })).body.error).toMatch(/must name the same repository as its URL/)
    expect(temporal.starts).toHaveLength(0)
  })

  it('an ssh URL name of the repo_url repository: started, docs under that key (not the name as typed)', async () => {
    expect((await single({ repo_name: 'ssh://git@github.com:22/O/X.git', repo_url: 'https://github.com/o/x' })).status).toBe(202)
    expect(temporal.starts.at(-1).options.args[0].repo_name).toBe('github.com~o~x')
  })

  it('a URL-shaped repo_name with no host: the 400 names repo_name; with repo_url sent, repo_url', async () => {
    const byName = await single({ repo_name: 'https://h.example:99999/r' })
    expect(byName.status).toBe(400)
    expect(byName.body.error).toBe('repo_name has no host the API can read (e.g. a port out of range); start it by a plain repo name')
    const byUrl = await single({ repo_name: 'https://h.example:99999/r', repo_url: 'https://h.example:99999/r' })
    expect(byUrl.body.error).toMatch(/^repo_url has no host/)
    expect(temporal.starts).toHaveLength(0)
  })

  it('a non-http URL: the 400 names the field it came from (repo_name, repo_url, or the registered row)', async () => {
    expect((await single({ repo_name: 'git@github.com:o/r.git' })).body.error).toBe('repo_name must start with http:// or https://')
    expect((await single({ repo_name: 'r', repo_url: 'git@github.com:o/r.git' })).body.error).toBe('repo_url must start with http:// or https://')
    registered['scp-row'] = 'git@github.com:o/r.git'
    expect((await single({ repo_name: 'scp-row' })).body.error).toBe("the URL registered for 'scp-row' must start with http:// or https://")
    expect((await single({ repo_name: `https://github.com/o/${'€'.repeat(400)}` })).body.error).toBe('repo_name must be at most 1000 bytes')
    expect(temporal.starts).toHaveLength(0)
  })
})

// AUD-API-24: /repos refuses a name with a password and no '//', a start took
// it: the password went into the workflow id, the worker's repo_name and the answers.
describe('a start by a name that holds a password is refused, and never repeated (AUD-API-24)', () => {
  const NAMES = [
    'https:/u:SEKRETSEKRET@github.com/org/repo',
    'https:u:SEKRETSEKRET@github.com/org/repo',
    'https:\\\\u:SEKRETSEKRET@github.com/org/repo',
    'https:/\t/u:SEKRETSEKRET@github.com/org/repo',
    'user:SEKRETSEKRET@github.com/org/repo',
    'ssh:u:SEKRETSEKRET@host.example/org/repo',
    'jo@corp.com:SEKRETSEKRET@github.com/org/repo',
    ':SEKRETSEKRET@github.com/org/repo',
    // With a '//', but no name the API reads as a repo: it went on as typed.
    'ftp://u:SEKRETSEKRET@github.com/org/repo',
    'git://u:a/SEKRETSEKRET@github.com/org/repo',
    '//u:SEKRETSEKRET@github.com/org/repo',
  ]
  const nothingStartedOrSaid = (...answers: supertest.Response[]) => {
    for (const res of answers) expect(res.text).not.toMatch(/sekretsekret/i)
    expect(temporal.starts).toHaveLength(0)
    expect(logged.join('\n')).not.toMatch(/sekretsekret/i)
  }

  it.each(NAMES)('%j, with a clean repo_url, with none, and in a daily list: 400, no run', async (name) => {
    const answers = [
      await single({ repo_name: name, repo_url: 'https://github.com/org/repo' }),
      await single({ repo_name: name }),
      await daily({ repos: [name] }),
    ]
    for (const res of answers) {
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/repo_name holds a user or password .*put it in repo_url only/)
    }
    // The refused entry still says which repo it is.
    expect(answers[2].body.data.runs[0].repo).toMatch(/^(github\.com|host\.example)\/org\/repo$/)
    nothingStartedOrSaid(...answers)
  })

  it('an scp name whose password holds an "@": no part of it is repeated', async () => {
    const res = await daily({ repos: ['u:PW@SEKRETSEKRET@host.example:o/r'] })
    expect(res.status).toBe(400)
    nothingStartedOrSaid(res)
  })

  it.each([
    ['ssh://git@github.com:22/o/r', 'investigate-single-ssh:__[redacted]@github.com:22_o_r-1797328800'],
    ['docker:repo/img@sha256:abc', 'investigate-single-docker:repo_img@sha256:abc-1797328800'],
  ])('started twice as %s: the 409 names the whole workflow id', async (name, id) => {
    const body = { repo_name: name, repo_url: 'https://github.com/o/r' }
    expect((await single(body)).body.data.workflowId).toBe(id)
    const second = await single(body)
    expect(second.status).toBe(409)
    expect(second.body.error).toContain(`is already running (${id})`)
  })

  it.each(['github.com:o/r', 'team:api', 'svc:api@v2', 'team@corp:api', '@scope/pkg@1.2'])('%j holds no password: started by its registered URL as before', async (name) => {
    registered[name] = 'https://github.com/o/plain'
    const res = await single({ repo_name: name })
    expect(res.status).toBe(202)
    expect(res.body.data.workflowId).toContain(name.replace(/\//g, '_'))
  })
})

// AUD-API-21: a daily answer names each repo as the caller did. A URL that
// does not parse (a raw '/' in the password), or whose '@' is past the point
// long names are cut at, kept its password there.
describe('a daily answer never repeats the password of a listed URL (AUD-API-21)', () => {
  it.each([
    'https://u:pw/SEKRETSEKRET@github.com/org/repo',
    'https://u:pw/SEKRETSEKRET@github.com/org/re%25po',
    'https://u:SEKRETSEKRET@github.com:99999/org/repo',
    `https://u:${'SEKRETSEKRET'.repeat(20)}@github.com:99999/org/repo`,
  ])('%s: rejected, in the error and in runs without the password', async (url) => {
    const res = await daily({ repos: [url] })
    expect(res.status).toBe(400)
    expect(res.body.data.runs[0]).toMatchObject({ repo: expect.stringMatching(/github\.com/), status: 'rejected' })
    expect(res.text).not.toMatch(/SEKRETSEKRET/)
    expect(logged.join('\n')).not.toMatch(/SEKRETSEKRET/)
  })

  it('a URL listed twice: duplicates_removed and the started run name it without the password', async () => {
    const url = 'https://u:SEKRETSEKRET@github.com/org/repo'
    const res = await daily({ repos: [url, url] })
    expect(res.status).toBe(202)
    expect(res.body.data.duplicates_removed).toHaveLength(1)
    expect(res.text).not.toMatch(/SEKRETSEKRET/)
  })

  it.each([
    'https://u:pw/SEKRETSEKRET@github.com/org/repo',
    'https://tok/SEKRETSEKRET@github.com/org/repo',
    'user:SEKRETSEKRET@github.com/org/repo',
    'u:SEKRETSEKRET@github.com:org/repo',
  ])('a refused name listed twice (%s): duplicates_removed names it without the password', async (name) => {
    const res = await daily({ repos: ['is-odd', name, name] })
    expect(res.status).toBe(202)
    expect(res.body.data.duplicates_removed).toEqual([res.body.data.runs[1].repo])
    expect(res.text).not.toMatch(/SEKRETSEKRET/)
  })
})

// AUD-API-14: a URL whose user or password part holds a raw '/', '?' or '#'
// reads as host + path with the secret in the path, so it went into the
// workflow id, the worker's repo_name and the 409 text.
describe('a start whose URL or name holds a credential the API cannot cut out is refused (AUD-API-14)', () => {
  const RAW = [
    'https://u:22/SEKRETSEKRET@github.com/org/repo',
    'https://tok/SEKRETSEKRET@github.com/org/repo',
    'https://u:p@ss/SEKRETSEKRET@github.com/org/repo',
    'https://u:/SEKRETSEKRET@github.com/org/repo',
    'https://u:PWPWPW//SEKRETSEKRET@github.com/org/repo',
    'https://user?SEKRETSEKRET@github.com/org/repo',
    'https://user#SEKRETSEKRET@github.com/org/repo',
    // AUD-API-16: the URL parser reads a '\\' in an http(s) URL as '/'.
    'https://PWPWPW\\SEKRETSEKRET@github.com/org/repo',
    // AUD-API-17: a raw '/' and then a '?' or '#' before the last '@'.
    'https://tok/SEKRETSEKRET?x=@github.com/org/repo',
    'https://tok/SEKRETSEKRET#x@github.com/org/repo',
    'https://tok/SEKRETSEKRET?x@github.com?ref=main',
    // A '\\' and then a '?': refused before AUD-API-16, and still.
    'https://tok\\SEKRETSEKRET?x@gitserver/org/repo',
    // Two '\\' read as '//'; a '//' in the query, which the userinfo cut takes for a URL.
    'https://tok\\\\SEKRETSEKRET@github.com/org/repo',
    'https://tok/SEKRETSEKRET?x//y@github.com/org/repo',
    'https://u:pw/a@SEKRETSEKRET?x//y@github.com/org/repo',
    // A '\\' right behind the scheme's '//': the parser skips it and reads host 'tok'.
    'https://\\tok\\\\SEKRETSEKRET@github.com/org/repo',
  ]
  const SECRET = /sekretsekret|pwpwpw/i
  const nothingStartedOrSaid = (...answers: supertest.Response[]) => {
    for (const res of answers) expect(res.text).not.toMatch(SECRET)
    expect(temporal.starts).toHaveLength(0)
    expect(logged.join('\n')).not.toMatch(SECRET)
  }

  it.each(RAW)('by repo_name %s: 400 that says to percent-encode, twice, no run, no secret in any answer', async (url) => {
    const first = await single({ repo_name: url })
    const second = await single({ repo_name: url })
    for (const res of [first, second]) {
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/^repo_name .*percent-encode/)
    }
    nothingStartedOrSaid(first, second)
  })

  it.each(RAW)('by a plain name with repo_url %s, or a row with that URL: 400 naming where the URL came from', async (url) => {
    const sent = await single({ repo_name: 'plain', repo_url: url })
    expect(sent.status).toBe(400)
    expect(sent.body.error).toMatch(/^repo_url .*percent-encode/)
    registered['old-row'] = url
    const row = await single({ repo_name: 'old-row' })
    expect(row.status).toBe(400)
    expect(row.body.error).toMatch(/^the URL registered for 'old-row' .*percent-encode/)
    nothingStartedOrSaid(sent, row)
  })

  it.each([
    'u:SEKRETSEKRET@host.example:o/r',
    'ssh://u:22/SEKRETSEKRET@host.example/o/r',
    'git://u:PWPWPW//SEKRETSEKRET@host.example/o/r',
  ])('a name that is not the URL (%s): 400, no run, the name is not repeated with its secret', async (name) => {
    const res = await single({ repo_name: name, repo_url: 'https://host.example/o/r' })
    expect(res.status).toBe(400)
    nothingStartedOrSaid(res)
  })

  it('in a /investigate/daily list: that entry is rejected without its secret, the others start', async () => {
    const mixed = await daily({ repos: ['is-odd', RAW[0], 'u:SEKRETSEKRET@host.example:o/r'] })
    expect(mixed.status).toBe(202)
    expect(mixed.body.data.runs.map((r: any) => r.status)).toEqual(['started', 'rejected', 'rejected'])
    expect(mixed.text).not.toMatch(SECRET)
    expect(temporal.starts).toHaveLength(1)
    const alone = await daily({ repos: [RAW[1]] })
    expect(alone.status).toBe(400)
    expect(alone.text).not.toMatch(SECRET)
    expect(alone.body.error).toMatch(/percent-encode/)
    expect(temporal.starts).toHaveLength(1)
  })

  it('an "@" in the last part of the path is no credential: started and named as before', async () => {
    const url = 'https://github.com/org/repo@v1'
    const first = await single({ repo_name: url })
    expect(first.status).toBe(202)
    expect(first.body.data.workflowId).toBe('investigate-single-github.com_org_repo@v1-1797328800')
    expect(temporal.starts[0].options.args[0]).toMatchObject({ repo_name: 'github.com~org~repo@v1', repo_url: url })
    at('2026-12-15T10:00:09Z')
    const second = await single({ repo_name: 'tagged', repo_url: url })
    expect(second.status).toBe(409)
    expect(second.body.error).toBe("an investigation of 'tagged' is already running (investigate-single-github.com_org_repo@v1-1797328800)")
  })

  it.each([
    ['https://github.com/org/repo@v1/', 'github.com_org_repo@v1'],
    ['https://bitbucket.example/scm/~jo@corp.com/repo.git', 'bitbucket.example_scm_~jo@corp.com_repo'],
    ['https://github.com/@org/repo', 'github.com_@org_repo'],
  ])('an "@" in the path behind a host that is read right (%s): started as before', async (url, idPart) => {
    const res = await single({ repo_name: url })
    expect(res.status).toBe(202)
    expect(res.body.data.workflowId).toBe(`investigate-single-${idPart}-1797328800`)
    expect((await single({ repo_name: 'by-name', repo_url: url })).status).toBe(409)
  })

  it('no path behind the real host: refused as well', async () => {
    const res = await single({ repo_name: 'https://u:22/SEKRETSEKRET@github.com' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/percent-encode/)
    nothingStartedOrSaid(res)
  })

  it('a percent-encoded password still starts, and is in no answer', async () => {
    const url = 'https://u:pa%2FSEKRETSEKRET@github.com/org/enc'
    const first = await single({ repo_name: url })
    expect(first.status).toBe(202)
    expect(first.body.data.workflowId).toBe('investigate-single-github.com_org_enc-1797328800')
    expect(first.text).not.toMatch(SECRET)
    expect(temporal.starts[0].options.args[0]).toMatchObject({ repo_name: 'github.com~org~enc', repo_url: url })
  })
})
