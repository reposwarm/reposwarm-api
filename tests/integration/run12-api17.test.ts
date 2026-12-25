// AWS e2e run 12 (2026-12-17), R12-1: GET /workflows/:id/history handed out
// Temporal payloads as they are, so base64-decoding a run's start input gave
// its repo URL with the password. Every workflow answer now goes through
// scrubAnswer(): the scrub() rule on every string and key, also inside
// base64 payloads at any depth. Temporal's HTTP API is a fetch stub.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { AUTH_TOKEN, mockFetch } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api17-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'silent'
  process.env.API17_FAKE_TOKEN = 'envsecret-api17-abcdef'
  process.env.API17_B64CHARS_TOKEN = 'envsecretapi17abcdef12'
  process.env.API17_NUM_TOKEN = '98765432109876543210'
  process.env.API17_SAFE_NUM_TOKEN = '4503599627370497'
  // A secret value that is itself base64 of a URL with a password.
  process.env.API17_B64_SECRET = Buffer.from('https://u:FakePw-api17-0123456789@git.invalid/org/r.git').toString('base64')
  return { AUTH_TOKEN: 'api17-test-bearer-0123456789', mockFetch: vi.fn() }
})

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))
vi.mock('@aws-sdk/lib-dynamodb', () => ({ DynamoDBDocumentClient: { from: () => ({ send: async () => ({}) }) } }))
vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('stubbed') }), execFileSync: vi.fn(() => { throw new Error('stubbed') }), spawn: vi.fn(() => { throw new Error('stubbed') }),
}))
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { scrubAnswer } from '../../src/middleware/scrub.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }

const PW = 'FakePw-api17-0123456789'
const LIMIT = 8 * 1024 * 1024 // characters one answer checks (MAX_ANSWER_CHARS)
const GHP = 'ghp_FAKEapi17tokenABCDEFGHIJ'
const URL_PW = `https://u:${PW}@git.invalid/org/r.git`
const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64')
const JSON_META = { encoding: b64('json/plain') }
const payload = (v: unknown) => ({ metadata: JSON_META, data: b64(v) })
const START = { repo_name: 'x', repo_url: URL_PW, model: 'm' }

