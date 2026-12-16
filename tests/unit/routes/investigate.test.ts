/**
 * Tests for POST /investigate/single — camelCase + snake_case parameter support.
 *
 * RED-GREEN-REFACTOR cycle:
 *   RED   — Tests written with camelCase params (repoName, repoUrl, chunkSize)
 *            that currently FAIL because the route only accepts snake_case.
 *   GREEN — Route updated to accept both formats via fallback resolution.
 *   REFACTOR — Extract parameter normalization helper if needed.
 *
 * Bug: reposwarm/reposwarm#27 (discussion)
 *   The UI sends camelCase (repoName, repoUrl, chunkSize) but the API
 *   only accepts snake_case (repo_name, repo_url, chunk_size).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import express from 'express'

// ── env setup must happen BEFORE module imports (vitest hoisting) ─────────────
process.env.LOG_LEVEL = 'silent'
process.env.API_BEARER_TOKEN = 'test-token'

// ── hoist mock references ────────────────────────────────────────────────────
const { mockStartWorkflow, mockGetRepo, mockListRepos } = vi.hoisted(() => ({
  mockStartWorkflow: vi.fn(),
  mockGetRepo: vi.fn(),
  mockListRepos: vi.fn(async () => [] as { name: string; url: string }[]),
}))

// ── mock temporal (no real Temporal server) ──────────────────────────────────
vi.mock('../../../src/services/temporal.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), // the real error classes; only the calls are stubbed
  startWorkflow: mockStartWorkflow,
  listOpenRuns: vi.fn().mockResolvedValue([]), describeRun: vi.fn().mockResolvedValue({ status: 'COMPLETED', startTime: '2026-12-15T10:00:00.000Z' }),
}))

// ── mock dynamodb ────────────────────────────────────────────────────────────
// ── the worker's .env decides its provider; never read this host's real one ──
const { mockWorkerEnv } = vi.hoisted(() => ({ mockWorkerEnv: vi.fn(() => ({}) as Record<string, string>) }))
vi.mock('../../../src/utils/inference.js', () => ({ readWorkerEnv: mockWorkerEnv }))

vi.mock('../../../src/services/dynamodb.js', () => ({
  // the start lease: always free in these tests
  takeLease: vi.fn().mockResolvedValue({}), holdLease: vi.fn().mockResolvedValue(true), endLease: vi.fn().mockResolvedValue(undefined), startLease: { usable: true }, tableErrorKind: () => 'other' as const,
  getRepo: mockGetRepo,
  listRepos: mockListRepos,
  putRepo: vi.fn(),
  updateRepo: vi.fn(),
  deleteRepo: vi.fn(),
  getApiTokenByHash: vi.fn().mockResolvedValue(null),
}))

// ── AWS SDK stubs ────────────────────────────────────────────────────────────
vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: vi.fn().mockImplementation(function () { return {} }),
}))

vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: vi.fn().mockReturnValue({ send: vi.fn() }) },
  ScanCommand: vi.fn(),
  GetCommand: vi.fn(),
  PutCommand: vi.fn(),
  DeleteCommand: vi.fn(),
  UpdateCommand: vi.fn(),
}))

vi.mock('@aws-sdk/client-codecommit', () => ({
  CodeCommitClient: vi.fn().mockImplementation(function () { return { send: vi.fn() } }),
  ListRepositoriesCommand: vi.fn(),
  BatchGetRepositoriesCommand: vi.fn(),
}))

vi.mock('@temporalio/client', () => ({
  Connection: { connect: vi.fn().mockResolvedValue({}) },
  Client: vi.fn().mockImplementation(function () { return { withDeadline: (_d: unknown, fn: () => unknown) => fn(),
    workflow: {
      start: vi.fn().mockResolvedValue({ workflowId: 'wf-1' }),
      getHandle: vi.fn().mockReturnValue({ terminate: vi.fn() }),
    },
  } }),
}))

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: vi.fn().mockReturnValue({
      verify: vi.fn().mockRejectedValue(new Error('Invalid token')),
    }),
  },
}))

// ── import the router AFTER all mocks ────────────────────────────────────────
import investigateRouter from '../../../src/routes/investigate.js'

// ── helpers ──────────────────────────────────────────────────────────────────

/** Builds a minimal Express app that mounts the investigate router. */
function buildApp() {
  const app = express()
  app.use(express.json())
  // Mount without auth for unit testing the route logic
  app.use(investigateRouter)
  return app
}

