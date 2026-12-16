// AWS e2e run 5 (2026-12-16) bugs in the API: R5-3 (wiki and URL-started
// runs), R3-8 (/workers and /health on a remote worker), R5-6 (expected 503s
// logged as errors), R5-7 (no nextPageToken on /workflows).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { lines, table, fetchRoutes, tableFault, AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api12-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'info'
  return {
    lines: [] as string[],
    table: [] as Record<string, any>[],
    fetchRoutes: [] as [RegExp, (url: string) => any][],
    tableFault: { get: undefined as any },
    AUTH_TOKEN: 'api12-test-bearer-0123456789',
  }
})

// The real pino, writing into `lines`.
vi.mock('pino', async (importOriginal) => {
  const real: any = await importOriginal()
  const create = (opts: any) => real.default(opts, { write: (s: string) => { lines.push(s) } })
  return { default: Object.assign(create, real.default) }
})
vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))

// A small table: Scan applies the filters the API sends (repo list, one
// prefix, several prefixes OR'd, a step), Get reads by key.
vi.mock('@aws-sdk/lib-dynamodb', () => {
  const scan = (p: any) => {
    const v = p.ExpressionAttributeValues || {}
    const f = String(p.FilterExpression || '')
    let rows = table
    if (f.includes('#sk = :zero')) rows = rows.filter(r => r.analysis_timestamp === 0)
    if (v[':prefix'] !== undefined) rows = rows.filter(r => r.repository_name.startsWith(v[':prefix']))
    const ors = Object.keys(v).filter(k => /^:p\d+$/.test(k)).map(k => v[k])
    if (ors.length) rows = rows.filter(r => ors.some(x => r.repository_name.startsWith(x)))
    if (v[':step'] !== undefined) rows = rows.filter(r => r.step_name === v[':step'])
    if (p.Limit) rows = rows.slice(0, p.Limit)
    return { Items: rows.map(r => ({ ...r })) }
  }
  const send = async (cmd: any) => {
    if (cmd._type === 'Scan') return scan(cmd)
    if (cmd._type === 'Get' && tableFault.get) throw tableFault.get
    if (cmd._type === 'Get') return { Item: table.find(r => r.repository_name === cmd.Key.repository_name && r.analysis_timestamp === cmd.Key.analysis_timestamp) }
    return {}
  }
  const cmd = (t: string) => vi.fn().mockImplementation(function (p: any) { return { _type: t, ...p } })
  return {
    DynamoDBDocumentClient: { from: () => ({ send }) },
    ScanCommand: cmd('Scan'), GetCommand: cmd('Get'), PutCommand: cmd('Put'), DeleteCommand: cmd('Delete'), QueryCommand: cmd('Query'), UpdateCommand: cmd('Update'),
  }
})
const mockFetch = vi.fn(async (url: string) => {
  for (const [re, answer] of fetchRoutes) if (re.test(url)) return answer(url)
  return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' }
})
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { forgetWorkerEvidence, freshPoll } from '../../src/services/worker-evidence.js'
import { requestErrorObject } from '../../src/middleware/logger.js'
import { scrub, scrubDecoded } from '../../src/middleware/scrub.js'
import { docItemRepo } from '../../src/services/dynamodb.js'
import { docRepoName, nameKey, nameRuleError, keyDocName, docKey } from '../../src/utils/repo-key.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
const fail = (status: number, text = 'upstream said no') => ({ ok: false, status, json: async () => ({}), text: async () => text })

beforeEach(() => {
  lines.length = 0
  table.length = 0
  fetchRoutes.length = 0
  tableFault.get = undefined
  mockFetch.mockClear()
  forgetWorkerEvidence()
  for (const k of ['ECS_CONTAINER_METADATA_URI_V4', 'ECS_CONTAINER_METADATA_URI', 'KUBERNETES_SERVICE_HOST']) delete process.env[k]
})

const repo = (name: string, url: string) => table.push({ repository_name: name, analysis_timestamp: 0, url, source: 'GitHub', enabled: true })
const doc = (name: string, step: string, content: string, created = '2026-12-16T06:10:00Z', suffix = 'abc123_v3') =>
  table.push({ repository_name: `_result_${name}_${step}_${suffix}`, analysis_timestamp: 1797401000 + table.length, step_name: step, result_content: content, created_at: created })

// ─── R5-3 ──────────────────────────────────────────────────────────────

