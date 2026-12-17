// AWS e2e run 6 (2026-12-16) and the api-12 re-test: R6-3 (a stopped
// worker shown healthy for ~3 min), R6-4 (the ask route drops `model`), a URL
// password echoed by /repos answers, and R5-S1 (a same-URL row takes another
// row's legacy docs).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { lines, table, fetchRoutes, tableFault, AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api13-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'info'
  return {
    lines: [] as string[],
    table: [] as Record<string, any>[],
    fetchRoutes: [] as [RegExp, (url: string) => any][],
    tableFault: { get: undefined as any },
    AUTH_TOKEN: 'api13-test-bearer-0123456789',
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
    if (cmd._type === 'Put') {
      const at = table.findIndex(r => r.repository_name === cmd.Item.repository_name && r.analysis_timestamp === cmd.Item.analysis_timestamp)
      if (at >= 0) table.splice(at, 1)
      table.push({ ...cmd.Item })
    }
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
import { withoutUserinfo, docRepoName, docKey, nameKey, nameRuleError } from '../../src/utils/repo-key.js'
import { askModelError } from '../../src/routes/ask.js'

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


// ─── R6-3 ──────────────────────────────────────────────────────────────

const Q = 'investigate-task-queue'
const pollersAt = (rows: Record<string, [string, string][]>) => {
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
const allQueues = (rows: [string, string][]) => ({ [`${Q}|1`]: rows, [`${Q}|2`]: rows, [`${Q}-clone|2`]: rows })

describe('R6-3: a worker that stopped is not shown healthy', () => {
  it('none: no pollers -> one stopped worker-1, /health stopped', async () => {
    remote()
    pollersAt(allQueues([]))
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 0, healthy: 0 })
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: false, count: 0, status: 'stopped' })
  })

  it('one stopped: last poll 2 min ago (still listed by Temporal) -> unknown, never healthy', async () => {
    remote()
    pollersAt(allQueues([['w-stopped', ago(2 * 60_000)]]))
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data).toMatchObject({ total: 1, healthy: null })
    expect(res.body.data.workers[0].status).toBe('unknown')
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: false, count: null, status: 'unknown', listed: 1 })
  })

  it('one stopped 100 s ago -> unknown (past one long poll plus slack)', async () => {
    remote()
    pollersAt(allQueues([['w-stopped', ago(100_000)]]))
    expect((await request.get('/v1/workers').set(AUTH)).body.data.workers[0].status).toBe('unknown')
  })

  it('two, one stopped: healthy 1 of total 2 on /workers, count 1 on /health', async () => {
    remote()
    pollersAt(allQueues([['w-live', ago(5_000)], ['w-stopped', ago(150_000)]]))
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data).toMatchObject({ total: 2, healthy: 1 })
    expect(res.body.data.workers.map((w: any) => [w.identity, w.status])).toEqual([['w-live', 'healthy'], ['w-stopped', 'unknown']])
    expect((await request.get('/v1/health')).body.data.worker).toEqual({ connected: true, count: 1, status: 'healthy' })
  })

  it('after a deploy: 3 old identities (2 min) and 3 new ones -> healthy 3, the old 3 unknown', async () => {
    remote()
    const old: [string, string][] = ['a', 'b', 'c'].map(x => [`old-${x}`, ago(2 * 60_000)])
    const fresh: [string, string][] = ['a', 'b', 'c'].map(x => [`new-${x}`, ago(3_000)])
    pollersAt(allQueues([...old, ...fresh]))
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data).toMatchObject({ total: 6, healthy: 3 })
    expect((await request.get('/v1/health')).body.data.worker).toMatchObject({ count: 3, status: 'healthy' })
  })

  it('a live idle worker (newest poll 60-80 s old, a long poll just ending) stays healthy', async () => {
    remote()
    pollersAt(allQueues([['w-idle', ago(80_000)]]))
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: 1, healthy: 1 })
  })

  it('Temporal error on every queue -> unknown, no counts', async () => {
    remote()
    pollersAt({})
    expect((await request.get('/v1/workers').set(AUTH)).body.data).toMatchObject({ total: null, healthy: null })
    expect((await request.get('/v1/health')).body.data.worker.status).toBe('unknown')
  })

  it.each([[89_000, true], [91_000, false]])('freshPoll at %i ms -> %s (the 90 s window)', (age, fresh) => {
    const now = Date.parse('2026-12-16T07:00:00Z')
    expect(freshPoll(new Date(now - age).toISOString(), now)).toBe(fresh)
  })
})

