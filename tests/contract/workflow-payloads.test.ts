/**
 * Contract: every workflow start payload matches the worker's request model.
 *
 * worker-request-fields.json is a checked-in copy of the worker's pydantic
 * fields (reposwarm/reposwarm src/models/workflows.py). Pydantic drops unknown
 * keys, so a key the worker does not have is lost without an error. To
 * refresh the copy, see refresh_worker_fields.py in this folder.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'

const { mockStartWorkflow } = vi.hoisted(() => ({ mockStartWorkflow: vi.fn() }))
vi.mock('../../src/utils/inference.js', () => ({ readWorkerEnv: vi.fn(() => ({})) }))
// The real error classes; only the calls are stubbed.
vi.mock('../../src/services/temporal.js', async (importOriginal) => ({ ...(await importOriginal<object>()), startWorkflow: mockStartWorkflow, listOpenRuns: vi.fn().mockResolvedValue([]), describeRun: vi.fn().mockResolvedValue({ status: 'COMPLETED', startTime: '2026-12-15T10:00:00.000Z' }) }))
vi.mock('../../src/services/dynamodb.js', () => ({
  // the start lease: always free in these tests
  takeLease: vi.fn().mockResolvedValue({}), holdLease: vi.fn().mockResolvedValue(true), endLease: vi.fn().mockResolvedValue(undefined), startLease: { usable: true }, tableErrorKind: () => 'other' as const,
  getRepo: vi.fn().mockResolvedValue({ name: 'my-repo', url: 'https://github.com/org/my-repo' }),
  listRepos: vi.fn().mockResolvedValue([{ name: 'my-repo', url: 'https://github.com/org/my-repo' }]),
}))

import investigateRouter from '../../src/routes/investigate.js'

type Fields = Record<string, { type: string; required: boolean }>
const WORKER: Record<string, Fields> = JSON.parse(
  readFileSync(fileURLToPath(new URL('./worker-request-fields.json', import.meta.url)), 'utf-8'),
)

function app() {
  const a = express()
  a.use(express.json())
  a.use(investigateRouter)
  return a
}

/** Every problem with payload against the worker model named `model`. */
function mismatches(model: string, payload: Record<string, unknown>): string[] {
  const fields = WORKER[model]
  const out: string[] = []
  for (const [name, f] of Object.entries(fields)) {
    if (f.required && payload[name] === undefined) out.push(`${model}: missing ${name}`)
  }
  for (const [key, value] of Object.entries(payload)) {
    const f = fields[key]
    if (!f) { out.push(`${model}: worker has no field ${key}`); continue }
    const ok = {
      str: typeof value === 'string',
      bool: typeof value === 'boolean',
      int: Number.isInteger(value),
      float: typeof value === 'number',
    }[f.type]
    if (ok === undefined) {
      // A nested model, e.g. ConfigOverrides
      out.push(...mismatches(`${model}.${key}`, value as Record<string, unknown>))
    } else if (!ok) {
      out.push(`${model}: ${key} should be ${f.type}, got ${JSON.stringify(value)}`)
    }
  }
  return out
}

async function payloadFor(path: string, body: object) {
  mockStartWorkflow.mockClear()
  const res = await request(app()).post(path).send(body)
  expect(res.status, JSON.stringify(res.body)).toBe(202)
  const [workflowType, , args] = mockStartWorkflow.mock.calls[0]
  return { workflowType, payload: args[0] as Record<string, unknown> }
}

describe('workflow payloads match the worker request models', () => {
  beforeEach(() => mockStartWorkflow.mockResolvedValue('wf'))

  it('the field list covers both workflows this API starts', () => {
    expect(Object.keys(WORKER)).toEqual(expect.arrayContaining([
      'InvestigateSingleRepoWorkflow',
      'InvestigateSingleRepoWorkflow.config_overrides',
      'InvestigateReposWorkflow',
    ]))
  })

  const cases: [string, string, object][] = [
    ['single, every option', '/investigate/single',
      { repo_name: 'my-repo', repo_url: 'https://github.com/org/my-repo', model: 'claude-opus-5-5', chunk_size: 10, force: true }],
    ['single, minimal (repo looked up)', '/investigate/single', { repoName: 'my-repo' }],
    ['daily, every option', '/investigate/daily',
      { sleep_hours: 12, chunk_size: 5, model: 'claude-opus-5-5', max_tokens: 16000, force: true }],
    ['daily, camelCase', '/investigate/daily', { sleepHours: 0.5, chunkSize: 3, maxTokens: 4096 }],
    ['daily, empty body', '/investigate/daily', {}],
    ['daily with repos (one single run per repo)', '/investigate/daily',
      { repos: ['my-repo'], model: 'claude-opus-5-5', max_tokens: 16000, chunkSize: 10, force: 'true' }],
    ['single with max_tokens', '/investigate/single', { repo_name: 'my-repo', max_tokens: 16000 }],
  ]

  for (const [name, path, body] of cases) {
    it(name, async () => {
      const { workflowType, payload } = await payloadFor(path, body)
      expect(WORKER, workflowType).toHaveProperty(workflowType)
      expect(mismatches(workflowType, payload)).toEqual([])
    })
  }

  it('single sends the chosen model where the worker reads it', async () => {
    const { payload } = await payloadFor('/investigate/single', { repo_name: 'my-repo', model: 'claude-opus-5-5' })
    expect(payload.config_overrides).toEqual({ claude_model: 'claude-opus-5-5' })
  })

  it('daily sends the chosen model where the worker reads it', async () => {
    const { payload } = await payloadFor('/investigate/daily', { model: 'claude-opus-5-5' })
    expect(payload.claude_model).toBe('claude-opus-5-5')
  })
})