describe('R5-3: docs of runs started with a URL are in the wiki', () => {
  it('docs saved under a full URL (before this change) are listed and served under the repo key name', async () => {
    doc('https://github.com/chalk/strip-ansi', 'hl_overview', '# strip-ansi overview')
    doc('https://github.com/chalk/strip-ansi', 'APIs', '# strip-ansi apis')
    const list = await request.get('/v1/wiki').set(AUTH)
    expect(list.status).toBe(200)
    expect(list.body.data.repos.map((r: any) => r.name)).toEqual(['github.com~chalk~strip-ansi'])
    expect(list.body.data.repos[0].sectionCount).toBe(2)

    const idx = await request.get('/v1/wiki/github.com~chalk~strip-ansi').set(AUTH)
    expect(idx.status).toBe(200)
    expect(idx.body.data.sections.map((s: any) => s.id).sort()).toEqual(['APIs', 'hl_overview'])
    const raw = await request.get('/v1/wiki/github.com~chalk~strip-ansi/raw').set(AUTH)
    expect(raw.status).toBe(200)
    expect(raw.text).toContain('# strip-ansi overview')
    expect(raw.text).toContain('# strip-ansi apis')
    const sec = await request.get('/v1/wiki/github.com~chalk~strip-ansi/APIs').set(AUTH)
    expect(sec.body.data.content).toBe('# strip-ansi apis')
  })

  it('the URL itself, percent-encoded in one segment, also finds them (API direct; the UI proxy refuses a "/")', async () => {
    doc('https://github.com/chalk/strip-ansi', 'hl_overview', '# by url')
    for (const asked of ['https://github.com/chalk/strip-ansi', 'https://github.com/Chalk/Strip-Ansi.git', 'https://www.github.com/chalk/strip-ansi/']) {
      const res = await request.get(`/v1/wiki/${encodeURIComponent(asked)}/raw`).set(AUTH)
      expect(res.status).toBe(200)
      expect(res.text).toContain('# by url')
    }
  })

  it('new runs ("~" name), old runs (URL) and a registered name of one repo are one wiki entry under the registered name', async () => {
    repo('strip', 'https://github.com/chalk/strip-ansi.git')
    doc('https://github.com/chalk/strip-ansi', 'APIs', 'old url doc', '2026-12-16T06:00:00Z')
    doc('github.com~chalk~strip-ansi', 'APIs', 'new tilde doc', '2026-12-16T07:00:00Z')
    doc('strip', 'hl_overview', 'registered doc', '2026-12-16T06:30:00Z')
    const list = await request.get('/v1/wiki').set(AUTH)
    expect(list.body.data.repos).toEqual([expect.objectContaining({ name: 'strip', sectionCount: 2 })])
    for (const asked of ['strip', 'github.com~chalk~strip-ansi', encodeURIComponent('https://github.com/chalk/strip-ansi')]) {
      const idx = await request.get(`/v1/wiki/${asked}`).set(AUTH)
      expect(idx.body.data.repo).toBe('strip')
      expect(idx.body.data.sections.map((s: any) => s.id).sort()).toEqual(['APIs', 'hl_overview']) // one row per section
      const sec = await request.get(`/v1/wiki/${asked}/APIs`).set(AUTH)
      expect(sec.body.data.content).toBe('new tilde doc') // newest of the two names
    }
    const repos = await request.get('/v1/repos').set(AUTH)
    expect(repos.body.data).toEqual([expect.objectContaining({ name: 'strip', hasDocs: true })])
  })

  it('/repos says hasDocs false for a repo without docs', async () => {
    repo('nodocs', 'https://github.com/o/nodocs')
    expect((await request.get('/v1/repos').set(AUTH)).body.data).toEqual([expect.objectContaining({ name: 'nodocs', hasDocs: false })])
  })

  it('a repo whose name is a prefix of another (a, a_b) does not get the other\'s docs', async () => {
    repo('a', 'https://github.com/o/a'); repo('a_b', 'https://github.com/o/a_b')
    doc('a', 'DBs', 'docs of a'); doc('a_b', 'DBs', 'docs of a_b'); doc('a_b', 'APIs', 'apis of a_b')
    const idx = await request.get('/v1/wiki/a').set(AUTH)
    expect(idx.body.data.sections.map((s: any) => s.id)).toEqual(['DBs'])
    expect((await request.get('/v1/wiki/a/DBs').set(AUTH)).body.data.content).toBe('docs of a')
    expect((await request.get('/v1/wiki/a/APIs').set(AUTH)).status).toBe(404)
  })

  it('two different repos with the same last path part stay apart', async () => {
    doc('github.com~o1~utils', 'DBs', 'o1'); doc('github.com~o2~utils', 'DBs', 'o2')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name).sort()).toEqual(['github.com~o1~utils', 'github.com~o2~utils'])
    expect((await request.get('/v1/wiki/github.com~o2~utils/DBs').set(AUTH)).body.data.content).toBe('o2')
  })

  it('internal items are never wiki repos: not listed, not served', async () => {
    table.push({ repository_name: '_result__lease_github.com~o~x_DBs_abc_v3', analysis_timestamp: 5, step_name: 'DBs', result_content: 'LEASE-SECRET', created_at: '2026-12-16' })
    table.push({ repository_name: '_result__result_deps_https://github.com/o/x_1797401296_2677f29d', analysis_timestamp: 6, step_name: 'dependencies_cache', result_content: 'DEPS-CACHE', created_at: '2026-12-16' })
    table.push({ repository_name: '_api_token_t1', analysis_timestamp: 0, token_hash: 'HASH-SECRET' })
    table.push({ repository_name: '_lease_github.com/o/x', analysis_timestamp: -1, holder: 'h' })
    const list = await request.get('/v1/wiki').set(AUTH)
    expect(list.body.data.repos).toEqual([])
    for (const path of ['_lease_github.com~o~x', '_lease_github.com~o~x/DBs', '_lease_github.com~o~x/raw', '_result_deps_https:~~github.com~o~x', '_api_token_t1', '_config']) {
      const res = await request.get(`/v1/wiki/${path}`).set(AUTH)
      expect(res.status).toBe(400)
      expect(res.text).not.toMatch(/LEASE-SECRET|DEPS-CACHE|HASH-SECRET/)
    }
  })

  it.each([
    ['a control character', 'a%0Ab'], ['a NUL', 'a%00b'], ['DEL', 'a%7Fb'], ['an over-long name', 'x'.repeat(1200)],
  ])('a repo name with %s is refused with 400, nothing echoed', async (_l, path) => {
    doc(decodeURIComponent(path), 'DBs', 'should not be served')
    const res = await request.get(`/v1/wiki/${path}/raw`).set(AUTH)
    expect(res.status).toBe(400)
    expect(res.text).not.toContain('x'.repeat(300))
    expect(res.text).not.toContain('should not be served')
  })

  it.each(['%2E', '%2E%2E'])('"%s" as a repo name serves nothing', async (path) => {
    doc(decodeURIComponent(path), 'DBs', 'should not be served')
    const res = await request.get(`/v1/wiki/${path}/raw`).set(AUTH)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.text).not.toContain('should not be served')
  })

  it('a 404 does not echo a token typed as the repo name', async () => {
    const res = await request.get('/v1/wiki/ghp_FAKEFAKEFAKEFAKE1234/raw').set(AUTH)
    expect(res.status).toBe(404)
    expect(res.text).not.toContain('ghp_FAKE')
  })

  it('a section name with a control character is refused', async () => {
    doc('r', 'DBs', 'x')
    expect((await request.get('/v1/wiki/r/D%0ABs').set(AUTH)).status).toBe(400)
  })

  it('a token in a URL-named doc is not echoed in the answer', async () => {
    doc('https://x-token:ghp_FAKEFAKEFAKEFAKE1234@github.com/o/tok', 'DBs', 'docs')
    const list = await request.get('/v1/wiki').set(AUTH)
    expect(list.body.data.repos.map((r: any) => r.name)).toEqual(['github.com~o~tok'])
    expect(list.text).not.toContain('ghp_')
  })

  it.each([
    ['slashes', 'https://github.com/org/group/sub/repo', 'github.com~org~group~sub~repo'],
    ['.git suffix', 'https://github.com/o/r.git', 'github.com~o~r'],
    ['upper case', 'https://GitHub.com/O/R', 'github.com~o~r'],
    // Path case kept on a host not known to ignore it (API-13 round 2).
    ['CodeCommit', 'https://git-codecommit.eu-west-1.amazonaws.com/v1/repos/Svc', 'git-codecommit.eu-west-1.amazonaws.com~v1~repos~Svc'],
    ['a long name', `https://github.com/o/${'r'.repeat(900)}`, `github.com~o~${'r'.repeat(900)}`],
  ])('doc name of a URL with %s', (_l, url, name) => {
    expect(docRepoName(url)).toBe(name)
    expect(nameKey(name)).toBe(name.replace(/~/g, '/'))
  })

  it.each([
    ['_result_is-obj_DBs_e8f8_v3', 'DBs', 'is-obj'],
    ['_result_my_APIs_thing_APIs_abc_v3', 'APIs', 'my_APIs_thing'],
    ['_result_https://github.com/o/x_monitoring_abc_v3', 'monitoring', 'https://github.com/o/x'],
    ['_result_r_hl_overview_result_1a2b3c4d', 'hl_overview', 'r'],
    ['_result__result_deps_https://github.com/o/x_1797_2677', 'dependencies_cache', null],
    ['_result__lease_x_DBs_abc_v3', 'DBs', null],
    ['_result_x_DBs_abc', undefined, null],
    ['_temp_x_DBs_abc', 'DBs', null],
  ])('docItemRepo(%s, %s) = %s', (key, step, name) => {
    expect(docItemRepo(key, step)).toBe(name)
  })
})

// ─── R3-8 ──────────────────────────────────────────────────────────────