/** The answer as text, and every base64-shaped string in it decoded at any depth (as a reader could). */
function readable(body: unknown): string[] {
  const texts: string[] = [JSON.stringify(body)]
  const visit = (s: string, n: number) => {
    texts.push(s)
    if (n > 6) return
    try {
      const p = decodeURIComponent(s.replace(/%(?![0-9a-f]{2})/gi, '%25'))
      if (p !== s) visit(p, n + 1)
    } catch { /* not %-text */ }
    // JSON escapes undone, as JSON.parse would.
    const u = s.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\([\\/"])/g, '$1')
    if (u !== s) visit(u, n + 1)
    // The whole string (also without blanks and line breaks) and every base64 run in it,
    // decoded at each of the 4 offsets.
    const compact = s.replace(/\s+/g, '')
    for (const m of new Set([s, compact, ...(s.match(/[A-Za-z0-9+/_-]{8,}={0,2}/g) ?? [])])) {
      if (!/^[A-Za-z0-9+/_-]{4,}={0,2}$/.test(m)) continue
      for (let k = 0; k < 4; k++) {
        const d = Buffer.from(m.slice(k), /[-_]/.test(m) ? 'base64url' : 'base64').toString('latin1')
        texts.push(d)
        // eslint-disable-next-line no-control-regex
        if (k === 0 || !/[\x00-\x08\x0e-\x1f]/.test(d)) for (const r of d.match(/[A-Za-z0-9+/_-]{8,}={0,2}/g) ?? []) visit(r, n + 1)
      }
    }
  }
  const walk = (v: unknown) => {
    if (typeof v === 'string') visit(v, 0)
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { visit(k, 0); walk(x) }
  }
  walk(body)
  return texts
}
const NEEDLES = [PW, 'FakePw2-api17-9876543210', 'FakePw3?>?~api17', GHP, 'envsecret-api17-abcdef', AUTH_TOKEN, 'AKIAFAKEAPI17ABCDEFG', 'shortpw1', '98765432109876543210', '4503599627370497', 'envsecretapi17abcdef12']
/** Every needle found in any readable form of the answer. */
const leaks = (body: unknown, needles = NEEDLES) => [...new Set(readable(body).flatMap(t => needles.filter(n => t.includes(n))))]

const history = (...events: any[]) => ({ ok: true, status: 200, json: async () => ({ history: { events } }) })
const ev = (eventId: string, eventType: string, key: string, attrs: any) => ({ eventId, eventTime: '2026-12-17T10:00:00Z', eventType, [key]: attrs })
const getHistory = async (...events: any[]) => {
  mockFetch.mockResolvedValue(history(...events))
  const res = await request.get('/v1/workflows/w1/history').set(AUTH)
  expect(res.status).toBe(200)
  return res.body.data
}
const decoded = (data: string) => Buffer.from(data, 'base64').toString('utf-8')

beforeEach(() => { mockFetch.mockReset() })

describe('R12-1: the history answer holds no URL secret, also decoded', () => {
  it('the start input: the URL comes back without its user and password, still base64 JSON', async () => {
    const data = await getHistory(ev('1', 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', 'workflowExecutionStartedEventAttributes', { input: { payloads: [payload(START)] } }))
    const p = data.events[0].details.input.payloads[0]
    expect(JSON.parse(decoded(p.data))).toEqual({ repo_name: 'x', repo_url: 'https://[redacted]@git.invalid/org/r.git', model: 'm' })
    expect(p.metadata).toEqual(JSON_META)
    expect(leaks(data)).toEqual([])
  })

  it('the clone activity input, second payload, and a token-only URL', async () => {
    const data = await getHistory(ev('15', 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduledEventAttributes', {
      activityType: { name: 'clone_repository_activity' }, input: { payloads: [payload('x'), payload({ url: `https://x-access-token:${GHP}@gitlab.invalid/r.git` }), payload(`https://${GHP}@h.invalid/r`)] },
    }))
    expect(data.events[0].details.activityType.name).toBe('clone_repository_activity')
    expect(leaks(data)).toEqual([])
    expect(decoded(data.events[0].details.input.payloads[0].data)).toBe('x')
  })

  it('a payload with no secret is sent back byte for byte; the UI still reads step_name', async () => {
    const odd = '{"context_dict": {"step_name": "hl_overview"}, "n": 12345678901234567890}'
    const raw = { metadata: JSON_META, data: Buffer.from(odd).toString('base64') }
    const data = await getHistory(ev('5', 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduledEventAttributes', { activityType: { name: 'analyze_with_claude_context' }, input: { payloads: [raw] } }))
    expect(data.events[0].details.input.payloads[0]).toEqual(raw)
    // reposwarm-ui src/lib/investigation-progress.ts: atob(data), JSON.parse, context_dict.step_name
    expect(JSON.parse(atob(data.events[0].details.input.payloads[0].data)).context_dict.step_name).toBe('hl_overview')
  })

  it('a masked payload is still read by the UI step_name decode', async () => {
    const data = await getHistory(ev('5', 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduledEventAttributes', { activityType: { name: 'analyze_with_claude_context' }, input: { payloads: [payload({ context_dict: { step_name: 'hl_overview', repo_url: URL_PW, note: 'naïve ✓' } })] } }))
    const text = new TextDecoder().decode(Uint8Array.from(atob(data.events[0].details.input.payloads[0].data), c => c.charCodeAt(0)))
    expect(JSON.parse(text).context_dict).toEqual({ step_name: 'hl_overview', repo_url: 'https://[redacted]@git.invalid/org/r.git', note: 'naïve ✓' })
  })

  // Every event kind that carries payloads (Temporal's history.proto), each with the URL.
  const P = () => ({ payloads: [payload(START)] })
  const failure = () => ({ message: `clone of ${URL_PW} failed`, stackTrace: `at clone (${URL_PW})`, encodedAttributes: payload({ message: URL_PW }),
    applicationFailureInfo: { type: 'X', details: P() }, cause: { message: 'inner', activityFailureInfo: {}, cause: { message: `Bearer ${GHP}`, applicationFailureInfo: { details: P() } } } })
  it.each([
    ['started: input, header, memo, search attributes, lastCompletionResult, continuedFailure', 'workflowExecutionStartedEventAttributes', {
      input: P(), header: { fields: { auth: payload(URL_PW) } }, memo: { fields: { repo: payload(URL_PW) } },
      searchAttributes: { indexedFields: { RepoUrl: payload(URL_PW) } }, lastCompletionResult: P(), continuedFailure: failure() }],
    ['completed result', 'workflowExecutionCompletedEventAttributes', { result: P() }],
    ['failed', 'workflowExecutionFailedEventAttributes', { failure: failure() }],
    ['continued as new', 'workflowExecutionContinuedAsNewEventAttributes', { input: P(), header: { fields: { h: payload(START) } }, memo: { fields: { m: payload(START) } }, failure: failure(), lastCompletionResult: P() }],
    ['signal', 'workflowExecutionSignaledEventAttributes', { signalName: 's', input: P(), header: { fields: { h: payload(START) } } }],
    ['signal external', 'signalExternalWorkflowExecutionInitiatedEventAttributes', { input: P() }],
    ['update accepted', 'workflowExecutionUpdateAcceptedEventAttributes', { acceptedRequest: { input: { name: 'u', args: P(), header: { fields: { h: payload(START) } } } } }],
    ['update completed', 'workflowExecutionUpdateCompletedEventAttributes', { outcome: { success: P() } }],
    ['update admitted', 'workflowExecutionUpdateAdmittedEventAttributes', { request: { input: { args: P() } } }],
    ['child initiated', 'startChildWorkflowExecutionInitiatedEventAttributes', { input: P(), memo: { fields: { m: payload(START) } } }],
    ['child completed', 'childWorkflowExecutionCompletedEventAttributes', { result: P() }],
    ['child failed', 'childWorkflowExecutionFailedEventAttributes', { failure: failure() }],
    ['activity completed', 'activityTaskCompletedEventAttributes', { result: P() }],
    ['activity failed', 'activityTaskFailedEventAttributes', { failure: failure() }],
    ['activity timed out (heartbeat details)', 'activityTaskTimedOutEventAttributes', { failure: { ...failure(), timeoutFailureInfo: { lastHeartbeatDetails: P() } } }],
    ['activity canceled', 'activityTaskCanceledEventAttributes', { details: P() }],
    ['marker', 'markerRecordedEventAttributes', { details: { data: P() }, header: { fields: { h: payload(START) } } }],
    ['upsert search attributes', 'upsertWorkflowSearchAttributesEventAttributes', { searchAttributes: { indexedFields: { RepoUrl: payload(URL_PW) } } }],
    ['memo modified', 'workflowPropertiesModifiedEventAttributes', { upsertedMemo: { fields: { m: payload(START) } } }],
    ['nexus scheduled', 'nexusOperationScheduledEventAttributes', { input: payload(START) }],
    ['attributes under `attributes`', 'attributes', { input: P() }],
  ])('%s', async (_name, key, attrs) => {
    const data = await getHistory(ev('1', 'EVENT_TYPE_X', key, attrs))
    expect(leaks(data)).toEqual([])
    expect(readable(data).some(t => t.includes('[redacted]'))).toBe(true)
  })

  it.each([
    ['%-encoded URL', { u: encodeURIComponent(URL_PW) }],
    ['twice %-encoded', { u: encodeURIComponent(encodeURIComponent(URL_PW)) }],
    ['a provider token alone', { note: `use ${GHP}` }],
    ['an AWS key id alone', { k: 'AKIAFAKEAPI17ABCDEFG' }],
    ['an env secret value (API17_FAKE_TOKEN)', { note: 'x envsecret-api17-abcdef y' }],
    ['the caller\'s own bearer token', { note: AUTH_TOKEN }],
    ['a secret-named key, short value', { password: 'shortpw1' }],
    ['a secret-named key, value split from its user', { user: 'u', api_key: 'shortpw1' }],
    ['a secret-named key, number value', { github_token: 12345678 }],
    ['a key that is a URL with a password', { [URL_PW]: 'row' }],
    ['base64 inside the JSON', { inner: b64({ repo_url: URL_PW }) }],
    ['base64 inside base64 inside the JSON', { inner: b64(b64(b64(URL_PW))) }],
    ['token=x in text', { cmd: `git clone --config http.extraHeader=token=${PW}` }],
    ['a list of URLs', { urls: [URL_PW, URL_PW.replace('u:', 'v:')] }],
  ])('decoded JSON: %s', async (_name, value) => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [payload(value)] } }))
    expect(leaks(data)).toEqual([])
    expect(() => JSON.parse(decoded(data.events[0].details.input.payloads[0].data))).not.toThrow()
  })

  it('a secret-named key: string and number values are [redacted], counts and flags kept', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [payload({ github_token: 12345678, password: 'shortpw1', max_tokens: 4096, patched: true, user: 'u' })] } }))
    expect(JSON.parse(decoded(data.events[0].details.input.payloads[0].data))).toEqual({ github_token: '[redacted]', password: '[redacted]', max_tokens: 4096, patched: true, user: 'u' })
  })

  it('url-safe and unpadded base64 is masked and kept in its own alphabet', async () => {
    const urlSafe = Buffer.from(JSON.stringify({ repo_url: URL_PW, pad: '??>>' })).toString('base64url')
    expect(urlSafe).toMatch(/[-_]/)
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ metadata: JSON_META, data: urlSafe }] } }))
    const out = data.events[0].details.input.payloads[0].data
    expect(out).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(JSON.parse(Buffer.from(out, 'base64url').toString()).repo_url).toBe('https://[redacted]@git.invalid/org/r.git')
    expect(leaks(data)).toEqual([])
  })

  it('a base64 string that is a plain secret itself: masked as text', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ metadata: JSON_META, data: 'AKIAFAKEAPI17ABCDEFG' }] } }))
    expect(data.events[0].details.input.payloads[0].data).toBe('[redacted]')
  })

  it('a base64 string with a plain token and a URL password in its bytes: wholly [redacted]', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ metadata: JSON_META, data: 'AKIAFAKEAPI17ABCDEFG' + b64(URL_PW) }] } }))
    expect(data.events[0].details.input.payloads[0].data).toBe('[redacted]')
    expect(leaks(data)).toEqual([])
  })

  it('a URL that straddles the 8192-char window edge of a long string is found', async () => {
    const long = 'a '.repeat(4091) + URL_PW + ' b'.repeat(5000)
    const data = await getHistory(ev('1', 'E', 'workflowExecutionFailedEventAttributes', { failure: { message: long } }))
    expect(leaks(data)).toEqual([])
  })

  it('a base64 string that is a secret value and decodes to a URL with a password: wholly [redacted]', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ metadata: JSON_META, data: process.env.API17_B64_SECRET }] }, note: `x ${process.env.API17_B64_SECRET} y` }))
    expect(data.events[0].details.input.payloads[0].data).toBe('[redacted]')
    // The note holds a base64 run that decodes to the URL: the whole note is hidden.
    expect(data.events[0].details.note).toBe('[redacted]')
    expect(leaks(data)).toEqual([])
  })

  it('a long plain string with a secret past the first 8192 chars is hidden whole', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionFailedEventAttributes', { failure: { message: 'm', stackTrace: 'at x (a.js:1)\n'.repeat(2000) + URL_PW } }))
    expect(data.events[0].details.failure.stackTrace).toBe('[redacted]')
    expect(leaks(data)).toEqual([])
  })

  it('a text payload that is not JSON is masked as text', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ metadata: { encoding: b64('text/plain') }, data: b64(`clone ${URL_PW} now`) }] } }))
    expect(decoded(data.events[0].details.input.payloads[0].data)).toBe('clone https://[redacted]@git.invalid/org/r.git now')
  })

  it('a binary payload: bytes kept, an ASCII URL inside it masked, no throw', async () => {
    const bin = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x0a]), Buffer.from(URL_PW), Buffer.from([0x0a, 0xc3, 0x28, 0x00])])
    const clean = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x01])
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [
      { metadata: { encoding: b64('binary/protobuf') }, data: bin.toString('base64') },
      { metadata: { encoding: b64('binary/plain') }, data: clean.toString('base64') },
    ] } }))
    const [a, b] = data.events[0].details.input.payloads
    const out = Buffer.from(a.data, 'base64')
    expect(out.subarray(0, 5)).toEqual(bin.subarray(0, 5))
    expect(out.subarray(-4)).toEqual(bin.subarray(-4))
    expect(out.toString('latin1')).toContain('https://[redacted]@git.invalid')
    expect(b.data).toBe(clean.toString('base64'))
    expect(leaks(data)).toEqual([])
  })

  it('data that is not base64, empty data and odd shapes pass unchanged, no throw', async () => {
    const attrs = { input: { payloads: [{ data: 'not-valid-base64!!!' }, { data: '' }, { metadata: {}, data: null }, null, 7, [], 'abc'] }, identity: '1@host', attempt: 1, patched: true }
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', attrs))
    expect(data.events[0].details).toEqual(attrs)
  })

  it('payload shorthand (the JSON value itself, no base64) is masked', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [START] } }))
    expect(data.events[0].details.input.payloads[0].repo_url).toBe('https://[redacted]@git.invalid/org/r.git')
  })

  it('nesting past 64 levels is cut, not a 500', async () => {
    let deep: any = URL_PW
    for (let i = 0; i < 1000; i++) deep = [deep]
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ metadata: JSON_META, data: b64(deep) }] }, deep }))
    expect(JSON.stringify(data)).toContain('[truncated]')
    expect(leaks(data)).toEqual([])
  })

  it('a long JSON payload stays JSON; a long string comes back whole, or hidden whole when it holds a secret', async () => {
    const big = { step_name: 's', prompt: 'p'.repeat(20_000) + ' ' + URL_PW, clean: 'word '.repeat(5000), plainWord: 'p'.repeat(20_000), tail: URL_PW }
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [payload(big)] } }))
    const out = JSON.parse(decoded(data.events[0].details.input.payloads[0].data))
    expect(out.step_name).toBe('s')
    expect(out.tail).toBe('https://[redacted]@git.invalid/org/r.git')
    expect(out.prompt).toBe('[redacted]')
    expect(out.clean).toBe(big.clean)
    expect(out.plainWord).toBe(big.plainWord)
    expect(leaks(data)).toEqual([])
  })
})