// ─── R6-4 ──────────────────────────────────────────────────────────────

const askboxSays = (status: number, body: unknown) => fetchRoutes.push([/:8082\/ask$/, () => status < 300 ? ok(body) : { ...fail(status, JSON.stringify(body)), json: async () => body }])
const sentToAskbox = () => {
  const call = mockFetch.mock.calls.find(c => /\/ask$/.test(String(c[0])) && (c as any[])[1]?.method === 'POST') as any[] | undefined
  return call ? JSON.parse(call[1].body) : undefined
}

describe('R6-4: the ask route passes the caller\'s model', () => {
  it.each([
    'sonnet', 'OPUS', 'claude-opus-5-5', 'us.anthropic.claude-opus-4-6-v1',
    'arn:aws:bedrock:us-east-1:000000000000:inference-profile/us.anthropic.claude-haiku-5-5', ' sonnet ', 'x'.repeat(200),
  ])('model %j reaches the askbox unchanged', async (model) => {
    askboxSays(200, { id: 'j1', status: 'queued' })
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ success: true, askId: 'j1' })
    expect(sentToAskbox()).toEqual({ question: 'q', model })
  })

  it.each([
    ['no model', {}], ['null', { model: null }], ['empty', { model: '' }], ['blank', { model: '   ' }],
  ])('%s: no model is sent (the askbox default runs, as before)', async (_l, extra) => {
    askboxSays(200, { id: 'j1', status: 'queued' })
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', ...extra })
    expect(res.status).toBe(200)
    expect(sentToAskbox()).toEqual({ question: 'q' })
  })

  it.each([
    ['a number', 5], ['true', true], ['a list', ['sonnet']], ['an object', { id: 'sonnet' }],
    ['201 chars', 'x'.repeat(201)], ['10 000 chars', 'x'.repeat(10_000)], ['a newline', 'sonnet\nx'], ['a NUL', 'son\u0000net'],
    ['a tab', 'son\tnet'], ['U+2028', 'son\u2028net'], ['a bidi control', 'son\u202enet'], ['a C1 control', 'son\u0085net'],
  ])('model as %s: 400 with a plain message, nothing sent', async (_l, model) => {
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model })
    expect(res.status).toBe(400)
    expect(res.body.data.success).toBe(false)
    expect(res.body.data.error).toMatch(/^model must /)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('an unknown model ID: the askbox 400 is a 400 with a plain message, its text not relayed', async () => {
    askboxSays(400, { detail: 'model is not allowed in Claude API mode. secret-ish detail' })
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model: 'claude-made-up-9' })
    expect(res.status).toBe(400)
    expect(res.body.data).toMatchObject({ success: false, error: expect.stringMatching(/does not run this model/) })
    expect(res.text).not.toContain('secret-ish')
    expect(sentToAskbox()).toEqual({ question: 'q', model: 'claude-made-up-9' })
  })

  it('an askbox 400 with no model sent is answered as before (200, success false)', async () => {
    askboxSays(400, { detail: 'x' })
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q' })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ success: false, error: 'askbox returned 400' })
  })

  it('GET /ask/arch/:id and the list carry the job\'s model', async () => {
    const job = { id: 'j1', question: 'q', status: 'completed', adapter: 'claude-agent-sdk', model: 'us.anthropic.claude-haiku-5-5', answer: 'a', created_at: 1, tool_calls: 2 }
    fetchRoutes.push([/:8082\/ask\/j1$/, () => ok(job)])
    expect((await request.get('/v1/ask/arch/j1').set(AUTH)).body.data).toMatchObject({ askId: 'j1', model: 'us.anthropic.claude-haiku-5-5' })
    fetchRoutes.push([/:8082\/ask$/, () => ok([job, { ...job, id: 'j2', model: undefined }])])
    const jobs = (await request.get('/v1/ask/arch').set(AUTH)).body.data.jobs
    expect(jobs.map((j: any) => j.model)).toEqual(['us.anthropic.claude-haiku-5-5', null])
  })

  it('askModelError: absent is fine', () => {
    expect(askModelError(undefined)).toBeUndefined()
    expect(askModelError(null)).toBeUndefined()
  })
})