// ── test suite ───────────────────────────────────────────────────────────────

describe('POST /investigate/single — camelCase + snake_case parameter support', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartWorkflow.mockResolvedValue({ workflowId: 'test-wf-1' })
    mockGetRepo.mockResolvedValue({ name: 'my-repo', url: 'https://github.com/org/my-repo' })
  })

  // ── snake_case (existing behavior) ─────────────────────────────────────────

  describe('snake_case parameters (existing)', () => {
    it('accepts repo_name (snake_case) and returns 202', async () => {
      const res = await request(buildApp())
        .post('/investigate/single')
        .send({ repo_name: 'my-repo' })

      expect(res.status).toBe(202)
      expect(res.body.data).toHaveProperty('workflowId')
      expect(res.body.data.status).toBe('started')
    })

    it('accepts repo_name + repo_url + chunk_size (all snake_case)', async () => {
      const res = await request(buildApp())
        .post('/investigate/single')
        .send({
          repo_name: 'my-repo',
          repo_url: 'https://github.com/org/my-repo',
          chunk_size: 20,
        })

      expect(res.status).toBe(202)
      // Verify the workflow was started with the correct params
      expect(mockStartWorkflow).toHaveBeenCalledWith(
        'InvestigateSingleRepoWorkflow',
        expect.any(String),
        [
          expect.objectContaining({
            repo_name: 'my-repo',
            repo_url: 'https://github.com/org/my-repo',
          }),
        ]
      )
      // A single-repo run has no use for chunk_size: not forwarded, but named.
      expect(mockStartWorkflow.mock.calls[0][2][0]).not.toHaveProperty('chunk_size')
      expect(res.body.data.ignored).toEqual(['chunk_size'])
    })

    it('sends no model override when no model is given (the worker uses its own)', async () => {
      await request(buildApp()).post('/investigate/single').send({ repo_name: 'my-repo' })

      const payload = mockStartWorkflow.mock.calls[0][2][0]
      expect(payload).not.toHaveProperty('config_overrides')
      expect(payload).not.toHaveProperty('model')
    })

    it('sends the chosen model as config_overrides.claude_model', async () => {
      await request(buildApp()).post('/investigate/single').send({ repo_name: 'my-repo', model: 'claude-opus-5-5' })

      expect(mockStartWorkflow.mock.calls[0][2][0]).toEqual({
        repo_name: 'my-repo',
        repo_url: 'https://github.com/org/my-repo',
        force: false,
        config_overrides: { claude_model: 'claude-opus-5-5' },
      })
    })
  })

  describe('bad input gets a 400, not a failed run', () => {
    it.each([
      [{ repo_name: 'my-repo', model: 42 }, /model must be/],
      [{ repo_name: 'my-repo', force: 'maybe' }, /force must be true or false/],
      [{ repo_name: '   ' }, /repo_name must not be blank/],
      [{ repo_name: 42 }, /repo_name must be a string/],
      [{ repo_name: 'x'.repeat(501) }, /at most 500/],
      [{ repo_name: 'my-repo', max_tokens: 50 }, /max_tokens must be/],
      [{ repo_name: 'my-repo', repo_url: 'git@github.com:org/my-repo.git' }, /http:\/\/ or https:\/\//],
    ])('%j', async (body, error) => {
      const res = await request(buildApp()).post('/investigate/single').send(body)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(error)
      expect(mockStartWorkflow).not.toHaveBeenCalled()
    })

    it('an unregistered repo without repo_url', async () => {
      mockGetRepo.mockResolvedValue(null)
      const res = await request(buildApp()).post('/investigate/single').send({ repo_name: 'nope' })
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/repo_url is required/)
      expect(mockStartWorkflow).not.toHaveBeenCalled()
    })
  })

  // ── camelCase (bug fix — these should FAIL before the fix) ─────────────────

  describe('camelCase parameters (bug fix)', () => {
    it('accepts repoName (camelCase) and returns 202', async () => {
      const res = await request(buildApp())
        .post('/investigate/single')
        .send({ repoName: 'my-repo' })

      // Before fix: returns 400 with "repo_name is required"
      // After fix: returns 202
      expect(res.status).toBe(202)
      expect(res.body.data).toHaveProperty('workflowId')
      expect(res.body.data.status).toBe('started')
    })

    it('accepts repoName + repoUrl + chunkSize (all camelCase)', async () => {
      const res = await request(buildApp())
        .post('/investigate/single')
        .send({
          repoName: 'my-repo',
          repoUrl: 'https://github.com/org/my-repo',
          chunkSize: 20,
        })

      expect(res.status).toBe(202)
      // Verify the workflow was started with the correct params (snake_case to Temporal)
      expect(mockStartWorkflow).toHaveBeenCalledWith(
        'InvestigateSingleRepoWorkflow',
        expect.any(String),
        [
          expect.objectContaining({
            repo_name: 'my-repo',
            repo_url: 'https://github.com/org/my-repo',
          }),
        ]
      )
    })

    it('prefers snake_case when both formats are provided', async () => {
      const res = await request(buildApp())
        .post('/investigate/single')
        .send({
          repo_name: 'snake-repo',
          repoName: 'camel-repo',
          repo_url: 'https://github.com/org/snake-repo',
          repoUrl: 'https://github.com/org/camel-repo',
        })

      expect(res.status).toBe(202)
      // snake_case should take priority
      expect(mockStartWorkflow).toHaveBeenCalledWith(
        'InvestigateSingleRepoWorkflow',
        expect.any(String),
        [
          expect.objectContaining({
            repo_name: 'snake-repo',
            repo_url: 'https://github.com/org/snake-repo',
          }),
        ]
      )
    })
  })

  // ── missing repo name ──────────────────────────────────────────────────────

  describe('missing repo name', () => {
    it('returns 400 when neither repo_name nor repoName is provided', async () => {
      const res = await request(buildApp())
        .post('/investigate/single')
        .send({ repo_url: 'https://github.com/org/my-repo' })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('repo_name is required')
    })

    it('returns 400 when body is empty', async () => {
      const res = await request(buildApp())
        .post('/investigate/single')
        .send({})

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('repo_name is required')
    })
  })

  // ── workflow dedup ─────────────────────────────────────────────────────────

  describe('workflow dedup', () => {
    it('returns 409 when workflow already exists', async () => {
      mockStartWorkflow.mockRejectedValue(
        Object.assign(new Error('workflow already exists'), { code: 6 })
      )

      const res = await request(buildApp())
        .post('/investigate/single')
        .send({ repo_name: 'my-repo' })

      expect(res.status).toBe(409)
      expect(res.body.error).toMatch(/already running/)
    })
  })
})