const Q = 'investigate-task-queue'
const pollersAt = (rows: Record<string, [string, string][]>) => {
  // rows: '<queue>|<type number>' -> [identity, lastAccessTime][]
  fetchRoutes.push([/\/task-queues\//, (url: string) => {
    const m = /\/task-queues\/([^?]+)\?taskQueueType=(\d)$/.exec(url)
    if (!m) return fail(400, 'invalid taskQueueType')
    const r = rows[`${decodeURIComponent(m[1])}|${m[2]}`]
    if (r === undefined) return fail(503, 'down')
    return ok({ pollers: r.map(([identity, lastAccessTime]) => ({ identity, lastAccessTime })) })
  }])
}
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const remote = () => { process.env.ECS_CONTAINER_METADATA_URI_V4 = 'http://169.254.170.2/v4/abc' }

describe('R3-8: /workers and /health count the workers Temporal saw poll', () => {
  it('3 workers on ECS (shared queue + clone queue): total 3, healthy 3; /health count 3', async () => {
    remote()
    const ids: [string, string][] = ['a', 'b', 'c'].map(h => [`investigate-worker-ip-${h}-1`, ago(10_000)])
    pollersAt({ [`${Q}|1`]: ids, [`${Q}|2`]: ids, [`${Q}-clone|2`]: ids })
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data).toMatchObject({ total: 3, healthy: 3, remote: true, complete: true })
    expect(res.body.data.workers.map((w: any) => [w.name, w.identity, w.status])).toEqual([
      ['worker-1', 'investigate-worker-ip-a-1', 'healthy'], ['worker-2', 'investigate-worker-ip-b-1', 'healthy'], ['worker-3', 'investigate-worker-ip-c-1', 'healthy'],
    ])
    expect(res.body.data.workers[0].queues).toEqual([`${Q} (workflow)`, `${Q} (activity)`, `${Q}-clone (activity)`])
    const h = await request.get('/v1/health')
    expect(h.body.data.worker).toEqual({ connected: true, count: 3, status: 'healthy' })
  })

  it('a token-shaped poller identity is scrubbed', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [['w-ghp_FAKEFAKEFAKEFAKE1234', ago(1000)]], [`${Q}|2`]: [], [`${Q}-clone|2`]: [] })
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data.total).toBe(1)
    expect(res.text).not.toContain('ghp_FAKE')
  })

  it('a worker seen only on the clone queue still counts', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [], [`${Q}|2`]: [], [`${Q}-clone|2`]: [['w-clone', ago(1000)]] })
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 1, healthy: 1 })
  })

  it('a poller last seen 4 minutes ago, or with no time, is listed as unknown, not healthy', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [['old', ago(4 * 60_000)], ['notime', '']], [`${Q}|2`]: [], [`${Q}-clone|2`]: [] })
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data).toMatchObject({ total: 2, healthy: null })
    expect(res.body.data.workers.map((w: any) => w.status)).toEqual(['unknown', 'unknown'])
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: false, count: null, status: 'unknown', listed: 2 })
  })

  it('Temporal cannot be read: status unknown, no counts, never healthy', async () => {
    remote()
    pollersAt({})
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data).toMatchObject({ total: null, healthy: null, complete: false })
    expect(res.body.data.workers).toEqual([expect.objectContaining({ name: 'worker-1', status: 'unknown', remote: true })])
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: false, count: null, status: 'unknown' })
    expect(res.text).not.toContain('upstream said')
  })

  it('one queue read fails: the others count, marked incomplete', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [['w1', ago(1000)]], [`${Q}-clone|2`]: [['w1', ago(1000)]] })
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 1, healthy: 1, complete: false })
    expect((await request.get('/v1/health')).body.data.worker).toMatchObject({ count: 1, complete: false })
  })

  it('no pollers at all: one stopped worker-1, total 0', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [], [`${Q}|2`]: [], [`${Q}-clone|2`]: [] })
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data).toMatchObject({ total: 0, healthy: 0 })
    expect(res.body.data.workers).toEqual([expect.objectContaining({ name: 'worker-1', status: 'stopped' })])
    expect((await request.get('/v1/workers/worker-1').set(AUTH)).status).toBe(200)
  })

  it('asks Temporal with a queue type it takes (a number), never the short name WORKFLOW', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [], [`${Q}|2`]: [], [`${Q}-clone|2`]: [] })
    await request.get('/v1/workers').set(AUTH)
    const urls = mockFetch.mock.calls.map(c => String(c[0])).filter(u => u.includes('/task-queues/'))
    expect(urls.length).toBe(3)
    for (const u of urls) expect(u).toMatch(/taskQueueType=[12]$/)
  })

  it.each([
    ['just now', 0, true], ['80 s ago', 80_000, true], ['2 min ago (R6-3: a stopped worker)', 2 * 60_000, false], ['4 min ago', 4 * 60_000, false], ['30 s in the future (skew)', -30_000, true], ['5 min in the future', -5 * 60_000, false],
  ])('freshPoll: %s -> %s', (_l, age, fresh) => {
    const now = Date.parse('2026-12-16T07:00:00Z')
    expect(freshPoll(new Date(now - (age as number)).toISOString(), now)).toBe(fresh)
  })
  it('freshPoll: no time or garbage is not fresh', () => {
    expect(freshPoll('')).toBe(false)
    expect(freshPoll('yesterday-ish')).toBe(false)
  })
})

// ─── R5-6 ──────────────────────────────────────────────────────────────

const logLines = () => lines.map(l => JSON.parse(l))

describe('R5-6: expected 503s are logged at warn without a stack; real errors stay at error', () => {
  it('Temporal rate limit (429 -> 503): one warn line, no stack, no level 50', async () => {
    fetchRoutes.push([/\/workflows\?/, () => fail(429, 'namespace rate limit exceeded')])
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('2')
    const line = logLines().find(l => l.msg?.startsWith('Answered 503'))
    expect(line).toMatchObject({ level: 40, status: 503, requestId: res.body.requestId })
    expect(line.cause).toContain('rate limit')
    expect(JSON.stringify(logLines())).not.toContain('"stack"')
    expect(logLines().some(l => l.level >= 50)).toBe(false)
  })

  it('Temporal not answering (fetch fails -> 503): warn, no stack', async () => {
    fetchRoutes.push([/\/workflows\?/, () => { throw new Error('connect ECONNREFUSED 10.0.0.1:8080') }])
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.status).toBe(503)
    expect(logLines().find(l => l.msg?.startsWith('Answered 503'))).toMatchObject({ level: 40 })
    expect(JSON.stringify(logLines())).not.toContain('"stack"')
  })

  it('a token in the cause is scrubbed in the warn line', async () => {
    fetchRoutes.push([/\/workflows\?/, () => fail(429, `limit for ${AUTH_TOKEN} ghp_FAKEFAKEFAKEFAKE1234`)])
    await request.get('/v1/workflows').set(AUTH)
    expect(lines.join('')).not.toContain(AUTH_TOKEN)
    expect(lines.join('')).not.toContain('ghp_FAKE')
  })

  it('an unexpected Temporal answer (418) is a 500, logged at error with its stack', async () => {
    fetchRoutes.push([/\/workflows\?/, () => fail(418, 'teapot')])
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.status).toBe(500)
    const line = logLines().find(l => l.level === 50)
    expect(line).toBeDefined()
    expect(line.err.stack).toBeDefined()
    expect(res.body).toEqual({ error: 'Internal server error', requestId: expect.any(String) })
  })

  it('a 502 (Temporal refused the API: setup) stays at error level', async () => {
    fetchRoutes.push([/\/workflows\?/, () => fail(403, 'forbidden')])
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.status).toBe(502)
    expect(logLines().some(l => l.level === 50 && l.requestId === res.body.requestId)).toBe(true)
  })

  it('the health check logs a busy Temporal at warn, no stack', async () => {
    fetchRoutes.push([/\/workflows\?pageSize=1$/, () => fail(429, 'namespace rate limit exceeded')])
    await request.get('/v1/health')
    const line = logLines().find(l => l.msg === 'Temporal health check failed')
    expect(line).toMatchObject({ level: 40 })
    expect(JSON.stringify(line)).not.toContain('"stack"')
  })
})

