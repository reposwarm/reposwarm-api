// AWS e2e run 8 (2026-12-16) and the api-13 re-test: one doc key on write
// and read for every URL shape (S1, scp row URLs), hasDocs on GET
// /repos/:name (R8-3), and a model the askbox refuses logged as the caller's
// mistake, not a server error (R8-5).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { lines, table, fetchRoutes, tableFault, AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api14-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'info'
  return {
    lines: [] as string[],
    table: [] as Record<string, any>[],
    fetchRoutes: [] as [RegExp, (url: string) => any][],
    tableFault: { docScan: undefined as any },
    AUTH_TOKEN: 'api14-test-bearer-0123456789',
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

// A small table: Scan applies the filters the API sends, Get reads by key.
// tableFault.docScan makes the doc scan (prefix _result_) fail.
vi.mock('@aws-sdk/lib-dynamodb', () => {
  const scan = (p: any) => {
    const v = p.ExpressionAttributeValues || {}
    const f = String(p.FilterExpression || '')
    if (tableFault.docScan && v[':prefix'] === '_result_') throw tableFault.docScan
    let rows = table
    if (f.includes('#sk = :zero')) rows = rows.filter(r => r.analysis_timestamp === 0)
    if (v[':prefix'] !== undefined) rows = rows.filter(r => r.repository_name.startsWith(v[':prefix']))
    const ors = Object.keys(v).filter(k => /^:p\d+$/.test(k)).map(k => v[k])
    if (ors.length) rows = rows.filter(r => ors.some(x => r.repository_name.startsWith(x)))
    if (v[':step'] !== undefined) rows = rows.filter(r => r.step_name === v[':step'])
    return { Items: rows.map(r => ({ ...r })) }
  }
  const send = async (cmd: any) => {
    if (cmd._type === 'Scan') return scan(cmd)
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
import { docRepoName, docKey, nameKey, nameRuleError } from '../../src/utils/repo-key.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }

beforeEach(() => {
  lines.length = 0
  table.length = 0
  fetchRoutes.length = 0
  tableFault.docScan = undefined
  mockFetch.mockClear()
})

const repo = (name: string, url: string) => table.push({ repository_name: name, analysis_timestamp: 0, url, source: 'GitHub', enabled: true })
const doc = (name: string, step: string, content: string) =>
  table.push({ repository_name: `_result_${name}_${step}_abc123_v3`, analysis_timestamp: 1797401000 + table.length, step_name: step, result_content: content, created_at: '2026-12-16T06:10:00Z' })
const content = async (name: string) => {
  const r = await request.get(`/v1/wiki/${encodeURIComponent(name)}/hl_overview`).set(AUTH)
  return r.status === 200 ? r.body.data.content : r.status
}

// ─── Doc key: write key == read key, over every URL shape ──────────────
//
// Write side: a row's URL (registry: docKey(url)) and the doc name a start
// by that URL saves under (docRepoName(url)). Read side: nameKey of that doc
// name, and of the URL used as a name. All must be one key.

interface Shape { url: string; port: string; pathCase: string }
const SCHEMES = ['http', 'https', 'ssh', 'scp'] as const
const PORTS = ['', '22', '80', '443', '8000', '8443']
const DEFAULT = new Set(['', '22', '80', '443'])
function shapes(): Shape[] {
  const out: Shape[] = []
  for (const scheme of SCHEMES) for (const port of scheme === 'scp' ? [''] : PORTS)
    for (const host of ['git.corp', 'GIT.Corp']) for (const path of ['team/app', 'Team/App'])
      for (const slash of ['', '/']) for (const git of ['', '.git']) {
        const p = `${path}${git}${slash}`
        const url = scheme === 'scp' ? `git@${host}:${p}`
          : `${scheme}://${scheme === 'ssh' ? 'git@' : ''}${host}${port ? `:${port}` : ''}/${p}`
        out.push({ url, port: DEFAULT.has(port) ? '' : port, pathCase: path })
      }
  return out
}
const SHAPES = shapes()

describe('S1: one doc key on write and read for every scheme, port, case, slash and .git', () => {
  it('the table has every shape (3 schemes x 6 ports + scp, x 2 host case x 2 path case x 2 slash x 2 .git)', () => {
    expect(SHAPES).toHaveLength((3 * 6 + 1) * 16)
  })

  it.each(SHAPES.map(s => [s.url]))('%s: the doc name it writes reads back to its row key', (url) => {
    const write = docKey(url)
    expect(nameKey(docRepoName(url))).toBe(write)
    expect(nameRuleError(docRepoName(url), url)).toBeUndefined()
    // The URL itself used as a name (http(s) and git@ scp are key-shaped names).
    if (!url.startsWith('ssh://')) {
      expect(nameKey(url)).toBe(write)
      expect(nameRuleError(url, url)).toBeUndefined()
    }
  })

  it.each(SHAPES.map(s => [s.url]))('%s: a row of that URL opens the docs a start of its URL wrote', async (url) => {
    repo('r', url)
    doc(docRepoName(url), 'hl_overview', 'OWN DOCS')
    expect(await content('r')).toBe('OWN DOCS')
    expect((await request.get('/v1/repos').set(AUTH)).body.data[0].hasDocs).toBe(true)
  })

  it('must hold: two shapes share a key exactly when port (22/80/443 = none) and path case are the same', () => {
    let shared = 0, apart = 0
    for (const a of SHAPES) for (const b of SHAPES) {
      const same = a.port === b.port && a.pathCase === b.pathCase
      expect(docKey(a.url) === docKey(b.url), `${a.url} vs ${b.url}`).toBe(same)
      if (same) shared++; else apart++
    }
    expect(shared).toBeGreaterThan(0)
    expect(apart).toBeGreaterThan(0)
  })

  it.each([
    ['other non-default port', 'https://git.corp:8443/team/app', 'https://git.corp:8000/team/app'],
    ['non-default port vs none', 'https://git.corp:8443/team/app', 'git@git.corp:team/app.git'],
    ['path case (scp row)', 'git@git.corp:Team/App.git', 'https://git.corp/team/app'],
    ['path case (scp doc)', 'https://git.corp/team/app', 'git@git.corp:Team/App.git'],
    ['scp path that looks like a port', 'git@git.corp:8443/team/app.git', 'https://git.corp:8443/team/app'],
    // API-15: git reads u:pw@h:p as ssh host 'u' (the text before the first ':').
    ['a user:password before the @ (ssh host bob)', 'bob:fake-pw@git.corp:team/app.git', 'https://git.corp/team/app'],
  ])('%s: a row of one never shows the docs a start of the other wrote', async (_l, mine, other) => {
    repo('a', mine)
    doc(docRepoName(other), 'hl_overview', 'OTHER REPO')
    expect(await content('a')).toBe(404)
    expect((await request.get('/v1/repos').set(AUTH)).body.data[0].hasDocs).toBe(false)
  })

  it.each([
    ['github.com scp, mixed case', 'git@github.com:Chalk/Strip-Ansi.git', 'https://github.com/chalk/strip-ansi'],
    ['scp with a leading /', 'git@git.corp:/team/app.git', 'https://git.corp/team/app'],
  ])('%s: an scp row and an https start of the same repo share docs', async (_l, mine, other) => {
    repo('a', mine)
    doc(docRepoName(other), 'hl_overview', 'SAME REPO')
    expect(await content('a')).toBe('SAME REPO')
  })

  it.each([
    'https://x-access-token:fake-pw@git.corp:8443/team/app.git', 'http://u:p@git.corp:443/Team/App',
    'ssh://git:fake-pw@git.corp:2222/team/app', 'https://tok@github.com/O/R',
  ])('%s: a URL with userinfo is not read as scp; its row opens its own docs', async (url) => {
    expect(docKey(url)).toBe(docKey(url.replace(/\/\/[^@]*@/, '//')))
    repo('r', url)
    doc(docRepoName(url), 'hl_overview', 'OWN DOCS')
    expect(await content('r')).toBe('OWN DOCS')
  })

  // Round 2. git sends an scp path to ssh as typed: '?', '#', '%' and '..'
  // keep no URL meaning there, so such a row joins no https:// or ssh:// row.
  const LITERAL_SCP = [
    'git@git.corp:team/app?x', 'git@git.corp:team/app#x', 'git@git.corp:team/%41pp',
    'git@git.corp:team/%2e%2e/x', 'git@git.corp:../other/x', 'git@git.corp#x:team/b',
  ]
  const OTHERS = ['https://git.corp/team/app', 'https://git.corp/team/App', 'https://git.corp/x', 'https://git.corp/other/x']
  const OTHER_SPELLINGS = OTHERS.flatMap(o => [o, o.replace('https://', 'ssh://git@'), o.replace('https://', 'http://')])
  it.each(LITERAL_SCP)('%s: write key (row URL) equals read key (URL as name), and joins no https/ssh key', (url) => {
    expect(nameKey(url)).toBe(docKey(url))
    // The raw-text key, as on main: no host, so no https/ssh row of git.corp (with or without a path).
    expect(docKey(url).startsWith('raw git@')).toBe(true)
    for (const o of OTHER_SPELLINGS) {
      expect(docKey(url), o).not.toBe(docKey(o))
      // No start writes under an scp doc name (starts take http(s) only); its key joins none either.
      expect(nameKey(docRepoName(url)), o).not.toBe(docKey(o))
    }
  })
  it.each(LITERAL_SCP.flatMap(u => OTHERS.map(o => [u, o])))('%s row never shows the docs a start of %s wrote, and is not taken under its doc name', async (url, other) => {
    repo('a', url)
    doc(docRepoName(other), 'hl_overview', 'OTHER REPO')
    expect(await content('a')).toBe(404)
    expect((await request.post('/v1/repos').set(AUTH).send({ name: docRepoName(other), url })).status).toBe(400)
  })

  it.each([
    ['https:user@git.corp:8443/t/a', 'git.corp:8443/t/a'], ['http:user@git.corp:8443/t/a', 'git.corp:8443/t/a'],
    ['HTTPS:user@git.corp/t/a', 'git.corp/t/a'], ['HTTPS:user@git.corp:8443/t/a', 'git.corp:8443/t/a'], ['ssh:user@git.corp:t/a', ''], ['git:user@git.corp:t/a', ''],
  ])('%s: a known scheme and a colon is never read as scp', (url) => {
    // API-15: with no '//' git reads it as ssh to host 'https' (or 'ssh', ...),
    // so it is not read as a URL either: the raw-text key, with no host.
    expect(docKey(url)).toBe(`raw ${url}`)
    expect(docKey(url)).not.toBe(docKey('https://git.corp/8443/t/a'))
    expect(docKey(url)).not.toBe(docKey('https://git.corp:8443/t/a'))
  })

  it.each([
    ['git+ssh://git@git.corp:2222/t/a', 'git.corp:2222/t/a'], ['ftp://u@git.corp:2121/t/a', 'git.corp:2121/t/a'],
  ])('%s: another scheme URL (a "/" before "@") is not scp either', (url, key) => {
    expect(docKey(url)).toBe(key)
  })

  it.each([
    ['bob@git.corp:team/app.git', 'git.corp/team/app'], ['git@git.corp:team..x/a...b', 'git.corp/team..x/a...b'],
  ])('%s stays scp', (url, key) => {
    expect(docKey(url)).toBe(key)
  })

  it('an scp row named by its own URL is accepted by POST /repos', async () => {
    const res = await request.post('/v1/repos').set(AUTH).send({ name: 'git@git.corp:team/app.git', url: 'git@git.corp:team/app.git' })
    expect(res.status).toBe(201)
  })

  it('a plain user@host:path name stays a plain name (no key, no rule)', () => {
    expect(nameKey('a@b:c')).toBeUndefined()
    expect(nameRuleError('a@b:c', 'https://git.corp/t/a')).toBeUndefined()
  })
})

// ─── R8-3: hasDocs on GET /repos/:name ─────────────────────────────────

describe('R8-3: GET /repos/:name carries hasDocs as GET /repos does', () => {
  const rows = () => {
    repo('with-docs', 'https://github.com/o/a')
    doc('with-docs', 'hl_overview', 'A')
    repo('no-docs', 'https://github.com/o/b')
    repo('same-url', 'https://github.com/o/c')
    repo('same-url-2', 'https://github.com/O/C.git')
    doc('github.com~o~c', 'hl_overview', 'C')
    // A URL-shaped row of another URL: its docs are hidden, so no row of
    // either URL has them (the answer depends on the whole registry).
    repo('z', 'https://github.com/o/z')
    repo('https://github.com/o/z', 'https://github.com/evil/z')
    doc('https://github.com/o/z', 'hl_overview', 'AMBIGUOUS')
  }

  it('each row: the same hasDocs on both routes', async () => {
    rows()
    const list = (await request.get('/v1/repos').set(AUTH)).body.data
    expect(Object.fromEntries(list.map((r: any) => [r.name, r.hasDocs]))).toEqual({ 'with-docs': true, 'no-docs': false, 'same-url': true, 'same-url-2': true, z: false, 'https://github.com/o/z': false })
    for (const r of list) {
      const one = await request.get(`/v1/repos/${encodeURIComponent(r.name)}`).set(AUTH)
      expect(one.status).toBe(200)
      expect(one.body.data.hasDocs, r.name).toBe(r.hasDocs)
    }
  })

  it('the doc scan fails: the row is still answered, without hasDocs, and one warn line', async () => {
    rows()
    tableFault.docScan = new Error('scan down')
    const one = await request.get('/v1/repos/with-docs').set(AUTH)
    expect(one.status).toBe(200)
    expect(one.body.data.name).toBe('with-docs')
    expect(one.body.data).not.toHaveProperty('hasDocs')
    expect(lines.filter(l => /without hasDocs/.test(l)).map(l => JSON.parse(l).level)).toEqual([40])
  })

  it('an unknown name is still 404', async () => {
    rows()
    expect((await request.get('/v1/repos/nope').set(AUTH)).status).toBe(404)
  })

  it('a row with a password in its URL: hasDocs is there, the password is not', async () => {
    repo('pw', 'https://x-access-token:fake-pw-123@git.corp/t/a.git')
    doc('pw', 'hl_overview', 'P')
    const one = await request.get('/v1/repos/pw').set(AUTH)
    expect(one.body.data).toMatchObject({ hasDocs: true, url: 'https://git.corp/t/a.git' })
    expect(one.text).not.toContain('fake-pw-123')
  })
})

// ─── R8-5: a model the askbox refuses is the caller's mistake ──────────

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
const fail = (status: number, text: string) => ({ ok: false, status, json: async () => ({}), text: async () => text })
const askLines = () => lines.map(l => JSON.parse(l)).filter(l => /Arch ask/.test(l.msg))

describe('R8-5: POST /ask/arch with a model the askbox refuses', () => {
  it('400 to the caller, one warn line with no stack and no level 50', async () => {
    fetchRoutes.push([/:8082\/ask$/, () => fail(400, '{"detail":"model not allowed Bearer fake-secret-tok"}')])
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model: 'claude-nonsense-9' })
    expect(res.status).toBe(400)
    expect(res.body.data).toMatchObject({ success: false, error: expect.stringMatching(/does not run this model/), requestId: expect.any(String) })
    const logged = askLines()
    expect(logged.map(l => l.level)).toEqual([40])
    expect(logged[0].requestId).toBe(res.body.data.requestId)
    expect(JSON.stringify(logged[0])).not.toMatch(/stack|"err"/)
    expect(lines.some(l => JSON.parse(l).level >= 50)).toBe(false)
    expect(lines.join('\n')).not.toContain('fake-secret-tok')
  })

  it('a long askbox text: the warn line keeps its first 300 characters only', async () => {
    fetchRoutes.push([/:8082\/ask$/, () => fail(400, 'A'.repeat(300) + 'TAIL-PAST-300')])
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model: 'claude-nonsense-9' })
    expect(res.status).toBe(400)
    const [line] = askLines()
    expect(line.cause).toBe('A'.repeat(300))
    expect(lines.join('\n')).not.toContain('TAIL-PAST-300')
  })

  it.each([500, 502, 503])('askbox %i: still a server error (level 50)', async (status) => {
    fetchRoutes.push([/:8082\/ask$/, () => fail(status, 'boom')])
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model: 'sonnet' })
    expect(res.body.data).toMatchObject({ success: false, error: `askbox returned ${status}` })
    expect(askLines().map(l => l.level)).toEqual([50])
  })

  it('askbox not reachable: still a server error (level 50)', async () => {
    fetchRoutes.push([/:8082\/ask$/, () => { throw new Error('connect ECONNREFUSED') }])
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model: 'sonnet' })
    expect(res.body.data).toMatchObject({ success: false, error: 'Cannot reach askbox' })
    expect(askLines().map(l => l.level)).toEqual([50])
  })

  it('askbox 400 with no model sent: as before, a server error (the askbox refused something the API sent)', async () => {
    fetchRoutes.push([/:8082\/ask$/, () => fail(400, 'x')])
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q' })
    expect(res.status).toBe(200)
    expect(askLines().map(l => l.level)).toEqual([50])
  })

  it('a model the askbox takes: one info line, as before', async () => {
    fetchRoutes.push([/:8082\/ask$/, () => ok({ id: 'j1', status: 'queued' })])
    const res = await request.post('/v1/ask/arch').set(AUTH).send({ question: 'q', model: 'sonnet' })
    expect(res.body.data).toMatchObject({ success: true, askId: 'j1' })
    expect(askLines().map(l => l.level)).toEqual([30])
  })
})