// ── POST /investigate/daily — camelCase parameter support ────────────────────

describe('POST /investigate/daily — camelCase + snake_case parameter support', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartWorkflow.mockResolvedValue({ workflowId: 'test-wf-daily' })
  })

  it('accepts snake_case parameters (existing behavior)', async () => {
    const res = await request(buildApp())
      .post('/investigate/daily')
      .send({ sleep_hours: 12, chunk_size: 5, force: true })

    expect(res.status).toBe(202)
    expect(res.body.data.status).toBe('started')
    expect(mockStartWorkflow).toHaveBeenCalledWith(
      'InvestigateReposWorkflow',
      expect.any(String),
      [
        expect.objectContaining({
          sleep_hours: 12,
          chunk_size: 5,
          force: true,
        }),
      ]
    )
  })

  it('accepts camelCase parameters (sleepHours, chunkSize)', async () => {
    const res = await request(buildApp())
      .post('/investigate/daily')
      .send({ sleepHours: 12, chunkSize: 5, force: true })

    expect(res.status).toBe(202)
    expect(mockStartWorkflow).toHaveBeenCalledWith(
      'InvestigateReposWorkflow',
      expect.any(String),
      [
        expect.objectContaining({
          sleep_hours: 12,
          chunk_size: 5,
          force: true,
        }),
      ]
    )
  })

  it('accepts camelCase maxTokens', async () => {
    const res = await request(buildApp())
      .post('/investigate/daily')
      .send({ maxTokens: 4096, model: 'claude-opus-5-5' })

    expect(res.status).toBe(202)
    expect(mockStartWorkflow).toHaveBeenCalledWith(
      'InvestigateReposWorkflow',
      expect.any(String),
      [
        expect.objectContaining({
          claude_model: 'claude-opus-5-5',
          max_tokens: 4096,
        }),
      ]
    )
  })

  it.each([
    [{ chunk_size: 0 }, /chunk_size must be an integer from 1 to 20/],
    [{ chunkSize: 21 }, /chunk_size must be/],
    [{ sleep_hours: 0.01 }, /sleep_hours must be a number from 0.1 to 168/],
    [{ max_tokens: 50000 }, /max_tokens must be an integer from 100 to 21000/],
    [{ model: 7 }, /model must be/],
    [{ force: 2 }, /force must be true or false/],
    [{ repos: 'a' }, /repos must be a list/],
    [{ repos: ['a', ' '] }, /repos\[1\]: must not be blank/],
    [{ repos: ['a', 7] }, /repos\[1\]: must be a string/],
    [{ repos: Array.from({ length: 51 }, (_, i) => `r${i}`) }, /at most 50/],
  ])('returns 400 for %j', async (body, error) => {
    const res = await request(buildApp()).post('/investigate/daily').send(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(error)
    expect(mockStartWorkflow).not.toHaveBeenCalled()
  })

  it('still takes numeric strings, as before', async () => {
    const res = await request(buildApp()).post('/investigate/daily').send({ sleep_hours: '12', chunk_size: '5' })
    expect(res.status).toBe(202)
    expect(mockStartWorkflow.mock.calls[0][2][0]).toMatchObject({ sleep_hours: 12, chunk_size: 5 })
  })
})

