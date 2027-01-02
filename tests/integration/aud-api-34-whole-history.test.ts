// AUD-API-34: Temporal sends a run's history in pages. The API read only the first one,
// so the history of a daily run over more than about 25 repos ended early, with no sign of it.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { AUTH_TOKEN, mockFetch } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api34-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'silent'
  process.env.TEMPORAL_TIMEOUT_MS = '300'
  return { AUTH_TOKEN: 'api34-test-bearer-0123456789', mockFetch: vi.fn() }
})

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { createApp } from '../../src/app.js'

const request = supertest(createApp())
const history = (query = '') => request.get(`/v1/workflows/investigate-daily-1/history${query}`).set({ Authorization: `Bearer ${AUTH_TOKEN}` })
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// The token of page n. Like Temporal's own, it is base64 with characters a URL needs encoded.
const tokenOf = (page: number) => `+/${page}=`
const pageAsked = (url: string) => {
  const token = new URL(url).searchParams.get('nextPageToken')
  return token ? Number(/^\+\/(\d+)=$/.exec(token)?.[1]) : 1
}
const asked = () => mockFetch.mock.calls.map(([url]) => pageAsked(url))

/** Temporal with a history of `pages` pages, two events each. `before` runs ahead of each answer. */
function temporalHas(pages: number, before: (page: number) => unknown = () => undefined) {
  mockFetch.mockImplementation(async (url: string) => {
    const page = pageAsked(url)
    const answer = await before(page)
    if (answer) return answer
    const events = [page * 2 - 1, page * 2].map(n => ({
      eventId: String(n), eventTime: '2027-01-02T07:00:00Z', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED',
      workflowExecutionSignaledEventAttributes: { signalName: 's', input: [{ repo_url: `https://user:hunter2-${n}@example.com/o/r` }] },
    }))
    return { ok: true, status: 200, json: async () => ({ history: { events }, nextPageToken: page < pages ? tokenOf(page + 1) : '' }) }
  })
}

const ids = (res: supertest.Response) => res.body.data.events.map((e: { eventId: string }) => e.eventId)
const upTo = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1))

describe('AUD-API-34: a history of more than one page', () => {
  beforeEach(() => { vi.resetAllMocks() })

  it('comes whole and in order, and nothing says it is cut', async () => {
    temporalHas(3)
    const res = await history()
    expect(res.status).toBe(200)
    expect(ids(res)).toEqual(upTo(6))
    expect(Object.keys(res.body.data)).toEqual(['events'])
  })

  it('asks for every page of the run that was named', async () => {
    temporalHas(3)
    await history('?runId=run-1')
    expect(asked()).toEqual([1, 2, 3])
    expect(mockFetch.mock.calls.map(([url]) => new URL(url).searchParams.get('execution.runId'))).toEqual(['run-1', 'run-1', 'run-1'])
  })

  it('has no password in the later pages either', async () => {
    temporalHas(3)
    const res = await history()
    expect(ids(res)).toHaveLength(6)
    expect(res.text).not.toContain('hunter2')
  })

  it('of exactly 20 pages is whole', async () => {
    temporalHas(20)
    const res = await history()
    expect(ids(res)).toEqual(upTo(40))
    expect(res.body.data.truncated).toBeUndefined()
  })

  it('of more than 20 pages ends there, and says so', async () => {
    temporalHas(21)
    const res = await history()
    expect(ids(res)).toEqual(upTo(40))
    expect(res.body.data.truncated).toBe(true)
  })

  it('that Temporal sends slowly ends when the time is up, and says so', async () => {
    temporalHas(20, () => wait(120))
    const res = await history()
    expect(res.status).toBe(200)
    expect(asked().length).toBeLessThan(5)
    expect(ids(res)).toEqual(upTo(asked().length * 2))
    expect(res.body.data.truncated).toBe(true)
  })

  it.each([
    ['fails', () => ({ ok: false, status: 503, text: async () => 'down' })],
    ['is refused for the rate limit', () => ({ ok: false, status: 429, text: async () => 'rate' })],
    ['never comes', () => new Promise(() => {})],
  ])('whose second page %s is a 503, not a short history', async (_case, answer) => {
    temporalHas(3, page => page === 2 && answer())
    const res = await history()
    expect(res.status).toBe(503)
    expect(res.body.data).toBeUndefined()
  })
})