// ─── /repos: no URL userinfo in answers or logs ────────────────────────

const PW = 'hunter2-fake-pw-0001'
// [label, stored url, the url as answered]
const URLS: [string, string, string][] = [
  ['user and password', `https://alice:${PW}@github.com/o/r`, 'https://github.com/o/r'],
  ['password, no user', `https://:${PW}@github.com/o/r`, 'https://github.com/o/r'],
  ['a token as the user', `https://${PW}@github.com/o/r`, 'https://github.com/o/r'],
  ['percent-encoded password', `https://alice:${PW}%40%2F%3A@github.com/o/r`, 'https://github.com/o/r'],
  ['uppercase scheme', `HTTPS://ALICE:${PW}@GitHub.com/o/r`, 'HTTPS://GitHub.com/o/r'],
  ['a raw @ in the password', `https://alice:${PW}@x@github.com/o/r`, 'https://github.com/o/r'],
  ['a raw / in the password (does not parse)', `https://alice:${PW}/x@github.com/o/r`, 'https://github.com/o/r'],
  ['a raw ? in the password (does not parse)', `https://alice:${PW}?x@github.com/o/r`, 'https://github.com/o/r'],
  ['a raw # in the password (does not parse)', `https://alice:${PW}#x@github.com/o/r`, 'https://github.com/o/r'],
  ['http with a port', `http://alice:${PW}@git.local:8080/o/r`, 'http://git.local:8080/o/r'],
  ['ssh:// with a password', `ssh://git:${PW}@github.com/o/r.git`, 'ssh://github.com/o/r.git'],
  ['scp form with a password', `git:${PW}@github.com:o/r.git`, 'git@github.com:o/r.git'],
  ['two URLs with userinfo', `https://alice:${PW}@github.com/o/r?mirror=https://bob:${PW}@m.local/r`, 'https://github.com/o/r?mirror=https://m.local/r'],
]
const NO_USERINFO: string[] = ['https://github.com/o/r', 'git@github.com:o/r.git', 'https://github.com/o/r@v1', 'https://h/x?next=a@b', 'plain-name']

const noPw = (text: string) => expect(text).not.toContain(PW)

