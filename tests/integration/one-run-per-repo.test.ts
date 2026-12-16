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
  return { AUTH_TOKEN: 'fake-api-token-0123456789abcdef' }
})

type Run = { id: string; runId: string; type: string; status: string; input: any; startTime: string; visible: boolean; reason?: string }
const { mockSend, temporal } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  temporal: {
    runs: [] as Run[], starts: [] as any[],
    // Visibility lag: while > 0, each list call answers as if nothing were open (and counts down).
    blindLists: 0,
    // Called inside every start, before it lands: lets a test move the clock between racers.
    onStart: undefined as undefined | (() => void),
    // Payload form in history: shorthand JSON value, or { metadata, data: base64 }.
    base64Payloads: false,
    // A server without workflow pause refuses ExecutionStatus='Paused'.
    pausedListRefused: false,
    // Each terminate fails this many times before it works.
    terminateFailures: 0,
    // Runs whose history read answers 404.
    noHistory: new Set<string>(),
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
  let n = 0
  const workflow = {
    async start(type: string, options: any) {
      await new Promise(r => setTimeout(r, 1)) // one server call: let other requests interleave
      temporal.onStart?.()
      temporal.starts.push({ type, options })
      const id = options.workflowId
      if (temporal.runs.some(r => r.id === id && isOpen(r))) throw new real.WorkflowExecutionAlreadyStartedError('Workflow execution already started', id, type)
      const run: Run = { id, runId: `run-${String(++n).padStart(6, '0')}`, type, status: 'RUNNING', input: options.args?.[0], startTime: new Date().toISOString(), visible: true }
      temporal.runs.push(run)
      return { workflowId: id, firstExecutionRunId: run.runId }
    },
    getHandle(id: string, runId?: string) {
      const find = () => runId ? temporal.runs.find(r => r.id === id && r.runId === runId) : [...temporal.runs].reverse().find(r => r.id === id)
      return {
        async describe() {
          const r = find()
          if (!r) throw new real.WorkflowNotFoundError('workflow not found', id, runId)
          return { workflowId: id, runId: r.runId, status: { name: r.status }, startTime: new Date(r.startTime) }
        },
        async terminate(reason: string) {
          const r = runId ? find() : temporal.runs.find(x => x.id === id && isOpen(x))
          if (!r || !(isOpen(r) || r.status === 'PAUSED')) throw new real.WorkflowNotFoundError('workflow execution already completed', id, runId)
          if (temporal.terminateFailures > 0) { temporal.terminateFailures--; throw new real.ServiceError('terminate failed: fake detail at /app/x.js:1') }
          r.status = 'TERMINATED'
          r.reason = reason
        },
      }
    },
  }
  return { ...real, Connection: { connect: vi.fn().mockResolvedValue({}) }, Client: vi.fn().mockImplementation(function () { return { workflow } }) }
})
vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('execSync is stubbed in tests') }),
  execFileSync: vi.fn(() => { throw new Error('execFileSync is stubbed in tests') }),
  spawn: vi.fn(() => { throw new Error('spawn is stubbed in tests') }),
}))