// Found by a blind helper probe of the first version: base64 a reader can still decode.
// AUD-API-27: a password with a raw '/', space or tab. The text rule stops at
// those signs (else it would eat normal text), so the places that hold a repo
// URL are cleaned as one URL.
describe('AUD-API-27: a repo URL whose password was not percent-encoded', () => {
  const RAW = [`https://u:pw/${PW}@github.com/o/r`, `https://u:p ${PW}@github.com/o/r`, `https://u:p\t${PW}@github.com/o/r`, ` https://u:pw/${PW}@github.com/o/r`]
  const SHOWN = 'https://[redacted]@github.com/o/r'
  const forms: [string, (v: unknown) => unknown, (p: any) => any][] = [
    ['base64', v => payload(JSON.stringify(v)), p => JSON.parse(decoded(p.data))],
    ['shorthand', v => v, p => p],
  ]

  for (const [form, write, read] of forms) {
    it.each(['repo_url', 'repoUrl', 'repository_url', 'repository', 'url'])(`${form}: the field %s`, async key => {
      for (const url of RAW) {
        const input = { repo_name: 'x', nested: [{ [key]: url }], [key]: url }
        const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [write(input)] } }))
        const out = read(data.events[0].details.input.payloads[0])
        expect(leaks(data)).toEqual([])
        expect(out[key].trim()).toBe(SHOWN)
        expect(out.nested[0][key].trim()).toBe(SHOWN)
        expect(out.repo_name).toBe('x')
      }
    })

    it(`${form}: the clone step's arguments, where the URL is a payload by itself`, async () => {
      for (const url of RAW) {
        const data = await getHistory(ev('15', 'E', 'activityTaskScheduledEventAttributes', { input: { payloads: [write(url), write('x')] } }))
        const [first, second] = data.events[0].details.input.payloads
        expect(leaks(data)).toEqual([])
        expect(read(first).trim()).toBe(SHOWN)
        expect(read(second)).toBe('x')
      }
    })

    it.each([
      // main hid the token; the cut must not show the part behind its '@'
      [`https://u:pw/x@github.com/o/r?access_token=AB12@${PW}`, 'https://[redacted]@github.com/o/r?access_token=[redacted]'],
      [`https://github.com:o/r?access_token=AB12@${PW}`, 'https://github.com:o/r?access_token=[redacted]'],
      // the URL parser reads the start of these as the host
      [`https://u:12/${PW}@github.com/o/r`, SHOWN],
      [`https://u:/${PW}@github.com/o/r`, SHOWN],
      [`https://ghtok/${PW}@github.com/o/r`, SHOWN],
      [`https://tok?${PW}/x@github.com/o/r`, SHOWN],
      [`https:\\\\ghtok\\${PW}@github.com/o/r//x`, 'https://[redacted]@github.com/o/r//x'],
    ])(`${form}: %s`, async (url, shown) => {
      const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [write({ repo_url: url }), write(url)] } }))
      const [field, alone] = data.events[0].details.input.payloads
      expect(leaks(data)).toEqual([])
      expect([read(field).repo_url, read(alone)]).toEqual([shown, shown])
    })

    it.each([
      'https://github.com/o/r', 'https://github.com/o/r@v1', 'https://git.example/~jo@corp.com/r', 'https://git.example:8443/o/r?by=jo@corp.com',
      'ssh://git@github.com/o/r', 'git@github.com:o/r.git', 'owner/repo', '',
    ])(`${form}: %s stays as it is`, async url => {
      const payloads = [write({ repo_url: url, repository: url }), write(url)]
      const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads } }))
      expect(data.events[0].details.input.payloads).toEqual(payloads)
    })
  }

  // Cutting the URL changes the payload. What is hidden without that cut must stay hidden.
  describe('a payload with such a URL and another secret', () => {
    const shown = (json: string) => {
      const out = (scrubAnswer({ metadata: JSON_META, data: b64(json) }) as any).data
      return out === '[redacted]' ? out : decoded(out)
    }

    it.each([
      ['the same URL in a message, with an escaped tab', { repo_url: RAW[2], message: `clone ${RAW[2]} failed` }],
      ['the same in a list', [RAW[2], `clone ${RAW[2]} failed`]],
      ['a secret on the line after its name', { repo_url: RAW[1], arch_file_content: `## Config\nDB_PASSWORD=\n${PW}\nend` }],
      ['the name of the secret is in the part that is cut', { repo_url: `https://u:p/x?token=\nAB12@${PW}/o/r` }],
      ['a harmless URL that is cut too', { repo_url: 'http://gitserver/o/r@v1', message: `token=\n${PW}` }],
    ])('%s', (_name, input) => {
      expect(leaks({ out: shown(JSON.stringify(input)) })).toEqual([])
    })

    it.each([',', ':', ']', '}'])('a password with a quote and a %s, next to a payload with such a URL', sign => {
      const message = `clone https://u:p\tq"${sign}${PW}@github.com/o/r failed, x={"a":1}`
      const out = shown(JSON.stringify({ inner: b64({ repo_url: RAW[1] }), message }))
      expect(leaks({ out })).toEqual([])
      expect(JSON.parse(out).message).toBe('clone https://[redacted]@github.com/o/r failed, x={"a":1}')
    })

    it('a secret that is a number past 2^53', () => {
      expect(shown(`{"repo_url":"${RAW[1]}","n":98765432109876543210}`)).not.toContain('987654321098')
    })

    it('numbers keep their digits', () => {
      expect(shown(`{"repo_url":"${RAW[1]}","n":9007199254740993}`)).toBe(`{"repo_url":"${SHOWN}","n":9007199254740993}`)
    })
  })

  it('normal text with a URL and a later @ stays as it is', async () => {
    const texts = ['clone of https://github.com: failed, ask jo@corp.com', 'https://a.b/c\n// by jo@corp.com', 'see https://h.invalid/x and mail a@b.c']
    const payloads = texts.flatMap(t => [payload(t), payload({ message: t }), t])
    const data = await getHistory(ev('1', 'E', 'activityTaskCompletedEventAttributes', { result: { payloads }, failure: { message: texts[0] } }))
    expect(data.events[0].details).toEqual({ result: { payloads }, failure: { message: texts[0] } })
  })

  it('a payload that is the plain text of the URL, not JSON', async () => {
    for (const url of RAW) {
      const data = await getHistory(ev('1', 'E', 'activityTaskScheduledEventAttributes', { input: { payloads: [payload(url)] } }))
      expect(leaks(data)).toEqual([])
      expect(decoded(data.events[0].details.input.payloads[0].data).trim()).toBe(SHOWN)
    }
  })

  it('the run itself (GET /workflows/:id) hides it too', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ workflowExecutionInfo: { status: 'Running' }, input: { payloads: [payload({ repo_url: RAW[0] })] } }) })
    const res = await request.get('/v1/workflows/w1').set(AUTH)
    expect(res.status).toBe(200)
    expect(leaks(res.body)).toEqual([])
  })
})

