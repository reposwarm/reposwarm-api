// One run per repo (e2e run 3, R3-1): a start of a repo that already has a run
// going answers 409 however long after the first start it comes; once that run
// has closed, the next start works. The fake below keeps Temporal's own id
// rule: never two open workflows with one id (conflict policy FAIL), and a
// closed id may start again (reuse policy ALLOW_DUPLICATE). It throws the real
// @temporalio/client error classes, as the SDK does.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'fake-api-token-0123456789abcdef'
  process.env.LOG_LEVEL = 'silent'
  process.env.NODE_ENV = 'development'
  process.env.REPOSWARM_INSTALL_DIR = '/nonexistent/reposwarm-install-dir'
  return { AUTH_TOKEN: 'fake-api-token-0123456789abcdef' }
})

type Run = { id: string; runId: string; type: string; status: string; input: any; options: any }
const { mockSend, temporal } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  temporal: { runs: [] as Run[], starts: [] as any[] },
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
  const latest = (id: string) => [...temporal.runs].reverse().find(r => r.id === id)
  const open = (id: string) => temporal.runs.find(r => r.id === id && (r.status === 'RUNNING' || r.status === 'PAUSED'))
  let n = 0
  const workflow = {
    async start(type: string, options: any) {
      // A real start is one call to the server; let other requests interleave first.
      await new Promise(r => setTimeout(r, 1))
      temporal.starts.push({ type, options })
      const id = options.workflowId
      const conflict = options.workflowIdConflictPolicy ?? 'FAIL'
      const reuse = options.workflowIdReusePolicy ?? 'ALLOW_DUPLICATE'
      if (open(id) && conflict === 'FAIL') throw new real.WorkflowExecutionAlreadyStartedError('Workflow execution already started', id, type)
      const last = latest(id)
      if (last && !open(id) && (reuse === 'REJECT_DUPLICATE' || (reuse === 'ALLOW_DUPLICATE_FAILED_ONLY' && last.status === 'COMPLETED'))) {
        throw new real.WorkflowExecutionAlreadyStartedError('Workflow execution already started', id, type)
      }
      const run = { id, runId: `run-${++n}`, type, status: 'RUNNING', input: options.args?.[0], options }
      temporal.runs.push(run)
      return { workflowId: id, firstExecutionRunId: run.runId }
    },
    getHandle(id: string) {
      return {
        async describe() {
          const r = latest(id)
          if (!r) throw new real.WorkflowNotFoundError('workflow not found', id, undefined)
          return { workflowId: id, runId: r.runId, status: { name: r.status } }
        },
        async terminate() {
          const r = open(id)
          if (!r) throw new real.WorkflowNotFoundError('workflow execution already completed', id, undefined)
          r.status = 'TERMINATED'
        },
      }
    },
  }
  return { ...real, Connection: { connect: vi.fn().mockResolvedValue({}) }, Client: vi.fn().mockImplementation(function () { return { workflow } }) }
})
// Safety on a shared host: nothing here may signal or spawn a real process.
vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('execSync is stubbed in tests') }),
  execFileSync: vi.fn(() => { throw new Error('execFileSync is stubbed in tests') }),
  spawn: vi.fn(() => { throw new Error('spawn is stubbed in tests') }),
}))

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { logger } from '../../src/middleware/logger.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }

const single = (body: object) => request.post('/v1/investigate/single').set(AUTH).send(body)
const daily = (body: object = {}) => request.post('/v1/investigate/daily').set(AUTH).send(body)
const openRuns = (pred: (r: Run) => boolean = () => true) => temporal.runs.filter(r => r.status === 'RUNNING' && pred(r))
const close = (id: string, status: string) => { for (const r of temporal.runs) if (r.id === id && r.status === 'RUNNING') r.status = status }