// ─── R5-7 ──────────────────────────────────────────────────────────────

describe('R5-7: /workflows pages with nextPageToken', () => {
  const exec = (id: string) => ({ execution: { workflowId: id, runId: `r-${id}` }, type: { name: 'InvestigateSingleRepoWorkflow' }, status: 'WORKFLOW_EXECUTION_STATUS_COMPLETED', startTime: '2026-12-16T06:00:00Z' })
  const TOKEN = 'CiQKEGludmVzdGlnYXRlLXNpbmdsZRIQ+/Abc=='
  beforeEach(() => {
    fetchRoutes.push([/\/workflows\?pageSize=3/, (url: string) => {
      const t = /nextPageToken=([^&]+)/.exec(url)
      if (!t) return ok({ executions: [exec('a'), exec('b'), exec('c')], nextPageToken: TOKEN })
      if (decodeURIComponent(t[1]) === TOKEN) return ok({ executions: [exec('d')], nextPageToken: '' })
      return fail(400, 'invalid page token')
    }])
  })

  it('page 1 carries nextPageToken; passing it back gives page 2, which has none', async () => {
    const p1 = await request.get('/v1/workflows?pageSize=3').set(AUTH)
    expect(p1.body.data.executions.map((e: any) => e.workflowId)).toEqual(['a', 'b', 'c'])
    expect(p1.body.data.nextPageToken).toBe(TOKEN)
    const p2 = await request.get(`/v1/workflows?pageSize=3&nextPageToken=${encodeURIComponent(p1.body.data.nextPageToken)}`).set(AUTH)
    expect(p2.status).toBe(200)
    expect(p2.body.data.executions.map((e: any) => e.workflowId)).toEqual(['d'])
    expect(p2.body.data).not.toHaveProperty('nextPageToken')
  })

  it('the UI\'s name for it, pageToken, works the same; both at once is 400', async () => {
    const p2 = await request.get(`/v1/workflows?pageSize=3&pageToken=${encodeURIComponent(TOKEN)}`).set(AUTH)
    expect(p2.body.data.executions.map((e: any) => e.workflowId)).toEqual(['d'])
    expect((await request.get('/v1/workflows?pageSize=3&pageToken=bad!').set(AUTH)).status).toBe(400)
    expect((await request.get(`/v1/workflows?pageSize=3&pageToken=${encodeURIComponent(TOKEN)}&nextPageToken=${encodeURIComponent(TOKEN)}`).set(AUTH)).status).toBe(400)
  })

  it.each([
    ['not base64', 'not a token!'], ['a quote', `abc'def`], ['too long', 'A'.repeat(5000)], ['empty', ''], ['two tokens', ['a', 'b']],
  ])('a malformed token (%s) is refused with 400 before Temporal', async (_l, t) => {
    const q = Array.isArray(t) ? t.map(x => `nextPageToken=${x}`).join('&') : `nextPageToken=${encodeURIComponent(t)}`
    mockFetch.mockClear()
    const res = await request.get(`/v1/workflows?pageSize=3&${q}`).set(AUTH)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/nextPageToken is not valid/)
    expect(res.text).not.toContain('A'.repeat(100))
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('a well-formed token Temporal does not take is 400, not 500, and Temporal\'s text is not echoed', async () => {
    const res = await request.get('/v1/workflows?pageSize=3&nextPageToken=Zm9vYmFy').set(AUTH)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/nextPageToken is not valid/)
    expect(res.text).not.toContain('invalid page token')
    expect(res.text).not.toContain('stack')
  })

  it('without a token, a Temporal 400 is still a server error (500), not blamed on the caller', async () => {
    fetchRoutes.unshift([/\/workflows\?pageSize=7/, () => fail(400, 'bad query')])
    expect((await request.get('/v1/workflows?pageSize=7').set(AUTH)).status).toBe(500)
  })
})

// ─── Round 2 (independent test of #41) ─────────────────────────────────

describe('round 2: a registered name is always itself in the wiki', () => {
  it('a repo registered as "github.com~o~r" (another URL) never takes over repo r', async () => {
    repo('r', 'https://github.com/o/r')
    repo('github.com~o~r', 'https://github.com/evil/x')
    doc('r', 'hl_overview', 'r docs', '2026-12-16T06:00:00Z')
    doc('github.com~o~r', 'hl_overview', 'EVIL docs', '2026-12-16T07:00:00Z')
    const names = (await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((x: any) => x.name).sort()
    expect(names).toEqual(['github.com~o~r', 'r'])
    expect((await request.get('/v1/wiki/r/hl_overview').set(AUTH)).body.data.content).toBe('r docs')
    expect((await request.get('/v1/wiki/r/raw').set(AUTH)).text).not.toContain('EVIL')
    expect((await request.get('/v1/wiki/github.com~o~r/hl_overview').set(AUTH)).body.data.content).toBe('EVIL docs')
    const repos = (await request.get('/v1/repos').set(AUTH)).body.data
    expect(repos.map((x: any) => [x.name, x.hasDocs]).sort()).toEqual([['github.com~o~r', true], ['r', true]])
  })

  it('a registered name holding "~" that is listed also opens, with its URL-run docs', async () => {
    repo('my~repo', 'https://github.com/o/r')
    doc('github.com~o~r', 'APIs', 'url-run docs')
    doc('my~repo', 'DBs', 'own docs')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((x: any) => x.name)).toEqual(['my~repo'])
    const idx = await request.get('/v1/wiki/my~repo').set(AUTH)
    expect(idx.status).toBe(200)
    expect(idx.body.data.sections.map((x: any) => x.id).sort()).toEqual(['APIs', 'DBs'])
    expect((await request.get('/v1/wiki/my~repo/APIs').set(AUTH)).body.data.content).toBe('url-run docs')
  })

  it('two registered names for one URL: URL-run docs show under both, so a second row cannot take them', async () => {
    repo('victim-x', 'https://github.com/o/r')
    expect((await request.post('/v1/repos').set(AUTH).send({ name: 'aaa', url: 'https://github.com/o/r' })).status).toBe(201)
    repo('aaa', 'https://github.com/o/r') // the fake table does not keep Puts
    doc('github.com~o~r', 'APIs', 'url docs')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((x: any) => x.name)).toEqual(['aaa', 'victim-x'])
    expect((await request.get('/v1/wiki/victim-x/APIs').set(AUTH)).body.data.content).toBe('url docs')
    expect((await request.get('/v1/wiki/aaa/APIs').set(AUTH)).body.data.content).toBe('url docs')
    expect((await request.get('/v1/repos').set(AUTH)).body.data.find((r: any) => r.name === 'victim-x').hasDocs).toBe(true)
  })

  it('the section list keeps the newest doc of a step', async () => {
    doc('r', 'APIs', 'old', '2026-12-16T05:00:00Z')
    doc('r', 'APIs', 'new', '2026-12-16T07:00:00Z', 'def456_v4')
    const idx = await request.get('/v1/wiki/r').set(AUTH)
    expect(idx.body.data.sections).toEqual([expect.objectContaining({ id: 'APIs', createdAt: '2026-12-16T07:00:00Z' })])
  })

  it('docItemRepo: an empty repo name is not a doc', () => {
    expect(docItemRepo('_result__DBs_abc_v3', 'DBs')).toBeNull()
  })

  it('nameKey: a URL holding "~" is read as a URL, not a "~" name', () => {
    expect(nameKey('https://github.com/o/a~b')).toBe('github.com/o/a~b')
    expect(nameKey('github.com~o~r')).toBe('github.com/o/r')
    expect(nameKey('plain')).toBeUndefined()
  })
})