// AUD-API-29: a payload's JSON is cleaned value by value, then its text is checked for what
// only shows there (a secret behind an escape, a number past 2^53). That check, and the one
// of the other base64 offsets, was skipped once a value had changed.
describe('AUD-API-29: a password in one value does not turn off the checks of the whole payload', () => {
  const plainPw = 'https://u:pw@github.com/o/r'
  const shown = (json: string) => decoded((scrubAnswer({ metadata: JSON_META, data: b64(json) }) as any).data)

  it('a secret on the line after its name', () => {
    const out = shown(JSON.stringify({ repo_url: plainPw, arch_file_content: 'DB_PASSWORD=\nHunter2x9Q7\nend' }))
    expect(out).toContain('"https://[redacted]@github.com/o/r"')
    expect(out).toContain('DB_PASSWORD=')
    expect(out).not.toContain('Hunter2x9Q7')
  })

  it('a secret that is a number past 2^53', () => {
    const out = shown(`{"repo_url":"${plainPw}","n":98765432109876543210}`)
    expect(out).toContain('"https://[redacted]@github.com/o/r"')
    expect(out).not.toContain('987654321098')
  })

  it('other numbers keep their digits', () => {
    expect(shown(`{"repo_url":"${plainPw}","n":[9007199254740993,1.0,1e400,-0,7]}`)).toBe('{"repo_url":"https://[redacted]@github.com/o/r","n":[9007199254740993,1.0,1e400,-0,7]}')
  })

  it('base64 of a secret with two chars in front, in base64 that changed at offset 0 too', () => {
    // At offset 0 the text holds a URL password; from the third char on the end reads as another URL.
    const hidden = b64(`xx https://u:${PW}@h.invalid/r`)
    const both = `${b64('//u:pw@h ')}AA${hidden}`
    expect(leaks(scrubAnswer({ data: both }))).toEqual([])
  })

  it('what is hidden already is not hidden again: a payload in a payload stays readable', () => {
    const inner = b64({ token: 'abcd1234', repo_url: plainPw, note: 'kept' })
    const out = JSON.parse(shown(JSON.stringify({ inner, n: 1 })))
    expect(out.n).toBe(1)
    expect(JSON.parse(decoded(out.inner))).toEqual({ token: '[redacted]', repo_url: 'https://[redacted]@github.com/o/r', note: 'kept' })
  })

  it('a URL in one field and an @ in a later one are not read as one password', () => {
    const value = { api_key: 'abcd1234', homepage: 'https://h.invalid', dependencies: { '@types/node': '^24' }, tags: ['https://h.invalid'], by: 'jo@corp.com' }
    expect(shown(JSON.stringify(value, null, 2))).toBe(JSON.stringify({ ...value, api_key: '[redacted]' }))
  })

  it('nesting too deep to read back number by number is cut as before', () => {
    const deep = `${'['.repeat(50_000)}"${GHP}"${']'.repeat(50_000)}`
    expect(shown(deep)).toMatch(/^\[+"\[truncated\]"\]+$/)
  })
})

// AUD-API-30: the check of a payload's text found a secret behind `\n`, but not behind `\r\n`.
describe('AUD-API-30: a secret on the line after its name, in a text with Windows line ends', () => {
  const shown = (value: object) => decoded((scrubAnswer({ metadata: JSON_META, data: b64(value) }) as any).data)

  it.each([
    ['alone', {}],
    ['next to a value that is hidden', { repo_url: 'https://u:pw@github.com/o/r' }],
    ['in a payload whose text is masked in another place', { site: 'https://h.invalid', by: 'jo@corp.com' }],
  ])('it is hidden: %s', (_name, more) => {
    const out = shown({ ...more, t: 'DB_PASSWORD=\r\nHunter2x9Q7\r\nend' })
    expect(out).not.toContain('Hunter2x9Q7')
    expect(JSON.parse(out).t).toBe('DB_PASSWORD=\n[redacted]\nend')
  })

  it('a heading that reads as a secret name does not uncover the line below it', () => {
    expect(shown({ t: 'API keys:\r\nDB_PASSWORD: Hunter2x9Q7' })).not.toContain('Hunter2x9Q7')
  })

  it('payloads in payloads do not make it slow', () => {
    let v: object = { t: 'a\r\nb' }
    for (let i = 0; i < 9; i++) v = { t: 'x\r\ny', p: b64(v) }
    const start = performance.now()
    expect(shown(v)).toBe(JSON.stringify(v))
    expect(performance.now() - start).toBeLessThan(2000)
  })

  it('a known secret that holds an escaped line end itself is still found', () => {
    process.env.API30_PEM_SECRET = 'MIIfake+/line1\\r\\nline2=='
    try {
      expect(shown({ t: 'x MIIfake+/line1\r\nline2==' })).not.toContain('line1')
    } finally { delete process.env.API30_PEM_SECRET }
  })

  it('normal text keeps its line ends', () => {
    const value = { t: 'API key:\r\nset it in the settings\r\nC:\\\\repo\\\r\n' }
    expect(shown(value)).toBe(JSON.stringify(value))
  })
})