// ── M1: released callers send stale or Bedrock-shaped defaults ──────────────

describe('model from released callers never turns a working run into a failed one', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartWorkflow.mockResolvedValue('wf')
    // one URL per name: two names with one URL are one repo (one run)
    mockGetRepo.mockImplementation(async (name: string) => ({ name, url: `https://github.com/org/${name}` }))
  })

  const single = async (model: string) => {
    const res = await request(buildApp()).post('/investigate/single').send({ repo_name: 'my-repo', model, chunk_size: 10 })
    return { res, payload: mockStartWorkflow.mock.calls[0]?.[2][0] }
  }

  // The tester's caller-default table: never a choice, on every provider.
  const workers: [string, Record<string, string>][] = [
    ['Claude API', { ANTHROPIC_API_KEY: 'k' }],
    ['Bedrock eu-west-1', { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'eu-west-1' }],
    ['LiteLLM', { ANTHROPIC_BASE_URL: 'http://proxy:4000' }],
    ['unknown', {}],
  ]
  for (const [worker, env] of workers) {
    it(`CLI v1.3.186 / UI default us.anthropic.claude-sonnet-4-6 on ${worker}: no override, warned`, async () => {
      mockWorkerEnv.mockReturnValue(env)
      const { res, payload } = await single('us.anthropic.claude-sonnet-4-6')
      expect(res.status).toBe(202)
      expect(payload).not.toHaveProperty('config_overrides')
      expect(res.body.data.warnings[0]).toMatch(/built-in default.*worker's own model.*ANTHROPIC_MODEL/)
    })

    it(`UI custom trigger fan-out with the default on ${worker}: no override on any run`, async () => {
      mockWorkerEnv.mockReturnValue(env)
      const res = await request(buildApp()).post('/investigate/daily')
        .send({ repos: ['a', 'b'], model: 'us.anthropic.claude-sonnet-4-6', chunkSize: 10 })
      expect(res.status).toBe(202)
      expect(mockStartWorkflow).toHaveBeenCalledTimes(2)
      for (const call of mockStartWorkflow.mock.calls) expect(call[2][0]).not.toHaveProperty('config_overrides')
      expect(res.body.data.warnings).toHaveLength(1)
    })
  }

  it.each([['unknown', {}], ['LiteLLM', { ANTHROPIC_BASE_URL: 'http://proxy:4000' }]])(
    'CLI v1.3.187 default claude-sonnet-5-5 on %s: no override, warned', async (_w, env) => {
      mockWorkerEnv.mockReturnValue(env as Record<string, string>)
      const { res, payload } = await single('claude-sonnet-5-5')
      expect(payload).not.toHaveProperty('config_overrides')
      expect(res.body.data.warnings[0]).toMatch(/built-in default/)
    })

  it.each([['Claude API', { ANTHROPIC_API_KEY: 'k' }], ['Bedrock', { CLAUDE_CODE_USE_BEDROCK: '1' }]])(
    'claude-sonnet-5-5 on %s is a real choice: sent', async (_w, env) => {
      mockWorkerEnv.mockReturnValue(env as Record<string, string>)
      const { res, payload } = await single('claude-sonnet-5-5')
      expect(payload.config_overrides).toEqual({ claude_model: 'claude-sonnet-5-5' })
      expect(res.body.data).not.toHaveProperty('warnings')
    })

  it('UI "Opus 4.6" on Bedrock is a real choice: sent as is', async () => {
    mockWorkerEnv.mockReturnValue({ CLAUDE_CODE_USE_BEDROCK: '1' })
    const { payload } = await single('us.anthropic.claude-opus-4-6-v1')
    expect(payload.config_overrides).toEqual({ claude_model: 'us.anthropic.claude-opus-4-6-v1' })
  })

  it('a long model value is cut to 100 characters in the warning', async () => {
    mockWorkerEnv.mockReturnValue({ ANTHROPIC_API_KEY: 'k' })
    const { res } = await single('claude-' + 'x'.repeat(300))
    expect(res.body.data.warnings[0].length).toBeLessThan(220)
    expect(res.body.data.warnings[0]).toContain('...')
  })

  it.each([
    'claude-sonnet-4-20250514',
    'us.anthropic.claude-sonnet-4-20250514-v1:0',
    'us.anthropic.claude-haiku-3-5-20241022-v1:0',
  ])('retired or unknown %s: no override, the worker model runs, warned', async model => {
    mockWorkerEnv.mockReturnValue({ CLAUDE_CODE_USE_BEDROCK: '1' })
    const { res, payload } = await single(model)
    expect(res.status).toBe(202)
    expect(payload).not.toHaveProperty('config_overrides')
    expect(res.body.data.warnings[0]).toMatch(/not sent/)
  })

  it('daily batch run: a stale model is not sent either', async () => {
    mockWorkerEnv.mockReturnValue({ ANTHROPIC_API_KEY: 'k' })
    const res = await request(buildApp()).post('/investigate/daily').send({ model: 'claude-sonnet-4-20250514' })
    expect(res.status).toBe(202)
    expect(mockStartWorkflow.mock.calls[0][2][0]).not.toHaveProperty('claude_model')
    expect(res.body.data.warnings).toHaveLength(1)
  })
})

