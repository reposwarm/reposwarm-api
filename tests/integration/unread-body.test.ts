// AUD-API-28: a body the API does not read (any type but JSON, such as the form
// type `curl -d` sends by default) answers 415. It used to be dropped without a
// word: a daily start for one repo ran every repo, a terminate of an old run
// ended the open one, and PUT and PATCH answered 200 and changed nothing.
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const { TOKEN, table, starts, terminated } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'fake-api-token-0123456789abcdef'
  process.env.LOG_LEVEL = 'silent'
  return { TOKEN: 'fake-api-token-0123456789abcdef', table: vi.fn(), starts: [] as string[], terminated: vi.fn() }
})

vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))
vi.mock('@aws-sdk/lib-dynamodb', () => {
  const command = (type: string) => vi.fn().mockImplementation(function (input) { return { type, ...input } })
  return {
    DynamoDBDocumentClient: { from: () => ({ send: table }) },
    ScanCommand: command('Scan'), GetCommand: command('Get'), PutCommand: command('Put'),
    DeleteCommand: command('Delete'), QueryCommand: command('Query'), UpdateCommand: command('Update'),
  }
})
vi.mock('../../src/services/temporal.js', async importOriginal => ({
  ...await importOriginal<object>(),
  listOpenRuns: async () => [],
  startWorkflow: async (type: string) => { starts.push(type); return 'run-1' },
  describeRun: async () => ({ status: 'COMPLETED', startTime: new Date().toISOString(), runId: 'run-1' }),
  terminateWorkflow: terminated,
}))

import { createApp } from '../../src/app.js'

const FORM = 'application/x-www-form-urlencoded'
const MESSAGE = 'The request body was not read: send it as JSON, with the header Content-Type: application/json'
let server: http.Server
beforeAll(async () => { server = createApp().listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r)) })
afterAll(() => new Promise(r => { server.closeAllConnections(); server.close(r) }))

/** One request with exactly these headers; `body` is sent as given (chunked when no Content-Length is set). */
function send(method: string, path: string, headers: http.OutgoingHttpHeaders = {}, body?: string) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request({
      port: (server.address() as AddressInfo).port, method, path, timeout: 5000,
      headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
    }, res => {
      let text = ''
      res.on('data', d => { text += d })
      res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : undefined }))
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('no answer')))
    req.end(body)
  })
}
const sized = (type: string | undefined, body: string) => ({ ...(type ? { 'Content-Type': type } : {}), 'Content-Length': Buffer.byteLength(body) })
const writes = () => table.mock.calls.filter(([c]) => c.type !== 'Get' && c.type !== 'Scan' && c.type !== 'Query')

beforeEach(() => {
  starts.length = 0
  terminated.mockReset()
  table.mockReset()
  table.mockImplementation(async (c: any) => {
    const row = { repository_name: 'r', analysis_timestamp: 0, url: 'https://github.com/o/r', enabled: true }
    if (c.type === 'Get') return c.Key.repository_name === 'r' ? { Item: row } : {}
    if (c.type === 'Scan') return { Items: JSON.stringify(c).includes('token') ? [] : [row] }
    if (c.type === 'Update') return { Attributes: {} }
    return {}
  })
})

describe('a body the API does not read', () => {
  it.each([
    ['POST', '/v1/investigate/daily', '{"repos":["r"]}'],
    ['POST', '/investigate/daily', '{"repos":["r"]}'],
    ['POST', '/v1/workflows/wid/terminate', '{"runId":"an-older-run"}'],
    ['PUT', '/v1/repos/r', '{"enabled":false}'],
    ['PATCH', '/v1/repos/r', '{"enabled":false}'],
    ['POST', '/v1/tokens', '{"label":"mine"}'],
  ])('%s %s as a form answers 415 and does nothing', async (method, path, body) => {
    const res = await send(method, path, sized(FORM, body), body)
    expect(res).toMatchObject({ status: 415, body: { error: MESSAGE, requestId: expect.any(String) } })
    expect(starts).toEqual([])
    expect(terminated).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it.each([[undefined], ['text/plain'], ['application/vnd.api+json']])('is refused with the type %s too', async type => {
    expect((await send('POST', '/v1/investigate/daily', sized(type, '{"repos":["r"]}'), '{"repos":["r"]}')).status).toBe(415)
  })

  it('is refused when it is sent in chunks', async () => {
    const res = await send('POST', '/v1/investigate/daily', { 'Content-Type': FORM, 'Transfer-Encoding': 'chunked' }, '{"repos":["r"]}')
    expect(res.status).toBe(415)
    expect(starts).toEqual([])
  })

  it('answers 401, not 415, to a caller with no valid token', async () => {
    const res = await send('POST', '/v1/investigate/daily', { ...sized(FORM, '{}'), Authorization: 'Bearer wrong' }, '{}')
    expect(res.status).toBe(401)
  })
})

describe('what our own callers send still works', () => {
  it('a JSON body', async () => {
    const body = '{"repos":["r"]}'
    expect((await send('POST', '/v1/investigate/daily', sized('application/json', body), body)).status).toBe(202)
    expect(starts).toEqual(['InvestigateSingleRepoWorkflow'])
  })

  // CLI: no type, length 0. The UI's /v1 proxy: text/plain, length 0. A load balancer: an empty chunked body.
  it.each([
    ['no body headers', {}],
    ['length 0', { 'Content-Length': 0 }],
    ['length 0 as text', { 'Content-Type': 'text/plain;charset=UTF-8', 'Content-Length': 0 }],
    ['length 0 as a form', { 'Content-Type': FORM, 'Content-Length': 0 }],
    ['length 0 as JSON', { 'Content-Type': 'application/json', 'Content-Length': 0 }],
    ['no chunks', { 'Content-Type': FORM, 'Transfer-Encoding': 'chunked' }],
  ])('an empty body: %s', async (_name, headers) => {
    expect((await send('POST', '/v1/workflows/wid/terminate', headers)).status).toBe(200)
    expect(terminated).toHaveBeenCalledWith('wid', undefined, undefined)
    // An unknown path runs through both mounts (/v1 and root) before its 404.
    expect((await send('POST', '/v1/nope', headers)).status).toBe(404)
    expect((await send('GET', '/v1/repos', headers)).status).toBe(200)
  })

  it('the health check, which reads no body', async () => {
    expect((await send('GET', '/v1/health')).status).not.toBe(415)
    expect((await send('GET', '/v1/health', sized(FORM, 'x'), 'x')).status).not.toBe(415)
  })
})