describe('R12-1: base64 and text a reader can still decode', () => {
  // Not URL_PW: API17_B64_SECRET is base64 of it, so the env rule alone would hide it.
  const PW2 = 'FakePw2-api17-9876543210'
  const URL2 = `https://v:${PW2}@git.invalid/o/r.git`
  // Its base64 has '/' and '+' inside the password part, so %- or JSON-escaping splits it there.
  const URL3 = 'https://v:FakePw3?>?~api17@git.invalid/r.git'
  const pl = (data: string) => ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ metadata: JSON_META, data }] } })
  const mime = (t: string, every: number, br: string) => b64(t).replace(new RegExp(`(.{${every}})`, 'g'), `$1${br}`)
  it.each([
    ['a base64 run inside a longer string', { message: `failed decoding payload ${b64(URL2)} here` }],
    ['a data: URI', { message: `data:application/json;base64,${b64({ u: URL2 })}` }],
    ['a base64 run after one odd char', { message: `Q${b64(URL2)}` }],
    ['a %-encoded base64 run (padding as %3D)', { m: 'see ' + encodeURIComponent(b64(URL2 + '?a')) }],
    ['JSON-escaped slashes in plain text', { message: JSON.stringify({ u: URL2 }).replace(/\//g, '\\/') }],
    ['a \\u0040 for @ in plain text', { message: '{"u":"https://u:' + PW2 + '\\u0040git.invalid/r"}' }],
    ['a value that is not a scalar under a secret-named key', pl(b64({ password: [PW], token: { value: PW } }))],
    ['a number that is a secret value (digits past 2^53)', pl(b64('{"x":98765432109876543210}'))],
    ['a number that is a secret value, plain', { x: 4503599627370497 }],
    ['MIME base64, LF every 76', pl(mime(JSON.stringify({ repo_url: URL2, pad: 'x'.repeat(80) }), 76, '\n'))],
    ['MIME base64, CRLF every 20', pl(mime(JSON.stringify({ repo_url: URL2 }), 20, '\r\n'))],
    ['base64 with a blank every 4', pl(mime(URL2, 4, ' '))],
    ['base64 plus one junk char (length % 4 == 1)', pl(b64({ repo_url: URL2 }) + 'A')],
    ['two base64 runs, padding between', pl(b64('x') + b64(URL2))],
    ['two chars in front of base64 (length % 4 == 2)', pl('QQ' + b64(URL2))],
    ['Python NaN in the JSON, base64 inside', pl(b64('{"blob":"' + b64(URL2) + '","x":NaN}'))],
    ['Python Infinity in the JSON, \\u0040 for @', pl(b64('{"u":"https://u:' + PW2 + '\\u0040git.invalid/","x":Infinity}'))],
    ['a BOM before the JSON', pl(b64('\uFEFF{"u":"https://u:' + PW2 + '\\u0040git.invalid/"}'))],
    ['cut-off JSON', pl(b64('{"u":"https://u:' + PW2 + '\\u0040git.invalid/o"'))],
    ['base64 of base64 with a trailing newline', pl(b64(b64(URL2) + '\n'))],
    ['base64 of text holding a base64 run', pl(b64('value is ' + b64(URL2) + ' ok'))],
    ['a URL with a password as a key, outside any payload', { [URL2]: 'row' }],
    ['a token across the first 8192-char window edge', { m: 'a '.repeat(4095) + GHP + ' tail' + ' b'.repeat(5000) }],
    ['a base64 run that decodes to bytes (not UTF-8) holding the URL', { m: 'see ' + Buffer.concat([Buffer.from([0xff, 0xfe, 0x80]), Buffer.from(URL2)]).toString('base64') + ' end' }],
    ['%-encoding that splits a base64 run inside the password', { m: 'see ' + encodeURIComponent(b64(URL3)) }],
    ['JSON-escaped slashes that split a base64 run', { m: JSON.stringify({ d: b64(URL3) }).replace(/\//g, '\\/') }],
    ['a BOM before JSON with a list under a secret-named key', pl(b64('\uFEFF' + JSON.stringify({ password: ['shortpw1'] })))],
    ['a short base64 run (12-59 chars) inside text', { m: 'x ' + b64('https://u:shortpw1@h') + ' y' }],
    ['a duplicate key in decoded JSON hides a base64 run', pl(b64('{"a":"' + b64(URL2) + '","a":"x"}'))],
    ['an env secret made of base64 chars, then base64 at another offset', pl('envsecretapi17abcdef12' + b64(URL2 + 'abc').replace(/=+$/, ''))],
    ['base64 inside bytes that are not text, in a run', { message: 'see ' + Buffer.concat([Buffer.from([1, 2, 3]), Buffer.from(' ' + b64(URL2) + ' ')]).toString('base64') + ' end' }],
    ['%-encoded JSON escapes', { message: `clone https:%5C/%5C/v:${PW2}@git.invalid/x failed` }],
    ['a long password cut at 8192 chars', { m: 'x '.repeat(3900) + 'https://oauth2:' + PW2 + 'A'.repeat(600) + '@gitlab.invalid/x' }],
    ['userinfo longer than the window overlap', { m: 'x'.repeat(8000) + 'https://' + 'u'.repeat(5000) + ':' + PW2 + '@git.invalid/' }],
  ])('%s', async (_name, attrs) => {
    const data = 'eventId' in (attrs as any) ? await getHistory(attrs) : await getHistory(ev('1', 'E', 'workflowExecutionFailedEventAttributes', attrs))
    expect(leaks(data)).toEqual([])
  })
})

describe('R12-1: the other workflow answers use the same rule', () => {
  const info = (extra: any = {}) => ({ ok: true, status: 200, json: async () => ({
    workflowExecutionInfo: { execution: { workflowId: 'w1', runId: 'r1' }, type: { name: 'T' }, status: 'WORKFLOW_EXECUTION_STATUS_FAILED', startTime: '2026-12-17T10:00:00Z',
      failure: { message: `clone of ${URL_PW}`, cause: { message: 'c', encodedAttributes: payload({ u: URL_PW }), applicationFailureInfo: { details: { payloads: [payload(START)] } } } } },
    input: { payloads: [payload(START)] }, result: { payloads: [payload(START)] }, memo: { fields: { m: payload(URL_PW) } }, ...extra,
  }) })

  it.each(['/v1/workflows/w1', '/v1/workflows/status?id=w1'])('GET %s', async (path) => {
    mockFetch.mockResolvedValue(info())
    const res = await request.get(path).set(AUTH)
    expect(res.status).toBe(200)
    expect(res.body.data.workflowId).toBe('w1')
    expect(res.body.data.failure.message).toBe('clone of https://[redacted]@git.invalid/org/r.git')
    expect(leaks(res.body)).toEqual([])
  })

  it('GET /v1/workflows: nextPageToken is sent back unchanged', async () => {
    const TOKEN = 'CiQKEGludmVzdGlnYXRlLXNpbmdsZRIQ+/Abc=='
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ executions: [], nextPageToken: TOKEN }) })
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.body.data.nextPageToken).toBe(TOKEN)
  })

  it('GET /v1/workflows?enrichFailed=true: failure causes', async () => {
    mockFetch.mockImplementation(async (url: string) => String(url).includes('/workflows?')
      ? { ok: true, status: 200, json: async () => ({ executions: [{ execution: { workflowId: 'w1', runId: 'r1' }, type: { name: 'T' }, status: 'WORKFLOW_EXECUTION_STATUS_FAILED', startTime: '2026-12-17T10:00:00Z' }] }) }
      : info())
    const res = await request.get('/v1/workflows?enrichFailed=true').set(AUTH)
    expect(res.status).toBe(200)
    expect(res.body.data.executions[0].failure.cause.encodedAttributes).toBeDefined()
    expect(leaks(res.body)).toEqual([])
  })
})

// Review of 2026-12-24: past the limit an event's id, time and name were '[truncated]' too, and the
// run page of the UI failed on the time. Only payload text may be given up.
describe('scrubAnswer(): a long history keeps what a run page is drawn from', () => {
  const TIME = '2026-12-24T10:00:00.123456789Z'
  const event = (id: number, data: unknown, name = 'save_to_arch_hub') => ({
    eventId: String(id), eventTime: TIME, eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
    details: { activityType: { name }, scheduledEventId: String(id - 1), input: { payloads: [payload(data)] } },
  })
  const STEP = { context_dict: { repo_name: 'is-odd', step_name: 'APIs' } }
  const wiki = (chars: number) => ({ arch_file_content: 'The service reads its config. '.repeat(chars / 30), cleanup: { cleaned_paths: ['/tmp/r'] } })
  const wikis = (n: number, chars: number) => Array.from({ length: n }, (_, i) => event(i + 1, wiki(chars)))
  const withoutPayload = (e: any) => ({ ...e, details: { ...e.details, input: undefined } })

  it('ids, times, types, names and small payloads stay; only big payloads are cut, and marked', () => {
    const events = [...wikis(40, 600_000), event(41, STEP, 'analyze_with_claude_context')]
    const out = scrubAnswer({ events }).events
    expect(out.map(withoutPayload)).toEqual(events.map(withoutPayload))
    expect(out[40]).toEqual(events[40])
    expect(out[39].details.input.payloads[0].data).toBe('[truncated]')
  }, 20_000)

  it('a history of 60,000 events keeps the id of the last one', () => {
    const events = Array.from({ length: 60_000 }, (_, i) => ({ eventId: String(i), eventTime: `2026-12-24T10:00:00.${i}Z`, eventType: 'E' }))
    expect(scrubAnswer({ events }).events.at(-1)).toEqual(events.at(-1))
  }, 20_000)

  it('a name is whole also when the limit is reached right in front of it', () => {
    // Sizes around the limit, so that the name is checked with nearly nothing left.
    const name = 'write_analysis_result_activity'
    for (let left = 0; left < 200; left += 5) {
      const out = scrubAnswer({ events: [{ details: { note: '. '.repeat((LIMIT - left) / 2) } }, { eventType: name }] })
      expect(out.events[1]).toEqual({ eventType: name })
    }
  }, 60_000)

  it('a secret in a name or a small payload past the limit is still hidden', () => {
    const late = { ...event(41, START, GHP), note: URL_PW, token: 'opensesame', [GHP]: 1 }
    const out = scrubAnswer({ events: [...wikis(40, 600_000), late] })
    expect(out.events[40].details.activityType.name).toBe('[redacted]')
    expect(leaks(out)).toEqual([])
    expect(JSON.stringify(out)).not.toContain('opensesame')
  }, 20_000)

  it('60 results of 50,000 characters with a hidden value stay readable, as before both checks ran', () => {
    const out = scrubAnswer({ events: wikis(60, 50_000) }).events
    const texts = out.map(e => JSON.parse(decoded(e.details.input.payloads[0].data)).arch_file_content)
    expect(texts.filter(t => t !== wiki(50_000).arch_file_content)).toEqual([])
  }, 20_000)

  it('a payload whose values are small next to its text stays readable, with only the password hidden', () => {
    const rows = Array.from({ length: 90_000 }, (_, line) => ({ path: 'main', kind: 'function', lang: 'python', line }))
    const out = scrubAnswer(payload({ repo_url: URL_PW, rows }))
    expect(JSON.parse(decoded(out.data))).toEqual({ repo_url: 'https://[redacted]@git.invalid/org/r.git', rows })
  }, 20_000)

  it('a payload of more than 100,000 strings shows its start', () => {
    const out = JSON.parse(decoded(scrubAnswer(payload(Array.from({ length: 100_100 }, (_, i) => `item ${i} src/components/foo`))).data))
    expect(out[0]).toBe('item 0 src/components/foo')
    expect(out.at(-1)).toBe('[truncated]')
  }, 20_000)

  it('a short failure message past the limit is not taken for a secret', () => {
    const message = '50%20done in C:\\new\n' + Array.from({ length: 18 }, (_, i) => `src/components/module${i}/handlers/index.ts`).join('\n')
    const out = scrubAnswer({ events: [...wikis(40, 600_000), { details: { failure: { message } } }] })
    expect(out.events[40]).toEqual({ details: { failure: { message } } })
  }, 20_000)
})