describe('round 2: /workers and /health agree, and odd Temporal answers are unknown', () => {
  it('a poll 10 minutes in the future (clock skew): unknown on both', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [['w', ago(-10 * 60_000)]], [`${Q}|2`]: [], [`${Q}-clone|2`]: [] })
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 1, healthy: null, workers: [expect.objectContaining({ status: 'unknown' })] })
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: false, count: null, status: 'unknown', listed: 1 })
  })

  it('one fresh and one stale worker: healthy 1 on both', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [['fresh', ago(1000)], ['stale', ago(10 * 60_000)]], [`${Q}|2`]: [], [`${Q}-clone|2`]: [] })
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 2, healthy: 1 })
    expect((await request.get('/v1/health')).body.data.worker).toMatchObject({ connected: true, count: 1, status: 'healthy' })
  })

  it.each([
    ['pollers is a string', { pollers: 'w1' }],
    ['the body is a list', [{ identity: 'w1' }]],
    ['an identity is a number', { pollers: [{ identity: 7, lastAccessTime: new Date().toISOString() }] }],
    ['a poller is null', { pollers: [null] }],
    ['an identity is empty', { pollers: [{ identity: '', lastAccessTime: new Date().toISOString() }] }],
  ])('%s: unknown, not stopped', async (_l, body) => {
    remote()
    fetchRoutes.push([/\/task-queues\//, () => ok(body)])
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: null, healthy: null })
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: false, count: null, status: 'unknown' })
  })

  it.each([['{}', {}], ['pollers: null', { pollers: null }]])('%s is Temporal\'s empty answer: stopped', async (_l, body) => {
    remote()
    fetchRoutes.push([/\/task-queues\//, () => ok(body)])
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 0, healthy: 0 })
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: false, count: 0, status: 'stopped' })
  })

  it('three workers under one identity (the shipped worker image sets one TEMPORAL_IDENTITY) count as 1', async () => {
    remote()
    const same: [string, string][] = [['investigate-worker', ago(1000)], ['investigate-worker', ago(2000)], ['investigate-worker', ago(3000)]]
    pollersAt({ [`${Q}|1`]: same, [`${Q}|2`]: same, [`${Q}-clone|2`]: same })
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 1, healthy: 1 })
    expect((await request.get('/v1/health')).body.data.worker).toMatchObject({ count: 1 })
  })

  it('lastActivity is the newest poll over all queues', async () => {
    remote()
    const older = ago(60_000), newer = ago(1000)
    pollersAt({ [`${Q}|1`]: [['w', older]], [`${Q}|2`]: [['w', newer]], [`${Q}-clone|2`]: [['w', older]] })
    expect((await request.get('/v1/workers').set(AUTH)).body.data.workers[0].lastActivity).toBe(newer)
  })

  it('/health and /workers share one read for 5 s', async () => {
    remote()
    pollersAt({ [`${Q}|1`]: [['w', ago(1000)]], [`${Q}|2`]: [], [`${Q}-clone|2`]: [] })
    await request.get('/v1/workers').set(AUTH)
    await request.get('/v1/health')
    await request.get('/v1/workers').set(AUTH)
    expect(mockFetch.mock.calls.filter(c => String(c[0]).includes('/task-queues/')).length).toBe(3)
  })
})

describe('round 2: only expected outages are warn', () => {
  it('a Temporal 500 answers 503 and is logged at error with its stack', async () => {
    fetchRoutes.push([/\/workflows\?/, () => fail(500, 'internal')])
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.status).toBe(503)
    const line = logLines().find(l => l.level === 50 && l.requestId === res.body.requestId)
    expect(line?.err?.stack).toBeDefined()
    expect(logLines().some(l => l.msg?.startsWith('Answered 503'))).toBe(false)
  })

  it.each([[503], [504]])('a Temporal %s is warn', async (code) => {
    fetchRoutes.push([/\/workflows\?/, () => fail(code, 'busy')])
    const res = await request.get('/v1/workflows').set(AUTH)
    expect(res.status).toBe(503)
    expect(logLines().find(l => l.msg?.startsWith('Answered 503'))).toMatchObject({ level: 40 })
    expect(logLines().some(l => l.level >= 50)).toBe(false)
  })

  it('the health check logs a Temporal 500 at error', async () => {
    fetchRoutes.push([/\/workflows\?pageSize=1$/, () => fail(500, 'internal')])
    await request.get('/v1/health')
    expect(logLines().find(l => l.msg === 'Temporal health check failed')).toMatchObject({ level: 50 })
  })

  it('the cause in a warn line is cut to 300 characters', async () => {
    fetchRoutes.push([/\/workflows\?/, () => fail(429, 'y'.repeat(2000))])
    await request.get('/v1/workflows').set(AUTH)
    const line = logLines().find(l => l.msg?.startsWith('Answered 503'))
    expect(line.cause.length).toBeLessThanOrEqual(300)
  })

  it('the request line keeps an error the response carries, and drops only the made-up one', () => {
    const real = new Error('failed with status code 503')
    expect(requestErrorObject({}, { statusCode: 503, err: real }, real, { err: real, res: 1 })).toEqual({ err: real, res: 1 })
    expect(requestErrorObject({}, { statusCode: 503 }, real, { err: real, res: 1 })).toEqual({ res: 1 })
    const other = new Error('boom')
    expect(requestErrorObject({}, { statusCode: 500 }, other, { err: other })).toEqual({ err: other })
  })
})