// ── M3: not stricter than the worker ────────────────────────────────────────

describe('values the worker takes are taken here too', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWorkerEnv.mockReturnValue({})
    mockStartWorkflow.mockResolvedValue('wf')
    mockGetRepo.mockResolvedValue({ name: 'my-repo', url: 'https://github.com/org/my-repo' })
  })

  it.each([
    [true, true], [false, false], ['true', true], ['false', false], [1, true], [0, false], ['FALSE', false], ['yes', true],
  ])('force %j -> %j', async (force, expected) => {
    const res = await request(buildApp()).post('/investigate/single').send({ repo_name: 'my-repo', force })
    expect(res.status).toBe(202)
    expect(mockStartWorkflow.mock.calls[0][2][0].force).toBe(expected)
  })

  it('trims the model', async () => {
    await request(buildApp()).post('/investigate/single').send({ repo_name: 'my-repo', model: '  claude-opus-5-5 ' })
    expect(mockStartWorkflow.mock.calls[0][2][0].config_overrides).toEqual({ claude_model: 'claude-opus-5-5' })
  })

  it('a long model name is not refused (no worker limit)', async () => {
    const res = await request(buildApp()).post('/investigate/single').send({ repo_name: 'my-repo', model: 'm'.repeat(300) })
    expect(res.status).toBe(202)
  })

  it('max_tokens on a single run goes in config_overrides', async () => {
    await request(buildApp()).post('/investigate/single').send({ repo_name: 'my-repo', max_tokens: 16000 })
    expect(mockStartWorkflow.mock.calls[0][2][0].config_overrides).toEqual({ max_tokens: 16000 })
  })
})

// ── M2: daily with a repos list starts one single-repo run per repo ─────────