// Temporal's HTTP API: the open-run list (visibility) and history.
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
const queries: string[] = []
vi.stubGlobal('fetch', vi.fn(async (raw: string) => {
  const url = new URL(raw)
  const path = decodeURIComponent(url.pathname)
  if (/\/workflows$/.test(path)) {
    const query = url.searchParams.get('query') || ''
    queries.push(query)
    const type = /WorkflowType='([^']+)'/.exec(query)?.[1]
    const status = /ExecutionStatus='(\w+)'/.exec(query)?.[1]?.toUpperCase()
    if (status === 'RUNNING' && temporal.blindLists > 0) { temporal.blindLists--; return json({ executions: [] }) }
    if (status === 'PAUSED' && temporal.blindLists > 0) return json({ executions: [] })
    if (status === 'PAUSED' && temporal.pausedListRefused) return { ok: false, status: 400, text: async () => 'invalid ExecutionStatus', json: async () => ({}) }
    const open = temporal.runs.filter(r => r.status === status && r.visible && r.type === type)
    return json({ executions: open.map(r => ({ execution: { workflowId: r.id, runId: r.runId }, type: { name: r.type }, status: 'WORKFLOW_EXECUTION_STATUS_RUNNING', startTime: r.startTime })) })
  }
  const hist = /\/workflows\/(.+)\/history$/.exec(path)
  if (hist) {
    const runId = url.searchParams.get('execution.runId')
    const r = temporal.runs.find(x => x.id === hist[1] && (!runId || x.runId === runId))
    if (!r || temporal.noHistory.has(r.runId)) return { ok: false, status: 404, text: async () => '{"code":5,"message":"not found"}', json: async () => ({}) }
    const payload = temporal.base64Payloads
      ? { metadata: { encoding: Buffer.from('json/plain').toString('base64') }, data: Buffer.from(JSON.stringify(r.input)).toString('base64') }
      : r.input
    return json({ history: { events: [{ eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', workflowExecutionStartedEventAttributes: { input: { payloads: [payload] } } }] } })
  }
  return { ok: false, status: 404, text: async () => 'no route', json: async () => ({}) }
}))

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { logger } from '../../src/middleware/logger.js'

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
  temporal.blindLists = 0
  temporal.onStart = undefined
  temporal.base64Payloads = false
  temporal.pausedListRefused = false
  temporal.terminateFailures = 0
  temporal.noHistory.clear()
  queries.length = 0
  registered = Object.fromEntries(['is-odd', 'is-even', 'a', 'b', 'c', 'a/b c', 'ünï-cødé', 'repo-is-odd', 'x-1772959352'].map(n => [n, `https://github.com/o/${n}`]))
  logged = []
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T10:00:00Z') })
  mockSend.mockImplementation(async (cmd: any) => {
    if (cmd._type === 'Get') { const n = cmd.Key.repository_name; return registered[n] ? { Item: { repository_name: n, analysis_timestamp: 0, url: registered[n] } } : {} }
    if (cmd._type === 'Scan') return { Items: Object.entries(registered).map(([n, url]) => ({ repository_name: n, analysis_timestamp: 0, url })) }
    return {}
  })
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('process.kill is stubbed in tests') })
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(JSON.stringify(args)) }) as any)
  }
})
afterEach(() => {
  expect(logged.join('\n')).not.toContain(AUTH_TOKEN)
  // Only = and AND on WorkflowType / ExecutionStatus (works on SQL and ES visibility).
  for (const q of queries) expect(q).toMatch(/^WorkflowType='\w+' AND ExecutionStatus='(Running|Paused)'$/)
  vi.useRealTimers()
  vi.restoreAllMocks()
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

  it('race in different seconds, neither saw the other in the first look: the older wins, the newer ends itself', async () => {
    temporal.blindLists = 2 // both first looks see nothing
    let second = 0
    temporal.onStart = () => at(`2026-12-15T10:00:0${++second}Z`) // the racers start in different seconds
    const [a, b] = await Promise.all([single({ repo_name: 'is-odd' }), single({ repo_name: 'https://github.com/o/is-odd.git' })])
    expect(temporal.starts).toHaveLength(2)
    expect(temporal.starts[0].options.workflowId).not.toBe(temporal.starts[1].options.workflowId)
    const winner = [a, b].find(x => x.status === 202)!
    const loser = [a, b].find(x => x.status === 409)!
    expect(winner).toBeDefined()
    expect(loser).toBeDefined()
    const [oldest, newest] = [...temporal.runs].sort((x, y) => x.startTime.localeCompare(y.startTime))
    expect(winner.body.data.runId).toBe(oldest.runId)
    expect(loser.body).toMatchObject({ workflowId: oldest.id, runId: oldest.runId })
    expect(newest.status).toBe('TERMINATED')
    expect(newest.reason).toBe(`Duplicate start: ${oldest.id} (run ${oldest.runId}) of the same repository is already running`)
    expect(openRuns()).toHaveLength(1)
  })

  it('a racer whose second look also misses the older run keeps running (the documented visibility window)', async () => {
    temporal.blindLists = 4
    let second = 0
    temporal.onStart = () => at(`2026-12-15T10:00:0${++second}Z`)
    const answers = await Promise.all([single({ repo_name: 'is-odd' }), single({ repo_name: 'https://github.com/o/is-odd' })])
    expect(answers.map(a => a.status)).toEqual([202, 202])
    expect(openRuns()).toHaveLength(2)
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

  it('losing the race with a terminate that keeps failing: 500 with no detail, and the log names both runs', async () => {
    external('investigate-single-repo-is-odd', { repo_name: 'is-odd', repo_url: 'https://github.com/o/is-odd' })
    temporal.blindLists = 1
    temporal.terminateFailures = 3
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'Internal server error', requestId: expect.any(String) })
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

  it('"?" and "#" do not reach the id', async () => {
    registered['a?b#c'] = 'https://github.com/o/abc'
    const res = await single({ repo_name: 'a?b#c' })
    expect(res.body.data.workflowId).toBe('investigate-single-a_b_c-1797328800')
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

  it('a batch start whose first look missed an open loop ends itself on the second look', async () => {
    temporal.blindLists = 2 // the first loop's own two looks see nothing
    const first = await daily()
    expect(first.status).toBe(202)
    at('2026-12-15T10:00:01Z')
    temporal.blindLists = 1 // the second start's first look misses the first loop (visibility lag)
    const second = await daily()
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ workflowId: first.body.data.workflowId, runId: first.body.data.runId })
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