describe('/repos answers and logs hold no URL userinfo; the table keeps the URL', () => {
  it.each(URLS)('POST, GET list, GET one, PUT, PATCH with %s', async (_l, url, answered) => {
    const post = await request.post('/v1/repos').set(AUTH).send({ name: 'r', url })
    expect(post.status).toBe(201)
    expect(post.body.data.url).toBe(answered)
    noPw(post.text)
    // The stored value is what the worker clones with.
    expect(table.find(r => r.repository_name === 'r')?.url).toBe(url)
    const list = await request.get('/v1/repos').set(AUTH)
    expect(list.body.data.map((x: any) => x.url)).toEqual([answered])
    noPw(list.text)
    const one = await request.get('/v1/repos/r').set(AUTH)
    expect(one.body.data.url).toBe(answered)
    noPw(one.text)
    const put = await request.put('/v1/repos/r').set(AUTH).send({ enabled: false })
    expect(put.status).toBe(200)
    noPw(put.text)
    const putUrl = await request.put('/v1/repos/r').set(AUTH).send({ url })
    noPw(putUrl.text)
    const patch = await request.patch('/v1/repos/r').set(AUTH).send({ enabled: true })
    expect(patch.status).toBe(200)
    expect(patch.body.data.url).toBe(answered)
    noPw(patch.text)
    const patchUrl = await request.patch('/v1/repos/r').set(AUTH).send({ url })
    noPw(patchUrl.text)
    noPw(lines.join('\n'))
  })

  it.each(NO_USERINFO)('%s is answered as stored', async (url) => {
    const post = await request.post('/v1/repos').set(AUTH).send({ name: 'r', url })
    expect(post.body.data.url).toBe(url)
    expect((await request.get('/v1/repos/r').set(AUTH)).body.data.url).toBe(url)
  })

  it.each([
    [`https://alice:${PW}@github.com/o/r`],
    [`https://${PW}@github.com/o/r`],
    [`git:${PW}@github.com:o/r`],
  ])('a name holding userinfo (%s) is refused by POST and by a PATCH rename', async (name) => {
    const post = await request.post('/v1/repos').set(AUTH).send({ name, url: 'https://github.com/o/r' })
    expect(post.status).toBe(400)
    expect(post.body.error).toMatch(/user or password/)
    noPw(post.text)
    repo('plain', 'https://github.com/o/r')
    const patch = await request.patch('/v1/repos/plain').set(AUTH).send({ name })
    expect(patch.status).toBe(400)
    noPw(patch.text)
    expect(table.map(r => r.repository_name)).toEqual(['plain'])
  })

  it('an existing row whose name holds a password is listed without it, and still updatable by its name', async () => {
    const name = `https://alice:${PW}@github.com/o/r`
    repo(name, name)
    const list = await request.get('/v1/repos').set(AUTH)
    expect(list.body.data.map((x: any) => x.name)).toEqual(['https://github.com/o/r'])
    noPw(list.text)
    const patch = await request.patch(`/v1/repos/${encodeURIComponent(name)}`).set(AUTH).send({ enabled: false })
    expect(patch.status).toBe(200)
    noPw(patch.text)
    noPw(lines.join('\n'))
  })

  it('PATCH of an unknown name with a password: the 404 does not echo it', async () => {
    const res = await request.patch(`/v1/repos/${encodeURIComponent(`https://alice:${PW}@github.com/o/x`)}`).set(AUTH).send({ enabled: false })
    expect(res.status).toBe(404)
    noPw(res.text)
  })

  it('withoutUserinfo is linear on 1 MB adversarial input', () => {
    const N = 1_000_000
    for (const s of ['//x'.repeat(N / 3), '@' + '//'.repeat(N / 2), '//' + 'a'.repeat(N), 'a'.repeat(N) + ':' + 'b'.repeat(N), '//@'.repeat(N / 3), 'a:' + 'b@'.repeat(N / 2)]) {
      const t = performance.now()
      withoutUserinfo(s)
      expect(performance.now() - t).toBeLessThan(1000)
    }
  })
})

// ─── R5-S1 ─────────────────────────────────────────────────────────────

const U = 'https://github.com/victim/x'
const wikiNames = async () => (await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((x: any) => x.name).sort()
const section = async (name: string, step: string) => (await request.get(`/v1/wiki/${encodeURIComponent(name)}/${step}`).set(AUTH))

describe('R5-S1: a same-URL row does not take another row\'s docs', () => {
  it('registering the URL string as a name (same URL): the legacy URL docs stay with x too', async () => {
    repo('x', U)
    doc(U, 'hl_overview', 'legacy url docs')
    expect((await request.post('/v1/repos').set(AUTH).send({ name: U, url: U })).status).toBe(201)
    expect(await wikiNames()).toEqual([U, 'x'].sort())
    expect((await section('x', 'hl_overview')).body.data.content).toBe('legacy url docs')
    expect((await section(U, 'hl_overview')).body.data.content).toBe('legacy url docs')
    expect((await request.get('/v1/repos').set(AUTH)).body.data.find((r: any) => r.name === 'x').hasDocs).toBe(true)
  })

  it('registering the "~" doc name (same URL): new URL-run docs stay with x too', async () => {
    repo('x', U)
    repo('github.com~victim~x', U)
    doc('github.com~victim~x', 'APIs', 'url-run docs')
    expect(await wikiNames()).toEqual(['github.com~victim~x', 'x'])
    expect((await section('x', 'APIs')).body.data.content).toBe('url-run docs')
    expect((await section('github.com~victim~x', 'APIs')).body.data.content).toBe('url-run docs')
  })

  it('another spelling registered (github.com~Victim~X, same URL): x lists and opens its docs', async () => {
    repo('x', U)
    repo('github.com~Victim~X', `${U}.git`)
    doc('github.com~Victim~X', 'DBs', 'daily docs of that row')
    expect(await wikiNames()).toEqual(['github.com~Victim~X', 'x'])
    const idx = await request.get('/v1/wiki/x').set(AUTH)
    expect(idx.body.data.sections.map((s: any) => s.id)).toEqual(['DBs'])
    expect((await section('x', 'DBs')).body.data.content).toBe('daily docs of that row')
  })

  it('an scp-shaped name of its own URL: the same', async () => {
    repo('x', U)
    repo('git@github.com:victim/x.git', U)
    doc('git@github.com:victim/x.git', 'APIs', 'scp docs')
    expect((await section('x', 'APIs')).body.data.content).toBe('scp docs')
  })

  it('another repo never shows them: y (other URL), and a URL-shaped row of another URL', async () => {
    repo('x', U)
    repo(U, U)
    repo('y', 'https://github.com/other/y')
    repo('https://github.com/victim/z', 'https://github.com/evil/z')
    doc(U, 'hl_overview', 'X DOCS')
    doc('https://github.com/victim/z', 'hl_overview', 'Z AMBIGUOUS')
    expect(await wikiNames()).toEqual([U, 'x'].sort())
    expect((await section('y', 'hl_overview')).status).toBe(404)
    expect((await request.get('/v1/wiki/y/raw').set(AUTH)).text).not.toContain('X DOCS')
    expect((await section('x', 'hl_overview')).body.data.content).toBe('X DOCS')
    expect((await request.get('/v1/wiki/x/raw').set(AUTH)).text).not.toContain('Z AMBIGUOUS')
  })

  it('a "~" row of another URL keeps only its own docs; x does not get them', async () => {
    repo('x', U)
    repo('github.com~victim~x', 'https://github.com/evil/y')
    doc('github.com~victim~x', 'APIs', 'EVIL')
    expect((await section('x', 'APIs')).status).toBe(404)
    expect((await section('github.com~victim~x', 'APIs')).body.data.content).toBe('EVIL')
  })

  it('a plain row of the same URL keeps its own daily docs to itself', async () => {
    repo('x', U)
    repo('x-copy', U)
    doc('x-copy', 'APIs', 'copy docs')
    expect((await section('x', 'APIs')).status).toBe(404)
    expect((await section('x-copy', 'APIs')).body.data.content).toBe('copy docs')
  })
})

// ─── Round 2: one rule for "same repo" (docKey) ────────────────────────

const KELVIN = 'K'
// [label, row app's URL, the other repo's URL] — two different repos each time.
const APART: [string, string, string][] = [
  ['only the port', 'https://git.corp:9443/team/app', 'https://git.corp:8443/team/app'],
  ['a port vs none', 'https://git.corp/team/app', 'https://git.corp:8443/team/app'],
  ['only path case, unknown host', 'https://git.corp/team/app', 'https://git.corp/Team/App'],
  ['U+212A vs k, unknown host', 'https://git.corp/team/k', `https://git.corp/team/${KELVIN}`],
  ['U+212A vs k, known host (no Unicode folding)', 'https://github.com/team/k', `https://github.com/team/${KELVIN}`],
]
const content = async (name: string) => {
  const r = await request.get(`/v1/wiki/${encodeURIComponent(name)}/hl_overview`).set(AUTH)
  return r.status === 200 ? r.body.data.content : r.status
}

describe('round 2: docs are shared only between rows of the same repository', () => {
  it.each(APART)('%s: a registered URL-named row of the other repo (its daily docs) does not show in app', async (_l, mine, other) => {
    repo('app', mine)
    repo(other, other)
    doc(other, 'hl_overview', 'OTHER')
    expect(await content('app')).toBe(404)
    expect((await request.get('/v1/wiki/app/raw').set(AUTH)).text).not.toContain('OTHER')
    expect(await content(other)).toBe('OTHER')
  })

  it.each(APART)('%s: a registered "~" row of the other repo (prefix scan) does not show in app', async (_l, mine, other) => {
    const tilde = docRepoName(other)
    repo('app', mine)
    repo(tilde, other)
    doc(tilde, 'hl_overview', 'OTHER')
    expect(await content('app')).toBe(404)
    expect(await content(tilde)).toBe('OTHER')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)).toEqual([tilde])
  })

  it.each(APART)('%s: an unregistered start by URL of the other repo (new "~" docs and legacy URL docs) does not show in app', async (_l, mine, other) => {
    repo('app', mine)
    doc(docRepoName(other), 'hl_overview', 'OTHER')
    doc(other, 'APIs', 'OTHER LEGACY')
    expect(await content('app')).toBe(404)
    expect((await request.get('/v1/wiki/app/APIs').set(AUTH)).status).toBe(404)
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)).not.toContain('app')
  })

  it.each(APART)('%s: the name rule takes them apart too (POST 400, start 400)', async (_l, mine, other) => {
    expect((await request.post('/v1/repos').set(AUTH).send({ name: other, url: mine })).status).toBe(400)
    repo(docRepoName(mine), other)
    const res = await request.post('/v1/investigate/single').set(AUTH).send({ repo_name: mine })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/a different repository is registered/)
  })

  it('a start by URL saves docs under a name that keeps port and path case', () => {
    expect(docRepoName('https://git.corp:9443/Team/App.git')).toBe('git.corp:9443~Team~App')
    expect(docRepoName('https://git.corp:443/team/app')).toBe('git.corp~team~app')
    expect(docRepoName('ssh://git@git.corp:22/team/app')).toBe('git.corp~team~app')
    expect(docRepoName('ssh://git@git.corp:2222/team/app')).toBe('git.corp:2222~team~app')
    expect(docRepoName('https://GitHub.com/Chalk/Strip-Ansi')).toBe('github.com~chalk~strip-ansi')
    expect(nameKey('git.corp:9443~Team~App')).toBe(docKey('https://git.corp:9443/Team/App'))
  })

  // [row URL, a doc name of the same repo]
  const SAME: [string, string][] = [
    ['https://git.corp/team/app', 'https://git.corp/team/app'],
    ['https://git.corp/team/app', 'http://git.corp/team/app'],
    ['https://git.corp/team/app', 'https://GIT.CORP/team/app.git/'],
    ['https://git.corp/team/app', 'https://git.corp:443/team/app'],
    ['https://git.corp/team/app', 'https://deploy:fake-pw-1@git.corp/team/app'],
    ['https://git.corp/team/app', 'https://git.corp//team//app/'],
    ['https://git.corp/team/app', 'git.corp~team~app'],
    ['https://git.corp:9443/Team/App', 'https://git.corp:9443/Team/App.git'],
    ['https://git.corp:9443/Team/App', 'git.corp:9443~Team~App'],
    ['https://github.com/O/R', 'https://www.github.com/o/r'],
    ['https://github.com/O/R', 'github.com~o~r'],
    ['https://gitlab.com/Group/Proj', 'https://gitlab.com/group/proj'],
  ]
  it.each(SAME)('row at %s shares docs saved under %s (same repo)', async (url, docName) => {
    repo('app', url)
    doc(docName, 'hl_overview', 'SAME REPO')
    expect(await content('app')).toBe('SAME REPO')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)).toEqual(['app'])
  })

  it.each(SAME.filter(([, n]) => !/@/.test(n)))('row at %s and a registered row named %s (its own URL) share', async (url, docName) => {
    repo('app', url)
    repo(docName, /^https?:/i.test(docName) ? docName : url)
    doc(docName, 'hl_overview', 'SAME REPO')
    expect(await content('app')).toBe('SAME REPO')
  })

  it('an scp-named row of its own URL on a known host shares across case', async () => {
    repo('app', 'https://github.com/o/r')
    repo('git@github.com:O/R.git', 'https://github.com/o/r')
    doc('git@github.com:O/R.git', 'hl_overview', 'SAME REPO')
    expect(await content('app')).toBe('SAME REPO')
  })

  it('old docs under the port-less, lower-cased name no longer show under a port or mixed-case row', async () => {
    repo('app', 'https://git.corp:9443/Team/App')
    doc('git.corp~team~app', 'hl_overview', 'OLD LOOSE NAME')
    expect(await content('app')).toBe(404)
    expect(await content('git.corp~team~app')).toBe('OLD LOOSE NAME')
  })
})