describe('POST /investigate/daily with repos', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWorkerEnv.mockReturnValue({})
    mockStartWorkflow.mockResolvedValue('wf')
    mockGetRepo.mockImplementation(async (name: string) =>
      name === 'missing' ? null : { name, url: `https://github.com/org/${name}` })
    mockListRepos.mockResolvedValue(['a', 'b', 'c', 'busy', 'my-repo'].map(name => ({ name, url: `https://github.com/org/${name}` })))
  })

  it('the UI custom trigger: one run per repo, with the model, chunk size not forwarded', async () => {
    const res = await request(buildApp()).post('/investigate/daily')
      .send({ repos: ['a', 'b', 'a'], model: 'claude-opus-5-5', chunkSize: 10 })

    expect(res.status).toBe(202)
    expect(mockStartWorkflow).toHaveBeenCalledTimes(2)
    for (const [i, name] of ['a', 'b'].entries()) {
      const [type, id, [payload]] = mockStartWorkflow.mock.calls[i]
      expect(type).toBe('InvestigateSingleRepoWorkflow')
      expect(id).toMatch(new RegExp(`^investigate-single-${name}-`))
      expect(payload).toEqual({
        repo_name: name, repo_url: `https://github.com/org/${name}`, force: false,
        config_overrides: { claude_model: 'claude-opus-5-5' },
      })
    }
    expect(res.body.data).toMatchObject({ status: 'started', mode: 'per_repo', started: 2, ignored: ['chunk_size'] })
    expect(res.body.data.runs.map((r: any) => [r.repo, r.status])).toEqual([['a', 'started'], ['b', 'started']])
  })

  it('reports each repo: one unregistered, one already running', async () => {
    mockStartWorkflow.mockImplementation(async (_t: string, id: string) => {
      if (id.includes('-busy-')) throw Object.assign(new Error('workflow already exists'), { code: 6 })
      return 'wf'
    })
    const res = await request(buildApp()).post('/investigate/daily').send({ repos: ['a', 'missing', 'busy'] })
    expect(res.status).toBe(202)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['started', 'rejected', 'already_running'])
    expect(res.body.data.runs[1].error).toMatch(/no repo named 'missing'/)
  })

  it('400 when no run could start', async () => {
    const res = await request(buildApp()).post('/investigate/daily').send({ repos: ['missing'] })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/no run started: missing:/)
    expect(mockStartWorkflow).not.toHaveBeenCalled()
  })

  it('notes removed duplicates', async () => {
    const res = await request(buildApp()).post('/investigate/daily').send({ repos: ['a', 'a', ' a ', 'b'] })
    expect(res.body.data.duplicates_removed).toEqual(['a'])
    expect(mockStartWorkflow).toHaveBeenCalledTimes(2)
  })

  const throwFor = (bad: string[]) => mockStartWorkflow.mockImplementation(async (_t: string, id: string) => {
    if (bad.some(b => id.startsWith(`investigate-single-${b}-`))) throw new Error('connect ECONNREFUSED 10.0.0.5:7233\n    at stack line')
    return 'wf'
  })

  it('second of three throws: 202, the others started, that one failed', async () => {
    throwFor(['b'])
    const res = await request(buildApp()).post('/investigate/daily').send({ repos: ['a', 'b', 'c'] })
    expect(res.status).toBe(202)
    expect(mockStartWorkflow).toHaveBeenCalledTimes(3)
    expect(res.body.data.runs.map((r: any) => [r.repo, r.status])).toEqual([['a', 'started'], ['b', 'failed'], ['c', 'started']])
    expect(res.body.data.started).toBe(2)
    expect(res.body.data.runs[1].error).not.toMatch(/ECONNREFUSED|stack|\n/)
  })

  it('first throws: 202, the rest started', async () => {
    throwFor(['a'])
    const res = await request(buildApp()).post('/investigate/daily').send({ repos: ['a', 'b', 'c'] })
    expect(res.status).toBe(202)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['failed', 'started', 'started'])
  })

  it('all throw: 503 with every per-repo result', async () => {
    throwFor(['a', 'b', 'c'])
    const res = await request(buildApp()).post('/investigate/daily').send({ repos: ['a', 'b', 'c'] })
    expect(res.status).toBe(503)
    expect(res.body.error).toMatch(/no run started/)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['failed', 'failed', 'failed'])
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|stack/)
  })

  it.each([[null], [[]]])('repos %j means the batch run', async repos => {
    const res = await request(buildApp()).post('/investigate/daily').send({ repos })
    expect(res.status).toBe(202)
    expect(mockStartWorkflow.mock.calls[0][0]).toBe('InvestigateReposWorkflow')
  })
})