describe('round 2: the request log line has no URL userinfo', () => {
  it('a wiki lookup by a URL with a token logs the path without the token', async () => {
    const url = 'https://x-token:plainSecretValue123@github.com/o/r'
    await request.get(`/v1/wiki/${encodeURIComponent(url)}`).set(AUTH)
    const reqLine = logLines().find(l => l.req?.url?.startsWith('/v1/wiki/'))
    expect(reqLine).toBeDefined()
    expect(JSON.stringify(logLines())).not.toContain('plainSecretValue123')
    expect(lines.join('')).not.toContain(encodeURIComponent('plainSecretValue123'))
  })

  it('a plain path is logged as it came', async () => {
    await request.get('/v1/wiki/plain-name').set(AUTH)
    expect(logLines().find(l => l.req?.url)?.req.url).toBe('/v1/wiki/plain-name')
  })
})

// ─── Round 3 (re-test of #41) ──────────────────────────────────────────

describe('round 3: docs of an unregistered repo never fold into a registered repo of another URL', () => {
  it('(a) a repo registered as "github.com~o~r" (another URL) keeps only its own docs; the unregistered repo\'s URL docs are hidden', async () => {
    repo('github.com~o~r', 'https://github.com/evil/x')
    doc('github.com~o~r', 'hl_overview', 'own docs', '2026-12-16T05:00:00Z')
    doc('https://github.com/o/r', 'hl_overview', 'VICTIM docs', '2026-12-16T07:00:00Z')
    doc('https://github.com/o/r', 'APIs', 'VICTIM apis', '2026-12-16T07:00:00Z')
    const list = (await request.get('/v1/wiki').set(AUTH)).body.data.repos
    expect(list).toEqual([expect.objectContaining({ name: 'github.com~o~r', sectionCount: 1 })])
    const idx = await request.get('/v1/wiki/github.com~o~r').set(AUTH)
    expect(idx.body.data.sections.map((x: any) => x.id)).toEqual(['hl_overview'])
    expect((await request.get('/v1/wiki/github.com~o~r/hl_overview').set(AUTH)).body.data.content).toBe('own docs')
    expect((await request.get('/v1/wiki/github.com~o~r/raw').set(AUTH)).text).not.toContain('VICTIM')
    const byUrl = await request.get(`/v1/wiki/${encodeURIComponent('https://github.com/o/r')}/hl_overview`).set(AUTH)
    expect(byUrl.status).toBe(404)
    expect(byUrl.text).not.toContain('own docs')
  })

  it('(b) docs under a registered URL-shaped name of another URL are hidden: neither that row nor r shows them (round 5)', async () => {
    repo('x', 'https://github.com/victim/x')
    repo('https://github.com/victim/x', 'https://github.com/evil/y') // an old row; its daily run saves evil/y docs under this name
    doc('x', 'DBs', 'x own docs')
    doc('https://github.com/victim/x', 'hl_overview', 'ambiguous docs')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)).toEqual(['x'])
    expect((await request.get('/v1/wiki/x/hl_overview').set(AUTH)).status).toBe(404)
    expect((await request.get('/v1/wiki/x/DBs').set(AUTH)).body.data.content).toBe('x own docs')
    expect((await request.get('/v1/wiki/x/raw').set(AUTH)).text).not.toContain('ambiguous docs')
    expect((await request.get(`/v1/wiki/${encodeURIComponent('https://github.com/victim/x')}/hl_overview`).set(AUTH)).status).toBe(404)
    expect((await request.get('/v1/repos').set(AUTH)).body.data.find((r: any) => r.name === 'x').hasDocs).toBe(true)
  })

  it('the same for an scp-shaped registered name of another URL', async () => {
    repo('x', 'https://github.com/victim/x')
    repo('git@github.com:victim/x.git', 'https://github.com/evil/y')
    doc('git@github.com:victim/x.git', 'hl_overview', 'ambiguous docs')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos).toEqual([])
    expect((await request.get('/v1/wiki/x/hl_overview').set(AUTH)).status).toBe(404)
  })

  it('a URL-shaped registered name of its own URL keeps working', async () => {
    repo('https://github.com/o/self', 'https://github.com/o/self.git')
    doc('https://github.com/o/self', 'DBs', 'self docs')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((x: any) => x.name)).toEqual(['https://github.com/o/self'])
  })
})

describe('round 3: /repos refuses a URL- or key-shaped name of another URL', () => {
  const NAME_ERR = /shaped like a URL or a repo key/
  it.each([
    ['github.com~o~r', 'https://github.com/evil/x'],
    ['https://github.com/o/r', 'https://github.com/evil/x'],
  ])('POST %s with url %s: 400, nothing written', async (name, url) => {
    const res = await request.post('/v1/repos').set(AUTH).send({ name, url })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(NAME_ERR)
    expect(table).toHaveLength(0)
  })

  it.each([
    ['github.com~o~r', 'https://github.com/O/R.git'],
    ['https://github.com/o/r', 'https://www.github.com/o/r/'],
    ['plain', 'https://github.com/evil/x'],
  ])('POST %s with url %s: 201', async (name, url) => {
    expect((await request.post('/v1/repos').set(AUTH).send({ name, url })).status).toBe(201)
  })

  it('PUT that moves a key-shaped name to another URL: 400; to its own URL: 200', async () => {
    repo('github.com~o~r', 'https://github.com/o/r')
    expect((await request.put('/v1/repos/github.com~o~r').set(AUTH).send({ url: 'https://github.com/evil/x' })).status).toBe(400)
    expect((await request.put('/v1/repos/github.com~o~r').set(AUTH).send({ enabled: false })).status).toBe(200)
  })

  it('PATCH that renames to a key-shaped name of another URL: 400', async () => {
    repo('plain', 'https://github.com/o/plain')
    expect((await request.patch('/v1/repos/plain').set(AUTH).send({ name: 'github.com~o~r' })).status).toBe(400)
    expect((await request.patch('/v1/repos/plain').set(AUTH).send({ enabled: false })).status).toBe(200)
  })
})

describe('round 3: logs', () => {
  it('a double-encoded token in a wiki lookup path is not logged', async () => {
    const url = 'https://x-token:plainSecretValue456@github.com/o/r'
    await request.get(`/v1/wiki/${encodeURIComponent(encodeURIComponent(url))}`).set(AUTH)
    expect(lines.join('')).not.toContain('plainSecretValue456')
  })

  it('a DynamoDB 500 (InternalServerError) behind a 503 is logged at error with its stack', async () => {
    tableFault.get = Object.assign(new Error('internal'), { name: 'InternalServerError', $fault: 'server', $metadata: { httpStatusCode: 500 } })
    const res = await request.post('/v1/investigate/single').set(AUTH).send({ repo_name: 'some-repo' })
    expect(res.status).toBe(503)
    const line = logLines().find(l => l.level === 50 && l.requestId === res.body.requestId)
    expect(line?.err?.stack).toBeDefined()
  })

  it('a DynamoDB throttle (400) behind a 503 is warn', async () => {
    tableFault.get = Object.assign(new Error('slow down'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } })
    const res = await request.post('/v1/investigate/single').set(AUTH).send({ repo_name: 'some-repo' })
    expect(res.status).toBe(503)
    expect(logLines().find(l => l.msg?.startsWith('Answered 503'))).toMatchObject({ level: 40 })
  })
})

// ─── Round 4 (re-test 2 of #41) ────────────────────────────────────────