describe('round 2: should-fix items', () => {
  it('GET /wiki lists a legacy name holding a password without it', async () => {
    const name = `https://alice:${PW}@github.com/victim/x`
    repo(name, name)
    doc(name, 'hl_overview', 'x docs')
    const res = await request.get('/v1/wiki').set(AUTH)
    expect(res.body.data.repos.map((r: any) => r.name)).toEqual(['https://github.com/victim/x'])
    noPw(res.text)
  })
})

// ─── Round 3: the doc name a start writes reads back to the same key ───

describe('round 3: write key and read key agree for every scheme and port', () => {
  const ROUND_TRIP = [
    'http://git.corp:443/team/app', 'https://git.corp:80/team/app', 'http://git.corp:8080/team/app', 'https://git.corp:8443/Team/App',
    'http://git.corp/team/app', 'https://git.corp:443/team/app', 'http://git.corp:80/team/app',
    'ssh://git@git.corp/team/app', 'ssh://git@git.corp:22/team/app', 'ssh://git@git.corp:2222/team/app', 'ssh://git@git.corp:443/team/app',
    'ssh://git@xn--bcher-kva.example:2222/t/a', 'https://bücher.example/t/a', 'https://[::1]:8443/t/a', 'http://localhost:3000/o/r',
  ]
  it.each(ROUND_TRIP)('%s: nameKey(docRepoName) is its docKey, and the name rule takes the pair', (url) => {
    expect(nameKey(docRepoName(url))).toBe(docKey(url))
    expect(nameRuleError(docRepoName(url), url)).toBeUndefined()
  })

  it('an ssh URL with a non-ASCII host (git sends it as typed, not as punycode): the "~" name of its punycode key is refused', () => {
    const url = 'ssh://git@bücher.example:2222/t/a'
    expect(nameRuleError(docRepoName(url), url)).toMatch(/must name the same repository/)
  })

  it.each([['http://h:443/t/a', 'h/t/a'], ['https://h:80/t/a', 'h/t/a'], ['ssh://h:22/t/a', 'h/t/a'], ['http://h:8080/t/a', 'h:8080/t/a'], ['ssh://h:2222/t/a', 'h:2222/t/a']])('docKey(%s) is %s', (url, key) => {
    expect(docKey(url)).toBe(key)
  })

  it.each(ROUND_TRIP.filter(u => /^https?:/.test(u)))('a row at %s opens its own new start docs, and a row registered under that doc name is accepted', async (url) => {
    repo('r', url)
    doc(docRepoName(url), 'hl_overview', 'OWN NEW DOCS')
    expect(await content('r')).toBe('OWN NEW DOCS')
    expect((await request.post('/v1/repos').set(AUTH).send({ name: docRepoName(url), url })).status).toBe(201)
  })
})