describe('scrubAnswer(): cost stays bounded', () => {
  it('past 8 MiB of strings the rest is [truncated]', () => {
    const big = 'a, '.repeat(1_000_000)
    const out = scrubAnswer(Array.from({ length: 4 }, () => big))
    expect(out[1]).toBe(big)
    expect(out[3]).toBe('[truncated]')
  }, 20_000)

  it('a base64 run past the 8 MiB budget counts as a secret', () => {
    const big = 'a, '.repeat(2_796_169)
    const out = scrubAnswer([big, 'see: ' + b64(URL_PW + '?zz')])
    expect(out[0]).toBe(big)
    expect(out[1]).toBe('[redacted]')
  }, 20_000)

  it('past 100k strings the rest of a payload is [truncated], not scrubbed', () => {
    const words = Array.from({ length: 150_000 }, (_, i) => i === 0 ? URL_PW : `w.${i}`)
    const out = JSON.parse(decoded(scrubAnswer(payload(words)).data))
    expect(out[0]).toBe('https://[redacted]@git.invalid/org/r.git')
    expect(out[99_000]).toBe("w.99000")
    expect(out[149_999]).toBe('[truncated]')
  }, 20_000)

  // Timings are printed for the PR body; the bounds are loose so a slow CI box passes.
  const time = (name: string, value: unknown) => {
    const t = performance.now()
    scrubAnswer(value)
    const ms = performance.now() - t
    console.log(`[timing] ${name}: ${ms.toFixed(0)} ms`)
    return ms
  }
  it.each([
    ['one 4 MB base64 payload of JSON with many URLs', () => payload({ urls: Array.from({ length: 30_000 }, (_, i) => `${URL_PW}?${i}`) })],
    ['one 4 MB base64 payload of plain text "//a" runs', () => ({ data: b64('//a'.repeat(1_000_000)) })],
    ['one 4 MB base64 payload of "%41" runs', () => ({ data: b64('%41'.repeat(1_000_000)) })],
    ['one 4 MB base64 payload of "token=" pairs', () => ({ data: b64('token=aaaa '.repeat(300_000)) })],
    ['20k events, each with a small payload', () => Array.from({ length: 20_000 }, (_, i) => ({ eventId: String(i), eventType: 'E', details: { input: { payloads: [payload({ i, repo_url: URL_PW })] } } }))],
    ['base64 nested 40 times', () => { let s = 'x'.repeat(64); for (let i = 0; i < 40; i++) s = b64(s); return { data: s.slice(0, 4_000_000) } }],
    ['100k short base64-shaped words', () => Array.from({ length: 100_000 }, (_, i) => `Word${i}abc`)],
    ['3 MB plain text of "a"x63 + ":," (PAIR start positions)', () => ('a'.repeat(63) + ':,').repeat(46_000)],
    ['the same in a base64 payload', () => ({ data: b64(('a'.repeat(63) + ':,').repeat(46_000)) })],
    ['3 MB of "%25" (nested %-decoding)', () => '%25'.repeat(1_000_000)],
    ['3 MB of "Bearer "', () => 'Bearer '.repeat(430_000)],
    ['3 MB of "//" + 8000 chars with no @', () => ('//' + 'a'.repeat(8000) + ' ').repeat(375)],
    ['2M zeros in a plain array', () => new Array(2_000_000).fill(0)],
    ['700k distinct numbers', () => Array.from({ length: 700_000 }, (_, i) => i * 1.5)],
    ['4 MB of "="', () => '='.repeat(4_000_000)],
    ['4 MB of "a="', () => 'a='.repeat(2_000_000)],
    ['a JSON payload with 40k keys', () => ({ data: b64(Object.fromEntries(Array.from({ length: 40_000 }, (_, i) => ['a'.repeat(50) + i, 'a'.repeat(20) + ':,']))) })],
  ])('%s', (name, make) => {
    expect(time(name, make())).toBeLessThan(10_000)
  }, 20_000)
})

// Review of 2026-12-19: the rule hid harmless ids and text that the answers sent whole before.
describe('R12-1: a workflow id comes back whole', () => {
  const IDS = [
    'investigate-single-sk-learn-pipeline-1797692000',
    'investigate-single-repo-sk-api-gateway',
    'task-sk-learn-pipeline-run',
    'investigate-single-ghp_abcdefgh12345678-1797692000',
    'investigate-single-token=abcd1234-key:abcd1234',
    'investigate-single-ssh://git@github.com/o/r-1797692000',
  ]
  const info = (workflowId: string) => ({ ok: true, status: 200, json: async () => ({
    workflowExecutionInfo: { execution: { workflowId, runId: 'r1' }, type: { name: 'T' }, status: 'WORKFLOW_EXECUTION_STATUS_RUNNING', startTime: '2026-12-17T10:00:00Z' },
  }) })

  it.each(IDS)('GET /v1/workflows: %s', async (workflowId) => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ executions: [{ execution: { workflowId, runId: 'r1' }, type: { name: 'T' }, status: 'WORKFLOW_EXECUTION_STATUS_RUNNING', startTime: '2026-12-17T10:00:00Z' }] }) })
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.body.data.executions[0].workflowId).toBe(workflowId)
  })

  it.each(IDS)('GET /v1/workflows/:id and /status: %s', async (workflowId) => {
    mockFetch.mockResolvedValue(info(workflowId))
    const byId = await request.get(`/v1/workflows/${encodeURIComponent(workflowId)}`).set(AUTH)
    expect(byId.body.data.workflowId).toBe(workflowId)
    const status = await request.get(`/v1/workflows/status?id=${encodeURIComponent(workflowId)}`).set(AUTH)
    expect(status.body.data.workflowId).toBe(workflowId)
  })

  it.each(IDS)('GET /v1/workflows/:id/history: %s', async (workflowId) => {
    const attrs = { workflowId, workflowExecution: { workflowId, runId: 'r1' }, parentWorkflowExecution: { workflowId, runId: 'r0' } }
    const data = await getHistory(ev('1', 'E', 'startChildWorkflowExecutionInitiatedEventAttributes', attrs))
    expect(data.events[0].details).toEqual(attrs)
  })

  it('an id that holds a URL password comes back without it', async () => {
    const workflowId = `investigate-single-${URL_PW}-1797692000`
    mockFetch.mockResolvedValue(info(workflowId))
    const res = await request.get('/v1/workflows/w1').set(AUTH)
    expect(res.body.data.workflowId).toBe('investigate-single-https://[redacted]@git.invalid/org/r.git-1797692000')
    expect(leaks(res.body)).toEqual([])
  })

  it('a workflowId key inside a payload gets the whole rule', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [payload({ workflowId: GHP })] } }))
    expect(leaks(data)).toEqual([])
  })
})