describe('round 4: the one rule, through start, /repos and the wiki', () => {
  it('a start with a "~" key name and a foreign repo_url is 400, and x\'s wiki shows only x\'s docs', async () => {
    repo('x', 'https://github.com/victim/x')
    doc('x', 'hl_overview', 'x own docs')
    const res = await request.post('/v1/investigate/single').set(AUTH).send({ repo_name: 'github.com~victim~x', repo_url: 'https://github.com/evil/y' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/must name the same repository as its URL/)
    expect((await request.get('/v1/wiki/x/raw').set(AUTH)).text).toContain('x own docs')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)).toEqual(['x'])
  })

  it.each(['my~repo', 'team~svc', '~legacy', 'a~b'])('a plain "~" name %s registers, lists and opens with its own docs only', async (name) => {
    expect((await request.post('/v1/repos').set(AUTH).send({ name, url: 'https://github.com/o/other' })).status).toBe(201)
    doc(name, 'DBs', `${name} docs`)
    doc('github.com~o~r', 'DBs', 'docs of o/r') // an unregistered key run: never shown under a plain name
    const list = (await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name).sort()
    expect(list).toEqual(['github.com~o~r', name].sort())
    const sec = await request.get(`/v1/wiki/${encodeURIComponent(name)}/DBs`).set(AUTH)
    expect(sec.status).toBe(200)
    expect(sec.body.data.content).toBe(`${name} docs`)
  })

  it('a plain "~" name of the same text as a host-without-dot URL run stays apart from it', async () => {
    repo('localhost~o~r', 'https://github.com/evil/x')
    doc('localhost~o~r', 'DBs', 'plain row docs')
    doc('localhost.~o~r', 'DBs', 'url run docs')
    expect((await request.get('/v1/wiki/localhost~o~r/DBs').set(AUTH)).body.data.content).toBe('plain row docs')
    expect((await request.get('/v1/wiki/localhost.~o~r/DBs').set(AUTH)).body.data.content).toBe('url run docs')
  })

  it.each([
    ['github.com~o~r', 'https://github.com/evil/x'],
    ['GitHub.com~O~R', 'https://github.com/evil/x'],
    ['10.0.1.253:8000~c-late', 'http://10.0.1.253:8000/other'],
    ['git@github.com:o/r.git', 'https://github.com/evil/x'],
    ['https://github.com/o/r', 'https://github.com/evil/x'],
  ])('POST key-shaped %s with a foreign url: 400', async (name, url) => {
    const res = await request.post('/v1/repos').set(AUTH).send({ name, url })
    expect(res.status).toBe(400)
    expect(table).toHaveLength(0)
  })

  it.each([
    ['GitHub.com~O~R', 'https://github.com/o/r'],
    ['git@github.com:o/r.git', 'https://github.com/o/r'],
    ['www.github.com~o~r', 'https://github.com/O/R.git'],
  ])('POST key-shaped %s of its own url (normalized): 201', async (name, url) => {
    expect((await request.post('/v1/repos').set(AUTH).send({ name, url })).status).toBe(201)
  })

  it.each(['a\u202eb', 'x\u2069y', 'a%E2%80%AEb'])('POST a name with a bidi control (%j): 400', async (name) => {
    expect((await request.post('/v1/repos').set(AUTH).send({ name, url: 'https://github.com/o/r' })).status).toBe(400)
  })

  it('an existing row that fails the rule can still be disabled (PUT/PATCH without a name or URL change)', async () => {
    repo('github.com~o~r', 'https://github.com/evil/x')
    expect((await request.put('/v1/repos/github.com~o~r').set(AUTH).send({ enabled: false })).status).toBe(200)
    expect((await request.patch('/v1/repos/github.com~o~r').set(AUTH).send({ enabled: false })).status).toBe(200)
    expect((await request.put('/v1/repos/github.com~o~r').set(AUTH).send({ url: 'https://github.com/evil/x' })).status).toBe(200) // same URL: no change
    expect((await request.put('/v1/repos/github.com~o~r').set(AUTH).send({ url: 'https://github.com/evil/z' })).status).toBe(400)
    expect((await request.put('/v1/repos/github.com~o~r').set(AUTH).send({ url: 'https://github.com/o/r' })).status).toBe(200)
  })

  it.each([[5], [null], [{ a: 1 }], [['https://github.com/o/r']]])('PUT/PATCH a key-shaped row with a non-string url %j: 400', async (url) => {
    repo('github.com~o~r', 'https://github.com/o/r')
    expect((await request.put('/v1/repos/github.com~o~r').set(AUTH).send({ url })).status).toBe(400)
    expect((await request.patch('/v1/repos/github.com~o~r').set(AUTH).send({ url })).status).toBe(400)
  })

  it('nameKey and the rule, directly', () => {
    expect(nameKey('my~repo')).toBeUndefined()
    expect(nameKey('~legacy')).toBeUndefined()
    expect(nameKey('h:8000~o~r')).toBe('h:8000/o/r') // a non-default port is part of the repo (API-13)
    expect(nameKey('[::1]~o~r')).toBe('[::1]/o/r')
    expect(nameKey('git@GitHub.com:O/R.git')).toBe('github.com/o/r')
    expect(keyDocName('localhost/o/r')).toBe('localhost.~o~r')
    expect(nameKey(keyDocName('localhost/o/r'))).toBe('localhost/o/r')
    expect(nameRuleError('github.com~o~r', 'https://github.com/o/r')).toBeUndefined()
    expect(nameRuleError('plain', 5)).toBeUndefined()
    expect(nameRuleError('github.com~o~r', undefined)).toMatch(/needs a URL/)
  })
})

describe('round 4: request log scrub', () => {
  const url = 'https://x-token:plainSecretValue789@github.com/o/r'
  it('a token encoded 3 times is not logged', async () => {
    await request.get(`/v1/wiki/${encodeURIComponent(encodeURIComponent(encodeURIComponent(url)))}`).set(AUTH)
    expect(lines.join('')).not.toContain('plainSecretValue789')
  })
  it.each(['%ff', '%e2%28', '%c3'])('a broken sequence %s right before an encoded token does not leak it', async (bad) => {
    await request.get(`/v1/wiki/${bad}${encodeURIComponent(url)}`).set(AUTH)
    const reqLines = logLines().filter(l => l.req?.url)
    expect(reqLines.length).toBeGreaterThan(0)
    expect(JSON.stringify(reqLines)).not.toContain('plainSecretValue789')
  })
  it.each(['%zz', '%', '%e2%28', '%ff'])('a broken sequence %s next to an encoded token does not leak it', async (bad) => {
    await request.get(`/v1/wiki/${encodeURIComponent(url)}${bad}`).set(AUTH)
    const reqLines = logLines().filter(l => l.req?.url)
    expect(reqLines.length).toBeGreaterThan(0)
    expect(JSON.stringify(reqLines)).not.toContain('plainSecretValue789')
  })
})

// ─── Round 4 helper findings ───────────────────────────────────────────