describe('round 3: tests for the re-test\'s surviving mutants', () => {
  it('d9: an scp name off the known hosts keeps path case: git@git.corp:Team/App does not join a row of git.corp/team/app', async () => {
    repo('app', 'https://git.corp/team/app')
    doc('git@git.corp:Team/App.git', 'hl_overview', 'OTHER')
    expect((await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)).not.toContain('app')
    expect((await request.get('/v1/repos').set(AUTH)).body.data.find((r: any) => r.name === 'app').hasDocs).toBe(false)
    expect(nameKey('git@git.corp:Team/App.git')).toBe('git.corp/Team/App')
  })

  it('d9: a registered scp row of its own mixed-case URL shows its docs under itself, not under the other repo', async () => {
    repo('app', 'https://git.corp/team/app')
    repo('git@git.corp:Team/App.git', 'https://git.corp/Team/App')
    doc('git@git.corp:Team/App.git', 'hl_overview', 'OTHER')
    expect(await content('git@git.corp:Team/App.git')).toBe('OTHER')
    expect(await content('app')).toBe(404)
  })

  it.each([
    ['d19: old visualstudio.com form', 'https://org.visualstudio.com/DefaultCollection/Proj/_git/Repo'],
    ['d27: dev.azure.com with mixed case', 'https://dev.azure.com/Org/Proj/_git/Repo'],
  ])('%s: old Azure start docs (lower-case "~" name) still open under the row', async (_l, url) => {
    repo('azrepo', url)
    doc('dev.azure.com~org~proj~_git~repo', 'hl_overview', 'AZURE DOCS')
    expect(await content('azrepo')).toBe('AZURE DOCS')
  })

  it('d30: ".GIT" on a known host is ".git" (lower-cased, then stripped)', async () => {
    repo('r', 'https://github.com/o/r')
    doc('https://github.com/O/R.GIT', 'hl_overview', 'SAME REPO')
    expect(await content('r')).toBe('SAME REPO')
    expect(docKey('https://github.com/O/R.GIT')).toBe('github.com/o/r')
  })

  it('d30: ".GIT" off the known hosts is part of the name', () => {
    expect(docKey('https://git.corp/t/a.GIT')).toBe('git.corp/t/a.GIT')
  })
})