describe('R12-1: text that holds no secret comes back whole', () => {
  const HARMLESS = [
    "KeyError: 'repo_name'",
    "KeyError: 'api_hl_overview_1'",
    'botocore.exceptions.TokenRetrievalError: Error when retrieving token from sso',
    'The service uses Basic authentication and a basic middleware pipeline.',
    'Bearer tokens are checked by the gateway. Use Bearer Authentication.',
    'ssh://git@github.com/org/repo.git',
    'Set API_KEY=your-key-here in .env',
    'Set `API_KEY=your-key-here` in `.env`, then `token: <token>`.',
    'interface Login { password: string }',
    '<li key={item.id}>',
    'JWT token: validated by middleware',
    'secretKey: process.env.SECRET_KEY',
    'sk-learn-pipeline',
    'the repo sk-api-gateway-v2 and sk-learn-pipeline-1797692000',
  ]
  it.each(HARMLESS)('%s', (text) => {
    expect(scrubAnswer({ failure: { message: text } })).toEqual({ failure: { message: text } })
    const inPayload = payload({ repo_name: text, result: text })
    expect(scrubAnswer(inPayload)).toEqual(inPayload)
    const long = `${'word '.repeat(2000)}${text}`
    expect(scrubAnswer(long)).toBe(long)
  })

  it.each([
    ['a pair with a made-up value', 'login failed: password=hunter2', 'hunter2'],
    ['a pair with a quoted value', "api_key: 'Abc123def'", 'Abc123def'],
    ['a pair under an error-like name with no Error at its end', 'ErrorToken: abc12345', 'abc12345'],
    ['a Basic credential', 'Authorization: Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA'],
    ['a Basic credential of letters only', 'Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['a Bearer token', 'sent Bearer abc123def456ghi789', 'abc123def456ghi789'],
    ['a provider key', 'key sk-ant-api03-AbCd1234efgh5678 was used', 'AbCd1234efgh5678'],
    ['a provider key of one random part', 'key sk-abcdef0123456789abcdef was used', 'abcdef0123456789abcdef'],
    ['a token as the only userinfo', 'clone https://tok123abc@git.invalid/o/r', 'tok123abc'],
    ['a user named git with a password', 'clone ssh://git:shortpw1@git.invalid/o/r', 'shortpw1'],
  ])('still hidden: %s', (_name, text, secret) => {
    expect(JSON.stringify(scrubAnswer({ failure: { message: text } }))).not.toContain(secret)
    expect(decoded((scrubAnswer(payload({ note: text })) as any).data)).not.toContain(secret)
    const long = scrubAnswer(`${'word '.repeat(2000)}${text}`)
    expect(long).not.toContain(secret)
  })
})

describe('R12-1: a masked answer keeps its shape', () => {
  it('a masked payload that needed no padding gets the padding its new length needs', () => {
    const data = b64({ token: ' S3cretPw' })
    expect(data).toHaveLength(28)
    const out = (scrubAnswer({ metadata: JSON_META, data }) as any).data
    expect(out).toBe(Buffer.from('{"token":"[redacted]"}').toString('base64'))
    expect(out.length % 4).toBe(0)
  })

  it('a __proto__ key is kept', () => {
    const value = JSON.parse('{"__proto__":{"x":1},"constructor":"c","a":1}')
    expect(JSON.stringify(scrubAnswer(value))).toBe('{"__proto__":{"x":1},"constructor":"c","a":1}')
    expect(({} as any).x).toBeUndefined()
  })
})

// Found by a fresh breaker of the fixes above: shapes the narrower answer rule let through.
describe('R12-1: the narrower answer rule still hides made-up values', () => {
  it.each([
    ['an error name before a made-up key', "KeyError: 'a8f5f167f44f4964e6c998dee827110c'", 'a8f5f167f44f4964e6c998dee827110c'],
    ['an error name before a JWT', 'InvalidTokenError: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIzNDU2', 'eyJzdWIiOiIxIn0'],
    ['an error name before a password', 'passwordError=S3cretPw9xQ77', 'S3cretPw9xQ77'],
    ['an sk- key in short parts', 'key sk-Ab3dE7g-Xy9zQ2w-Lm4nP6r used', 'Xy9zQ2w'],
    ['an sk- key of digits', 'key sk-12345678901234567890 used', '12345678901234567890'],
    ['an sk- key of small letters', 'key sk-abcdefghijklmnopqrstuvwx used', 'abcdefghijklmnopqrstuvwx'],
    ['an sk- key with a part in capitals', 'key sk-live-1234567890-ABCDEFGHIJKL used', 'ABCDEFGHIJKL'],
    ['an AWS key id glued to an sk- name', 'see sk-foo-AKIAQWERTYUIOPASDFGH now', 'AKIAQWERTYUIOPASDFGH'],
    ['a pair value of 16 small letters', 'token=qzxwvkjhgfpmnbtr', 'qzxwvkjhgfpmnbtr'],
    ['a pair value of 16 capitals', 'api_key: QWERTYUIOPASDFGH', 'QWERTYUIOPASDFGH'],
    ['a Bearer token of small letters', 'Bearer qzxwvkjhgfpmnbtrqzxw', 'qzxwvkjhgfpmnbtrqzxw'],
  ])('%s', (_name, text, secret) => {
    expect(JSON.stringify(scrubAnswer({ failure: { message: text } }))).not.toContain(secret)
    expect(decoded((scrubAnswer(payload({ note: text })) as any).data)).not.toContain(secret)
  })

  it('a workflowId key in a payload sent as the JSON value itself gets the whole rule', async () => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', { input: { payloads: [{ workflowId: GHP }] }, memo: { fields: { workflowId: `token=${PW}` } } }))
    expect(leaks(data)).toEqual([])
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({
      workflowExecutionInfo: { execution: { workflowId: 'w1', runId: 'r1' }, type: { name: 'T' }, status: 'WORKFLOW_EXECUTION_STATUS_RUNNING', startTime: '2026-12-17T10:00:00Z' },
      input: [{ workflowId: GHP }], result: { workflowId: GHP }, memo: { fields: { workflowId: `token=${PW}` } },
    }) })
    const res = await request.get('/v1/workflows/w1').set(AUTH)
    expect(res.body.data.workflowId).toBe('w1')
    expect(leaks(res.body)).toEqual([])
  })
})