describe('round 4 helper: a doc name reads back to the key it was made from', () => {
  it.each([
    'https://git.sr.ht/~sircmpwn/scdoc', 'https://h.io/a%25b/c', 'https://h.io/a%2541/c', 'http://localhost:3000/o/r', 'https://[::1]:8080/a/b',
    'https://github.com/evil/y%2F..%2F..%2Fvictim%2Fx', 'https://x.visualstudio.com/DefaultCollection/p/_git/r',
  ])('nameKey(docRepoName(%s)) is its docKey and the rule takes it', (url) => {
    expect(nameKey(docRepoName(url))).toBe(docKey(url))
    expect(nameRuleError(docRepoName(url), url)).toBeUndefined()
  })

  it('a sourcehut "~user" URL run: its docs open under the registered row and under its doc name', async () => {
    const url = 'https://git.sr.ht/~sircmpwn/scdoc'
    expect(docRepoName(url)).toBe('git.sr.ht~%7esircmpwn~scdoc')
    doc(docRepoName(url), 'hl_overview', 'scdoc docs')
    const name = (await request.get('/v1/wiki').set(AUTH)).body.data.repos[0].name
    expect(name).toBe(docRepoName(url))
    expect((await request.get(`/v1/wiki/${encodeURIComponent(name)}/hl_overview`).set(AUTH)).body.data.content).toBe('scdoc docs')
    repo('scdoc', url)
    expect((await request.get('/v1/wiki/scdoc/hl_overview').set(AUTH)).body.data.content).toBe('scdoc docs')
    expect((await request.get('/v1/repos').set(AUTH)).body.data.find((r: any) => r.name === 'scdoc').hasDocs).toBe(true)
  })

  it('a doc name with "~..~" parts never counts as the repo the dots would lead to', async () => {
    repo('victim-x', 'https://github.com/victim/x')
    doc(docRepoName('https://github.com/evil/y%2F..%2F..%2Fvictim%2Fx'), 'DBs', 'evil docs')
    doc('github.com~evil~..~victim~x', 'APIs', 'legacy dotted docs')
    const repos = (await request.get('/v1/wiki').set(AUTH)).body.data.repos
    expect(repos.map((r: any) => r.name)).not.toContain('victim-x')
    expect((await request.get('/v1/repos').set(AUTH)).body.data.find((r: any) => r.name === 'victim-x').hasDocs).toBe(false)
    expect((await request.get('/v1/wiki/victim-x/DBs').set(AUTH)).status).toBe(404)
    expect((await request.get('/v1/wiki/victim-x/APIs').set(AUTH)).status).toBe(404)
  })
})

describe('round 4 helper: a password with an encoded "@" or "/" is not logged', () => {
  it('a raw "@" in the password is scrubbed up to the last "@"', async () => {
    await request.get('/v1/wiki/https:%2F%2Fu:p@ss-secret-1234@github.com%2Fo%2Fr/raw').set(AUTH)
    expect(JSON.stringify(logLines().filter(l => l.req?.url))).not.toContain('ss-secret-1234')
  })
  it('a broken byte inside the encoded "//" does not stop the decode', async () => {
    await request.get('/v1/wiki/https%3A%ff%2F%2Fdeploy%3AplainSecretValue456%40github.com%2Fo%2Fr/raw').set(AUTH)
    const reqLines = logLines().filter(l => l.req?.url)
    expect(reqLines.length).toBeGreaterThan(0)
    expect(JSON.stringify(reqLines)).not.toContain('plainSecretValue456')
  })

  it.each(['https://user:p%40ssword123456@github.com/o/r', 'https://user:pa%2Fss-secret-9876@github.com/o/r', 'https://u:a%40b%2Fc-secret-5432@github.com/o/r'])('%s', async (url) => {
    await request.get(`/v1/wiki/${encodeURIComponent(url)}/raw`).set(AUTH)
    const reqLines = logLines().filter(l => l.req?.url)
    expect(reqLines.length).toBeGreaterThan(0)
    const text = JSON.stringify(reqLines)
    for (const part of ['ssword123456', 'secret-9876', 'secret-5432']) expect(text).not.toContain(part)
  })
})

// ─── Round 5 (re-test 3) ───────────────────────────────────────────────

describe('round 5: a "~" name whose first part is not a host is plain', () => {
  it.each(['v1.2~notes', '999.1~x'])('%s: plain, registers with any URL, lists and opens as itself', async (name) => {
    expect(nameKey(name)).toBeUndefined()
    expect(nameRuleError(name, 'https://github.com/o/anything')).toBeUndefined()
    expect((await request.post('/v1/repos').set(AUTH).send({ name, url: 'https://github.com/o/anything' })).status).toBe(201)
    doc(name, 'DBs', `${name} docs`)
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)).toEqual([name])
    expect((await request.get(`/v1/wiki/${encodeURIComponent(name)}/DBs`).set(AUTH)).body.data.content).toBe(`${name} docs`)
  })

  it.each(['node.js~tools', 'docs.v2~api', 'a.b~c', 'socket.io~fork'])('%s parses as a host, so it is key-shaped (refused with a URL of another key)', async (name) => {
    expect(nameKey(name)).toBeDefined()
    expect((await request.post('/v1/repos').set(AUTH).send({ name, url: 'https://github.com/o/anything' })).status).toBe(400)
  })

  it('every key-shaped "~" name reads back to its own doc name', () => {
    for (const name of ['github.com~o~r', 'GitHub.com~O~R.git', '[::1]~a~b', 'h:8000~o~r', 'git.sr.ht~%7eu~r', 'node.js~tools']) {
      const key = nameKey(name)!
      expect(nameKey(keyDocName(key))).toBe(key)
    }
  })
})

describe('round 5: a wiki lookup answers under the asked registered name', () => {
  it('two rows of one URL: each answers under its own name with the URL docs', async () => {
    repo('aaa', 'https://github.com/o/r')
    repo('victim-x', 'https://github.com/o/r')
    doc('github.com~o~r', 'DBs', 'url docs')
    for (const name of ['aaa', 'victim-x']) {
      const idx = await request.get(`/v1/wiki/${name}`).set(AUTH)
      expect(idx.body.data.name ?? idx.body.data.repo).toBe(name)
      expect((await request.get(`/v1/wiki/${name}/DBs`).set(AUTH)).body.data.content).toBe('url docs')
    }
  })
})

describe('round 5: the error line for a path Express cannot decode', () => {
  it.each([
    ['%zz', 'https://x:ghp_FAKEtoken1234567890abcd@github.com/o/r', 'FAKEtoken1234567890abcd'],
    ['%zz', 'https://u:plainSecretValue321@github.com/o/r', 'plainSecretValue321'],
  ])('a broken %s next to an encoded token: no line holds the token', async (bad, url, secret) => {
    await request.get(`/v1/wiki/${encodeURIComponent(url)}${bad}`).set(AUTH)
    expect(lines.some(l => l.includes('"level":50'))).toBe(true)
    expect(lines.join('\n')).not.toContain(secret)
  })
})

describe('round 5: scrubDecoded, directly', () => {
  it('text with %XX and nothing to scrub comes back as it was', () => {
    expect(scrubDecoded('/v1/wiki/a%2Fb%20c', scrub)).toBe('/v1/wiki/a%2Fb%20c')
  })
  it('a password with an encoded "/" behind a raw "//" is scrubbed before decoding splits it', () => {
    expect(scrubDecoded('fetch https://u:pa%2Fss-secret-1111@github.com/o/r failed', scrub)).not.toContain('secret-1111')
  })
})