function expectNoInternals(res: supertest.Response) {
  expect(res.text).not.toContain(AUTH_TOKEN)
  expect(res.text).not.toMatch(/\bat \S+ \(|\.js:\d+|\/app\/|node_modules|Workflow execution already started|WorkflowExecution/)
}

const REGISTERED = ['is-odd', 'is-even', 'a', 'b', 'c', 'a/b c', 'dots.and_underscores', 'ünï-cødé', 'repo-is-odd', 'x-1772959352']
let logged: string[] = []
beforeEach(() => {
  temporal.runs.length = 0
  temporal.starts.length = 0
  logged = []
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T10:00:00Z') })
  // The repo table: each name in REGISTERED, with URL https://github.com/o/<name>.
  const item = (name: string) => ({ repository_name: name, analysis_timestamp: 0, url: `https://github.com/o/${name}` })
  mockSend.mockImplementation(async (cmd: any) => {
    if (cmd._type === 'Get') return REGISTERED.includes(cmd.Key.repository_name) ? { Item: item(cmd.Key.repository_name) } : {}
    if (cmd._type === 'Scan') return { Items: REGISTERED.map(item) }
    return {}
  })
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('process.kill is stubbed in tests') })
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(JSON.stringify(args)) }) as any)
  }
})
afterEach(() => {
  expect(logged.join('\n')).not.toContain(AUTH_TOKEN)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('R3-1: one run per repo on /investigate/single', () => {
  it('a second start 29 s later answers 409 and starts nothing', async () => {
    const first = await single({ repo_name: 'is-odd' })
    expect(first.status).toBe(202)
    vi.setSystemTime(new Date('2026-12-15T10:00:29Z'))
    const second = await single({ repo_name: 'is-odd' })
    expect(second.status).toBe(409)
    expect(second.body).toEqual({
      error: `an investigation of 'is-odd' is already running (${first.body.data.workflowId})`,
      workflowId: first.body.data.workflowId,
      requestId: expect.any(String),
    })
    expectNoInternals(second)
    expect(openRuns()).toHaveLength(1)
  })

  it('a second start hours later, and with force, still answers 409', async () => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    vi.setSystemTime(new Date('2026-12-15T15:00:00Z'))
    expect((await single({ repo_name: 'is-odd' })).status).toBe(409)
    expect((await single({ repo_name: 'is-odd', force: true })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('ten starts at once: one 202, nine 409, one run', async () => {
    const answers = await Promise.all(Array.from({ length: 10 }, () => single({ repo_name: 'is-odd' })))
    expect(answers.map(a => a.status).sort()).toEqual([202, ...Array(9).fill(409)])
    expect(openRuns()).toHaveLength(1)
  })

  it.each(['COMPLETED', 'FAILED', 'TERMINATED', 'TIMED_OUT', 'CANCELLED'])('after the run closed as %s the next start answers 202', async (status) => {
    const first = await single({ repo_name: 'is-odd' })
    close(first.body.data.workflowId, status)
    vi.setSystemTime(new Date('2026-12-15T10:00:00.500Z'))
    const again = await single({ repo_name: 'is-odd' })
    expect(again.status).toBe(202)
    expect(again.body.data.workflowId).toBe(first.body.data.workflowId)
    expect(again.body.data.runId).not.toBe(first.body.data.runId)
    expect(openRuns()).toHaveLength(1)
  })

  it('terminate through the API, then start (the CLI --replace order): 202', async () => {
    const first = await single({ repo_name: 'is-odd' })
    const term = await request.post(`/v1/workflows/${encodeURIComponent(first.body.data.workflowId)}/terminate`).set(AUTH).send({})
    expect(term.status).toBe(200)
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect(openRuns()).toHaveLength(1)
  })

  it('the id is stable per repo, the UI and CLI parsers read the repo back, and the start asks Temporal for FAIL / ALLOW_DUPLICATE', async () => {
    const res = await single({ repo_name: 'is-odd' })
    expect(res.body.data.workflowId).toBe('investigate-single-is-odd-0000000000')
    expect(res.body.data.runId).toMatch(/^run-\d+$/)
    // reposwarm-ui src/app/workflows/page.tsx
    expect(res.body.data.workflowId.match(/^investigate-single-(.+)-\d+$/)?.[1]).toBe('is-odd')
    // reposwarm-ui workflows/[id] and errors pages; reposwarm-cli repoName (more than 8 digits)
    expect(res.body.data.workflowId.replace('investigate-single-', '').replace(/-\d{9,}$/, '')).toBe('is-odd')
    expect(temporal.starts[0].options).toMatchObject({ workflowIdConflictPolicy: 'FAIL', workflowIdReusePolicy: 'ALLOW_DUPLICATE' })
  })

  it('force keeps its meaning: it goes to the worker as force=true on the one run', async () => {
    const res = await single({ repo_name: 'is-odd', force: true })
    expect(res.status).toBe(202)
    expect(openRuns()[0].input.force).toBe(true)
  })

  it('two different repos run side by side', async () => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect((await single({ repo_name: 'is-even' })).status).toBe(202)
    expect(openRuns()).toHaveLength(2)
  })

  it('names that differ only by case: one repo on a case-insensitive host, one run', async () => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    const res = await single({ repo_name: 'Is-Odd', repo_url: 'https://GitHub.com/O/Is-Odd' })
    expect(res.status).toBe(409)
    expect(res.body.workflowId).toBe('investigate-single-is-odd-0000000000')
    expect(openRuns()).toHaveLength(1)
  })

  it('surrounding spaces are trimmed: " is-odd " is is-odd', async () => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    expect((await single({ repo_name: '  is-odd  ' })).status).toBe(409)
  })

  it.each(['a/b c', 'dots.and_underscores', 'ünï-cødé', 'repo-is-odd', 'x-1772959352'])('odd name %j: one run, second start 409', async (name) => {
    const first = await single({ repo_name: name })
    expect(first.status).toBe(202)
    expect(first.body.data.workflowId).toBe(`investigate-single-${name}-0000000000`)
    expect((await single({ repo_name: name })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  // Found by a blind adversarial pass: other spellings of one repo.
  it.each([
    ['its URL', { repo_name: 'https://github.com/o/is-odd' }],
    ['its URL with a trailing /', { repo_name: 'https://github.com/o/is-odd/' }],
    ['its URL with .git', { repo_name: 'https://github.com/o/is-odd.git' }],
    ['its URL over http, upper case host', { repo_name: 'http://GITHUB.COM/o/is-odd' }],
    ['another name with its repo_url', { repo_name: 'is-odd\u200b', repo_url: 'https://github.com/o/is-odd' }],
    ['another name with its repoUrl', { repoName: 'my-copy', repoUrl: 'https://github.com/o/is-odd.git/' }],
  ])('is-odd running, then %s: 409, one run', async (_label, body) => {
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
    const res = await single(body)
    expect(res.status).toBe(409)
    expect(res.body.workflowId).toBe('investigate-single-is-odd-0000000000')
    expect(openRuns()).toHaveLength(1)
  })

  it('an unregistered repo by two Unicode spellings of one name and one URL: one run', async () => {
    const url = 'https://github.com/x/café'
    expect((await single({ repo_name: 'cafe\u0301', repo_url: url })).status).toBe(202)
    expect((await single({ repo_name: 'caf\u00e9', repoUrl: url + '.git' })).status).toBe(409)
    expect(openRuns()).toHaveLength(1)
  })

  it('an unregistered repo by URL: the id is keyed on the URL', async () => {
    const res = await single({ repo_name: 'https://github.com/x/new-repo.git' })
    expect(res.body.data.workflowId).toBe('investigate-single-github.com/x/new-repo-0000000000')
    expect((await single({ repo_name: 'https://github.com/x/new-repo' })).status).toBe(409)
  })

  it('a daily batch child of the repo is running: 409 naming the child, nothing started', async () => {
    temporal.runs.push({ id: 'investigate-single-repo-is-odd', runId: 'c1', type: 'InvestigateSingleRepoWorkflow', status: 'RUNNING', input: {}, options: {} })
    const res = await single({ repo_name: 'is-odd' })
    expect(res.status).toBe(409)
    expect(res.body.workflowId).toBe('investigate-single-repo-is-odd')
    expect(temporal.starts).toHaveLength(0)
  })

  it('a closed daily batch child does not block', async () => {
    temporal.runs.push({ id: 'investigate-single-repo-is-odd', runId: 'c1', type: 'InvestigateSingleRepoWorkflow', status: 'COMPLETED', input: {}, options: {} })
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it('the daily batch loop running (no child of this repo yet) does not block a single run', async () => {
    expect((await daily()).status).toBe(202)
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })

  it('an old closed run under the timestamp id does not block the new id', async () => {
    // Runs started before this change keep their ids; they are not the new id.
    temporal.runs.push({ id: 'investigate-single-is-odd-1765792800', runId: 'old', type: 'InvestigateSingleRepoWorkflow', status: 'COMPLETED', input: {}, options: {} })
    expect((await single({ repo_name: 'is-odd' })).status).toBe(202)
  })
})

describe('R3-1: one batch loop on /investigate/daily', () => {
  it('a second batch start 29 s later answers 409', async () => {
    const first = await daily()
    expect(first.status).toBe(202)
    expect(first.body.data.workflowId).toBe('investigate-daily')
    vi.setSystemTime(new Date('2026-12-15T10:00:29Z'))
    const second = await daily({ force: true })
    expect(second.status).toBe(409)
    expect(second.body.error).toBe('a daily investigation is already running (investigate-daily)')
    expectNoInternals(second)
    expect(openRuns(r => r.type === 'InvestigateReposWorkflow')).toHaveLength(1)
  })

  it('after the batch loop was terminated a new one starts', async () => {
    await daily()
    close('investigate-daily', 'TERMINATED')
    expect((await daily()).status).toBe(202)
  })
})

describe('R3-1: /investigate/daily with a repos list', () => {
  it('some repos already running: 202, the others start, the running ones are named', async () => {
    expect((await single({ repo_name: 'a' })).status).toBe(202)
    vi.setSystemTime(new Date('2026-12-15T10:05:00Z'))
    const res = await daily({ repos: ['a', 'b', 'c'] })
    expect(res.status).toBe(202)
    expect(res.body.data.started).toBe(2)
    expect(res.body.data.runs.map((r: any) => [r.repo, r.status])).toEqual([['a', 'already_running'], ['b', 'started'], ['c', 'started']])
    expect(openRuns()).toHaveLength(3)
  })

  it('every repo already running: 409, nothing new', async () => {
    await daily({ repos: ['a', 'b'] })
    vi.setSystemTime(new Date('2026-12-15T10:05:00Z'))
    const res = await daily({ repos: ['a', 'b'] })
    expect(res.status).toBe(409)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['already_running', 'already_running'])
    expect(openRuns()).toHaveLength(2)
  })

  it('a repo listed by name and by URL starts once', async () => {
    const res = await daily({ repos: ['a', 'https://github.com/o/a', 'https://github.com/o/a.git'] })
    expect(res.status).toBe(202)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['started', 'already_running', 'already_running'])
    expect(openRuns()).toHaveLength(1)
  })

  it('a repo listed twice starts once', async () => {
    const res = await daily({ repos: ['a', 'a', ' a '] })
    expect(res.body.data.started).toBe(1)
    expect(openRuns()).toHaveLength(1)
  })

  it('a list and a single of the same repo at once: one run', async () => {
    const answers = await Promise.all([daily({ repos: ['a'] }), single({ repo_name: 'a' })])
    expect(answers.map(a => a.status).sort()).toEqual([202, 409])
    expect(openRuns()).toHaveLength(1)
  })
})