// Found by a second fresh breaker.
describe('R12-1: second round on the narrower answer rule', () => {
  it.each([
    ['an error name before short made-up parts', 'TokenError: Ab3dE7g-Xy9zQ2w-Lm4nP6r', 'Xy9zQ2w'],
    ['an error name before a password with signs', 'passwordError=S3cret!Pw9xQ7', 'S3cret!Pw9xQ7'],
    ['an error name before base64 with signs', 'SecretException: Zx9/Qw3+Er5/Ty7+Ui1/Op2=', 'Qw3+Er5'],
    ['an error name before a short password', 'password_Error=hunter2', 'hunter2'],
    ['signs around a word', 'password=!!##$$%%^^**Ab', '^^**Ab'],
    ['a word and a sign', 'passwd: evfbmyj@', 'evfbmyj@'],
    ['letters that are not ASCII', 'password=пароль-x', 'пароль'],
    ['a Bearer value of signs and a word', 'Bearer ~~~~++++////abc', '////abc'],
    ['a Basic value with padding', 'Basic QZXWVKJHGFPM==', 'QZXWVKJHGFPM'],
    ['16 letters with a first capital', 'token=Qqzxwvkjhgfpmnbt', 'Qqzxwvkjhgfpmnbt'],
    ['an sk- key of number groups', 'key sk-918273645546-372819018273-645546372819 used', '372819018273'],
    ['an sk- key of letter and digit parts', 'key sk-d48-a34-s2-b85-k9 used', 'a34-s2'],
  ])('still hidden: %s', (_name, text, secret) => {
    expect(JSON.stringify(scrubAnswer({ failure: { message: text } }))).not.toContain(secret)
    expect(decoded((scrubAnswer(payload({ note: text })) as any).data)).not.toContain(secret)
  })

  it.each([
    'sk-learn-pipeline is ready now for analysis',
    'analysis of org-sk-learn-pipeline finished',
    'investigate-single-repo-sk-api-gateway was cancelled',
    'Workflow investigate-single-sk-learn-pipeline-1797692000 timed out',
  ])('a sentence of words, blanks and dashes stays whole: %s', (text) => {
    expect(scrubAnswer({ failure: { message: text } })).toEqual({ failure: { message: text } })
  })

  it.each([
    ['details sent as the JSON value itself', { details: [{ workflowId: GHP }] }],
    ['failure details', { failure: { applicationFailureInfo: { details: [{ workflowId: GHP }] } } }],
    ['heartbeat details', { lastHeartbeatDetails: [{ workflowId: GHP }] }],
    ['search attributes', { searchAttributes: { workflowId: GHP } }],
    ['an update outcome', { outcome: { success: [{ workflowId: GHP }] } }],
    ['signal args', { args: [{ workflowId: GHP }] }],
  ])('a workflowId key that is not Temporal\'s own is not kept: %s', async (_name, attrs) => {
    const data = await getHistory(ev('1', 'E', 'workflowExecutionStartedEventAttributes', attrs))
    expect(leaks(data)).toEqual([])
    expect(leaks(scrubAnswer({ workflowId: 'w1', ...attrs }))).toEqual([])
  })

  it('a long run of kept pairs costs no more than its length', () => {
    const text = 'pat_Error='.repeat(819)
    const t = performance.now()
    for (let i = 0; i < 20; i++) scrubAnswer({ failure: { message: text + i } })
    expect(performance.now() - t).toBeLessThan(1000)
  })
})

// Found by the final review: a search for a token cut by a blank read the text with its
// blanks taken out, so a word ending in `sk-` (`task-`, `ask-`) started a "token" there.
// Two fresh breakers then showed no narrower rule keeps every name-then-id sentence whole
// (`sk-e2e <uuid>`), so a cut token is not looked for at all: these rows guard that.
describe('R12-1: a sentence of words and blanks is not a split token', () => {
  const TEXTS = [
    'Workflow investigate-single-ask-cli-1797692000 was Terminated',
    'Activity task-timeout after 30 seconds on Worker',
    'No worker polling task-queue reposwarm-Worker1',
    'Workflow task-Queue1 timed out',
    'Cloning ask-cli into workDir1',
    'Investigate ask-cli Round 12',
    'Disk-usage Report 2024',
    'Risk-assessment Overview v2',
    'high p_value threshold reached',
    'using hp_laserjet2000 driver',
    'Flask-SQLAlchemy 3 is required',
    'ASIA PACIFIC REGION DATACENTER',
    'ASIA DATACENTER01 UNREACHABLE',
    'sk-learn-pipeline-1797692000 Terminated',
    'sk-learn Pipeline 2 failed',
    // Found by the fresh breaker of the mend: a name, then an id.
    'Cloned repo sk-api 3f220296-3fa6-1457-9405-263267b0c583 on worker',
    'sk-learn 9fceb02d0ae598e95dc970b74767f19372d61af8',
    'sk-learn-pipeline 2026-12-19T10-54-07Z',
    'sk-api-v2 3f220296-3fa6-1457-9405-263267b0c583',
    'REGION ASIA 0A1B2C3D4E5F6789',
    'ASIAPAC 1797692000123',
    'glpat-check 4b8060df-3a2a-173b-cf7e-12e58d1d8179',
    'eu-west-2/glpat-check i-0e67060500b01aac3',
    'ghp_token 2026-12-19T10-22-07Z',
    // Found by the second fresh breaker.
    'Cloning sk-e2e 3f220296-5a1b-4c7d-9e2f-0123456789ab',
    'sk-arm64 4f9d2c1a8b7e6d5c4b3a29181716151413121110 checkout failed',
    'sk-k8s reposwarm-worker-7d9f8b6c5d-x2x4q',
    'BRANCH=feature/sk-i18n 4f9d2c1a8b7e6d5c4b3a29181716151413121110',
    'glpat-v2 ResourceNotFoundException',
    'sk-iOS WorkflowExecutionTimedOutFailure',
    'sk- 3f220296-5a1b-4c7d-9e2f-0123456789ab',
    's k-means-clustering-run-20261219-4f9d2c1a8b7e',
  ]
  it.each(TEXTS)('%j stays whole, also inside a payload', text => {
    expect(scrubAnswer({ failure: { message: text }, memo: { note: text } })).toEqual({ failure: { message: text }, memo: { note: text } })
    const p = payload({ title: text })
    expect(scrubAnswer(p)).toEqual(p)
  })

  it('two such keys stay two keys', () => {
    const memo = { 'task-queue Worker 1': 'a', 'disk-usage Report 2': 'b' }
    expect(scrubAnswer({ memo })).toEqual({ memo })
  })

  it('words that, joined, spell a cookie value stay whole', () => {
    expect(scrubAnswer({ note: 'switch to dark mode now' }, { headers: { cookie: 'theme=darkmode' } } as any)).toEqual({ note: 'switch to dark mode now' })
    expect(scrubAnswer({ note: 'run 12 ab34cd on node' }, { headers: { cookie: 'sid=12ab34cd' } } as any)).toEqual({ note: 'run 12 ab34cd on node' })
  })

  it('the history route sends such a failure text whole', async () => {
    const data = await getHistory(ev('9', 'EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED', 'workflowExecutionTerminatedEventAttributes', { failure: { message: TEXTS[0] }, reason: TEXTS[1] }))
    expect(data.events[0].details).toMatchObject({ failure: { message: TEXTS[0] }, reason: TEXTS[1] })
  })
})

describe('R12-1: a huge string of base64 characters and blanks does not throw', () => {
  const prose = 'see task-queue ' + 'the worker reads the repo and writes notes '.repeat(186046)
  const SHAPES: [string, string][] = [
    ['prose', prose],
    ['sk- and blanks', 'sk- '.repeat(2_000_000)],
    ['sk- then words', 'sk-' + 'abc def '.repeat(1_000_000)],
    ['ghp_ then words', 'ghp_' + 'abc def '.repeat(1_000_000)],
    ['glpat- then words', 'glpat-' + 'abc def_ '.repeat(888_888)],
    ['AKIA then words', 'AKIA' + 'ABC DEF '.repeat(1_000_000)],
    ['many sk- in one word', 'x' + 'sk-'.repeat(2_666_666) + ' y'],
  ]
  it.each(SHAPES)('%s, 8 MB', (_name, text) => {
    expect(() => scrubAnswer({ failure: { message: text } })).not.toThrow()
  })

  // One base64 run of 7.5 MB or more inside other text: the run search ran out of regex stack.
  it.each([
    ['a pair with a long value', 'msg=' + 'ab'.repeat(4_000_000)],
    ['a word after a dot', 'x.' + 'aB3'.repeat(2_666_666)],
    ['a URL user part', '//' + 'a'.repeat(8_000_000) + '@h'],
    ['sk- over and over', 'sk-'.repeat(2_666_666) + ' y'],
  ])('%s, 8 MB, as a value and as a key', (_name, text) => {
    expect(() => scrubAnswer({ failure: { message: text } })).not.toThrow()
    expect(() => scrubAnswer({ memo: { [text]: 1 } })).not.toThrow()
  })

  it('the history route answers 200, not 500', async () => {
    const data = await getHistory(ev('9', 'E', 'workflowExecutionFailedEventAttributes', { failure: { message: prose } }))
    expect(typeof data.events[0].details.failure.message).toBe('string')
  })
})
