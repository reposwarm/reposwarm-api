// AWS e2e run 11 (2026-12-17): an ssh:// URL name opens its repo's docs as
// the https URL and the scp form do; an scp row opens its repo key's docs by
// its own name; a URL with only a user part is stored as given and answered
// without it.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { table, scanCount, AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api16-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'silent'
  return { table: [] as Record<string, any>[], scanCount: { n: 0, onScan: undefined as undefined | ((p: any) => void) }, AUTH_TOKEN: 'api16-test-bearer-0123456789' }
})

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))

// A small table that keeps what Put and Update write.
vi.mock('@aws-sdk/lib-dynamodb', () => {
  const find = (k: any) => table.findIndex(r => r.repository_name === k.repository_name && r.analysis_timestamp === k.analysis_timestamp)
  const scan = (p: any) => {
    const v = p.ExpressionAttributeValues || {}
    const f = String(p.FilterExpression || '')
    let rows = table
    if (f.includes('#sk = :zero')) rows = rows.filter(r => r.analysis_timestamp === 0)
    if (v[':prefix'] !== undefined) rows = rows.filter(r => r.repository_name.startsWith(v[':prefix']))
    const ors = Object.keys(v).filter(k => /^:p\d+$/.test(k)).map(k => v[k])
    if (ors.length) rows = rows.filter(r => ors.some(x => r.repository_name.startsWith(x)))
    if (v[':step'] !== undefined) rows = rows.filter(r => r.step_name === v[':step'])
    return { Items: rows.map(r => ({ ...r })) }
  }
  const send = async (cmd: any) => {
    if (cmd._type === 'Scan') { scanCount.n++; scanCount.onScan?.(cmd); return scan(cmd) }
    if (cmd._type === 'Get') { const i = find(cmd.Key); return { Item: i < 0 ? undefined : { ...table[i] } } }
    if (cmd._type === 'Put') { const i = find(cmd.Item); if (i >= 0) table.splice(i, 1); table.push({ ...cmd.Item }); return {} }
    if (cmd._type === 'Update') {
      const i = find(cmd.Key)
      const row = i < 0 ? { ...cmd.Key } : table[i]
      for (const [attr, key] of Object.entries(cmd.ExpressionAttributeNames)) row[key as string] = cmd.ExpressionAttributeValues[`:${(attr as string).slice(1)}`]
      if (i < 0) table.push(row)
      return {}
    }
    if (cmd._type === 'Delete') { const i = find(cmd.Key); if (i >= 0) table.splice(i, 1); return {} }
    return {}
  }
  const cmd = (t: string) => vi.fn().mockImplementation(function (p: any) { return { _type: t, ...p } })
  return {
    DynamoDBDocumentClient: { from: () => ({ send }) },
    ScanCommand: cmd('Scan'), GetCommand: cmd('Get'), PutCommand: cmd('Put'), DeleteCommand: cmd('Delete'), QueryCommand: cmd('Query'), UpdateCommand: cmd('Update'),
  }
})
vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' })))

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { docKey, nameKey, nameRuleError, uncheckedKeyName } from '../../src/utils/repo-key.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }
beforeEach(() => { table.length = 0 })

const row = (name: string, url: string) => table.push({ repository_name: name, analysis_timestamp: 0, url, enabled: true })
const doc = (name: string, content: string, step = 'hl_overview') =>
  table.push({ repository_name: `_result_${name}_${step}_abc123_v3`, analysis_timestamp: 1797401000 + table.length, step_name: step, result_content: content, created_at: '2026-12-17T06:10:00Z' })
const content = async (name: string) => {
  const r = await request.get(`/v1/wiki/${encodeURIComponent(name)}/hl_overview`).set(AUTH)
  return r.status === 200 ? r.body.data.content : r.status
}
const wikiNames = async () => (await request.get('/v1/wiki').set(AUTH)).body.data.repos.map((r: any) => r.name)

// ssh spellings of github.com/sindresorhus/is-obj.
const SSH_SAME = [
  'ssh://git@github.com/sindresorhus/is-obj',
  'ssh://git@github.com/sindresorhus/is-obj.git',
  'ssh://git@github.com/sindresorhus/is-obj/',
  'ssh://git@github.com:22/sindresorhus/is-obj',
  'ssh://github.com/sindresorhus/is-obj',
  'SSH://git@GitHub.com/Sindresorhus/Is-Obj.git',
  'git+ssh://git@github.com/sindresorhus/is-obj',
  'ssh+git://git@github.com/sindresorhus/is-obj',
  'ssh://git@github.com/sindresorhus/%69s-obj',
  'ssh://git@www.github.com/sindresorhus/is-obj',
]

describe('R11-2: an ssh:// URL name opens the docs of its repository', () => {
  it.each(SSH_SAME)('%s has the https key and opens a https row\'s docs', async (name) => {
    expect(nameKey(name)).toBe(docKey('https://github.com/sindresorhus/is-obj'))
    row('is-obj', 'https://github.com/sindresorhus/is-obj')
    doc('is-obj', 'IS-OBJ DOCS')
    expect(await content(name)).toBe('IS-OBJ DOCS')
    const idx = await request.get(`/v1/wiki/${encodeURIComponent(name)}`).set(AUTH)
    expect(idx.body.data.repo).toBe('is-obj')
  })

  it.each(SSH_SAME)('%s opens docs of a start by URL (saved under the "~" key name), no row', async (name) => {
    doc('github.com~sindresorhus~is-obj', 'URL START')
    expect(await content(name)).toBe('URL START')
  })

  it('ssh with a port, ~user and nested groups: only the same host, port and path', async () => {
    doc('git.corp:2222~team~app', 'PORT 2222')
    doc('git.corp~team~app', 'NO PORT')
    doc('gitlab.com~a~b~c', 'NESTED')
    doc('git.corp~%7eana~app', 'TILDE USER')
    doc('[::1]~o~r', 'IPV6')
    expect(await content('ssh://git@git.corp:2222/team/app.git')).toBe('PORT 2222')
    expect(await content('ssh://git@git.corp/team/app')).toBe('NO PORT')
    expect(await content('ssh://git@git.corp:2223/team/app')).toBe(404)
    expect(await content('ssh://git@gitlab.com/a/b/c.git')).toBe('NESTED')
    expect(await content('ssh://git@gitlab.com/a/b')).toBe(404)
    expect(await content('ssh://git@git.corp/~ana/app')).toBe('TILDE USER')
    expect(await content('ssh://git@[::1]/o/r')).toBe('IPV6')
    expect(await content('ssh://git@git.corp/Team/App')).toBe(404) // path case is kept off the known hosts
  })

  it('an ssh name of another repository never opens this one\'s docs', async () => {
    row('is-obj', 'https://github.com/sindresorhus/is-obj')
    doc('is-obj', 'IS-OBJ DOCS')
    for (const name of ['ssh://git@github.com/sindresorhus/is-ob', 'ssh://git@github.com/sindresorhus/is-obj-x', 'ssh://git@github.com:2222/sindresorhus/is-obj', 'ssh://git@gitlab.com/sindresorhus/is-obj', 'ssh://git@github.com/sindresorhus'])
      expect(await content(name)).toBe(404)
  })

  it('a "~" row registered under the key name with another URL: the ssh name is hidden, as the https URL is', async () => {
    row('github.com~victim~x', 'https://github.com/evil/y')
    doc('github.com~victim~x', 'EVIL')
    expect(await content('https://github.com/victim/x')).toBe(404)
    expect(await content('ssh://git@github.com/victim/x')).toBe(404)
    expect(await content('github.com~victim~x')).toBe('EVIL') // the row's own name, as before
  })

  it('a hostless ssh name (port out of range) opens nothing', async () => {
    doc('ssh://h.example:99999/r', 'OLD')
    row('r', 'https://h.example/r')
    doc('r', 'R DOCS')
    expect(await content('ssh://h.example:99999/r')).toBe('OLD') // its own old docs, by its name
    expect(await content('ssh://h.example:99998/r')).toBe(404)
  })
})

describe('R11-2: docs and rows saved under an ssh name before this change keep to that name', () => {
  it('unregistered docs under an ssh name (never checked against a URL) open by that name only; not folded into the key\'s repo', async () => {
    row('victim', 'https://github.com/victim/x')
    doc('victim', 'VICTIM DOCS')
    doc('ssh://git@github.com/victim/x', 'MADE FROM ANY URL')
    expect(await content('victim')).toBe('VICTIM DOCS')
    expect((await request.get('/v1/wiki/victim/raw').set(AUTH)).text).not.toContain('MADE FROM ANY URL')
    expect(await content('https://github.com/victim/x')).toBe('VICTIM DOCS')
    expect(await content('ssh://git@github.com/victim/x')).toBe('MADE FROM ANY URL')
    expect(await content('ssh://git@github.com/victim/x.git')).toBe('VICTIM DOCS') // another spelling: the key
    expect(await wikiNames()).toEqual(expect.arrayContaining(['victim', 'ssh://github.com/victim/x']))
  })

  it('a row named by an ssh URL of another repository keeps its own docs; they never show in that repository', async () => {
    row('victim', 'https://github.com/victim/x')
    row('ssh://github.com/victim/x', 'https://github.com/evil/y')
    doc('ssh://github.com/victim/x', 'EVIL DAILY')
    expect(await content('ssh://github.com/victim/x')).toBe('EVIL DAILY')
    expect(await content('victim')).toBe(404)
    expect(await content('https://github.com/victim/x')).toBe(404)
    expect(await content('ssh://git@github.com/victim/x.git')).toBe(404)
    expect((await request.get('/v1/repos/victim').set(AUTH)).body.data.hasDocs).toBe(false)
  })

  it('a row named by an ssh URL of its own repository: its docs stay its own, and it opens the key\'s docs', async () => {
    row('ssh://github.com/o/r', 'https://github.com/o/r')
    row('r', 'https://github.com/o/r')
    doc('ssh://github.com/o/r', 'SSH ROW DAILY')
    doc('github.com~o~r', 'URL START', 'APIs')
    expect((await request.get('/v1/wiki/ssh%3A%2F%2Fgithub.com%2Fo%2Fr/raw').set(AUTH)).text).toContain('SSH ROW DAILY')
    expect((await request.get('/v1/wiki/ssh%3A%2F%2Fgithub.com%2Fo%2Fr/raw').set(AUTH)).text).toContain('URL START')
    expect((await request.get('/v1/wiki/r/raw').set(AUTH)).text).not.toContain('SSH ROW DAILY')
  })

  it('uncheckedKeyName: the ssh family only', () => {
    expect(['ssh://h/o/r', 'SSH://h/o/r', 'git+ssh://h/o/r', 'ssh+git://h/o/r'].map(uncheckedKeyName)).toEqual([true, true, true, true])
    expect(['https://h/o/r', 'git@h:o/r', 'h.x~o~r', 'ssh', 'my-ssh://x', 'git://h/o/r'].map(uncheckedKeyName)).toEqual([false, false, false, false, false, false])
  })
})

describe('R11-2: the name rule now covers ssh names (POST/PUT/PATCH /repos)', () => {
  it('POST an ssh-named row of another URL: 400; of its own URL: 201', async () => {
    expect(nameRuleError('ssh://github.com/victim/x', 'https://github.com/evil/y')).toMatch(/must name the same repository/)
    expect((await request.post('/v1/repos').set(AUTH).send({ name: 'ssh://github.com/victim/x', url: 'https://github.com/evil/y' })).status).toBe(400)
    expect((await request.post('/v1/repos').set(AUTH).send({ name: 'ssh://github.com/o/r', url: 'git@github.com:o/r.git' })).status).toBe(201)
  })

  it('an existing ssh-named row of another URL keeps working for updates that keep its URL', async () => {
    row('ssh://github.com/victim/x', 'https://github.com/evil/y')
    expect((await request.put('/v1/repos/ssh%3A%2F%2Fgithub.com%2Fvictim%2Fx').set(AUTH).send({ enabled: false })).status).toBe(200)
    expect((await request.put('/v1/repos/ssh%3A%2F%2Fgithub.com%2Fvictim%2Fx').set(AUTH).send({ url: 'https://github.com/evil/z' })).status).toBe(400)
  })
})

describe('R11-3: an scp row opens its repository key\'s docs by its own row name', () => {
  it('docs of a start by any URL spelling show under the scp row; hasDocs true', async () => {
    row('is-obj-scp', 'git@github.com:sindresorhus/is-obj.git')
    doc('github.com~sindresorhus~is-obj', 'URL START')
    doc('https://github.com/sindresorhus/is-obj', 'LEGACY URL', 'APIs')
    expect(await content('is-obj-scp')).toBe('URL START')
    expect((await request.get('/v1/wiki/is-obj-scp/APIs').set(AUTH)).body.data.content).toBe('LEGACY URL')
    expect((await request.get('/v1/repos/is-obj-scp').set(AUTH)).body.data.hasDocs).toBe(true)
  })

  it('a plain row of the same URL keeps its own daily docs (unchanged rule)', async () => {
    row('is-obj', 'https://github.com/sindresorhus/is-obj')
    row('is-obj-scp', 'git@github.com:sindresorhus/is-obj.git')
    doc('is-obj', 'IS-OBJ DAILY')
    expect(await content('is-obj-scp')).toBe(404)
    expect(await content('is-obj')).toBe('IS-OBJ DAILY')
  })
})

describe('R11-5: a URL with only a user part', () => {
  it('is stored as given (the worker clones with it) and answered without the user part', async () => {
    const url = 'https://deploy-user@10.0.1.66:8443/p-priv.git'
    const res = await request.post('/v1/repos').set(AUTH).send({ name: 'b-user', url })
    expect(res.status).toBe(201)
    expect(res.body.data.url).toBe('https://10.0.1.66:8443/p-priv.git')
    expect(table.find(r => r.repository_name === 'b-user')?.url).toBe(url)
    expect((await request.get('/v1/repos/b-user').set(AUTH)).body.data.url).toBe('https://10.0.1.66:8443/p-priv.git')
    expect(JSON.stringify((await request.get('/v1/repos').set(AUTH)).body)).not.toContain('deploy-user')
  })

  it('a token in the user position is never answered', async () => {
    const url = 'https://ghp_FAKEFAKEFAKEFAKE0123456789@github.com/o/tok.git'
    const res = await request.post('/v1/repos').set(AUTH).send({ name: 'tok', url })
    expect(JSON.stringify(res.body)).not.toContain('ghp_FAKE')
    expect(JSON.stringify((await request.get('/v1/repos/tok').set(AUTH)).body)).not.toContain('ghp_FAKE')
  })
})

describe('ssh URL names git reads as typed keep their own key', () => {
  // git (2.50) sends an ssh:// path %-decoded, but '?', '#', '.' and '..' parts as typed.
  it.each([
    ['ssh://git@h.example/o/r?x=1', 'ssh://git@h.example/o/r'],
    ['ssh://git@h.example/o/r#f', 'ssh://git@h.example/o/r'],
    ['SSH://git@h.example/o/./r', 'ssh://git@h.example/o/r'],
    ['git+ssh://git@h.example/o/../p', 'ssh://git@h.example/p'],
    ['ssh://git@h.example/o/%2e%2e/p', 'ssh://git@h.example/p'],
    ['ssh://git@h.example/o/r%2F..%2Fp', 'ssh://git@h.example/p'],
    ['ssh://h.example/o/..\t/r', 'ssh://h.example/r'],
    ['ssh://h.example/o/.\t./r', 'ssh://h.example/r'],
    ['ssh://h.example/o/r\tx', 'ssh://h.example/o/rx'],
    ['ssh://h.example/o/r ', 'ssh://h.example/o/r'],
    ['ssh://h.example/o/r\n', 'ssh://h.example/o/r'],
    ['ssh:///o/r', 'file:///o/r'],
    ['ssh://git@/o/r', 'ssh://h.example/o/r'],
  ])('the name %s is not %s (raw-text key, as the scp form)', (odd, plain) => {
    expect(nameKey(odd)).toBe(`raw ${odd}`)
    expect(nameKey(odd)).not.toBe(docKey(plain))
    expect(nameRuleError(odd, plain.replace(/^ssh:\/\/(git@)?/, 'https://'))).toMatch(/must name the same repository/)
  })

  it.each(['ssh://h.example/o/..\t/r', 'ssh://h.example/o/./r', 'ssh://h.example/r?x', 'ssh:///r'])('a key-shaped name never goes with the ssh URL %s', async (url) => {
    expect(nameRuleError('ssh://h.example/r', url)).toMatch(/must name the same repository/)
    expect(nameRuleError('https://h.example/r', url)).toMatch(/must name the same repository/)
    expect((await request.post('/v1/repos').set(AUTH).send({ name: 'ssh://h.example/r', url })).status).toBe(400)
  })

  it('https names keep reading them as before (curl sends the resolved path; the query is not the path)', () => {
    expect(nameKey('https://h.example/o/./r?x=1#f')).toBe('h.example/o/r')
    expect(nameKey('https://h.example/o/../p')).toBe('h.example/p')
  })

  it('%-escapes in an ssh path are read as git reads them (decoded): same key as the plain text and the https URL', () => {
    expect(nameKey('ssh://git@h.example/o/%72')).toBe('h.example/o/r')
    expect(nameKey('ssh://git@h.example/o/%3Fx')).toBe(docKey('https://h.example/o/%3Fx'))
    expect(nameKey('ssh://git@[::1]:22/o/r')).toBe('[::1]/o/r')
  })

  it('an unregistered ssh name with such a path opens only docs saved under that very name', async () => {
    row('p', 'https://h.example/p')
    doc('p', 'P DOCS')
    expect(await content('ssh://git@h.example/o/../p')).toBe(404)
    expect(await content('ssh://git@h.example/p')).toBe('P DOCS')
  })

  it('...and never the docs of the plain name its raw key would be written as', async () => {
    doc('raw ssh:.~~h.x~o~.~r', 'PLAIN NAME DOCS')
    doc('local', 'LOCAL DOCS')
    table.push({ repository_name: 'local', analysis_timestamp: 0, url: 'file:///o/r', enabled: true })
    expect(await content('ssh://h.x/o/./r')).toBe(404)
    expect(await content('ssh:///o/r')).toBe(404)
  })
})

describe('rows stored with such an ssh URL open the docs they opened before', () => {
  it.each(['ssh://git@github.com/o/./r', 'ssh://git@github.com/o/r?x'])('row url %s', async (url) => {
    row('keeper', url)
    doc('https://github.com/o/r', 'LEGACY URL')
    doc('github.com~o~r', 'TILDE', 'APIs')
    expect(await content('keeper')).toBe('LEGACY URL')
    expect((await request.get('/v1/wiki/keeper/APIs').set(AUTH)).body.data.content).toBe('TILDE')
    expect(await wikiNames()).toEqual(['keeper'])
  })
})

describe('ssh names whose user, host or port part git reads otherwise (round 2)', () => {
  // git (2.50) %-decodes the whole ssh URL before it splits it: a '%2F' in the
  // user or host part moves the path, '%3A' sets the port.
  it.each([
    ['ssh://github.com%2F@evil.com/o/r', 'https://evil.com/o/r'],
    ['ssh://u:p%2Fss@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://github.com%2F@github.com/org/repo-b', 'https://github.com/org/repo-b'],
    ['ssh://u:pw%2Forg%2Frepo-b@github.com/org/repo-a', 'https://github.com/org/repo-a'],
    ['ssh://git@github.com%2Fx/o/r', 'https://github.com/x/o/r'],
    ['ssh://git@h.example%3A2222/o/r', 'https://h.example:2222/o/r'],
    ['ssh://a%5Cb@h.example/o/r', 'https://h.example/o/r'],
    ['ssh://a%3Fb@h.example/o/r', 'https://h.example/o/r'],
    ['ssh://github.com%252F@evil.com/o/r', 'https://evil.com/o/r'],
    ['ssh://git@git\thub.com/o/r', 'https://github.com/o/r'],
    ['ssh://git@github.com\n/o/r', 'https://github.com/o/r'],
    ['ssh://u p@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://g\tit@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://a\\b@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://git@h.example%2Eexample/o/r', 'https://h.example.example/o/r'],
  ])('the name %s gets the raw-text key, never the key of %s', (name, url) => {
    expect(nameKey(name)).toBe(`raw ${name}`)
    expect(nameRuleError(name, url)).toMatch(/must name the same repository/)
  })

  it('the scp form is not %-decoded by git, and keeps the raw-text key for a "%" as before', () => {
    expect(nameKey('git@github.com%2F:o/r')).toBe('raw git@github.com%2F:o/r')
  })

  it('GET /wiki by such a name opens no other repo\'s docs', async () => {
    row('repo-b', 'https://github.com/org/repo-b')
    doc('repo-b', 'REPO-B')
    doc('evil.com~o~r', 'EVIL')
    for (const name of ['ssh://github.com%2F@github.com/org/repo-b', 'ssh://github.com%2F@evil.com/o/r', 'ssh://u:pw%2Forg%2Frepo-b@github.com/org/repo-a'])
      expect(await content(name)).toBe(404)
    expect(await content('ssh://git@github.com/org/repo-b')).toBe('REPO-B')
  })
})

describe('a listed legacy ssh row name (userinfo left out by GET /wiki) opens that row', () => {
  it('row ssh://git@github.com/org/repo-a with URL repo-b: its listed name opens its own docs, never repo-a\'s', async () => {
    row('ssh://git@github.com/org/repo-a', 'https://github.com/org/repo-b')
    doc('ssh://git@github.com/org/repo-a', 'ROW-NAMED-A-URL-B')
    doc('github.com~org~repo-a', 'A-TILDE')
    const listed = await wikiNames()
    expect(listed).toContain('ssh://github.com/org/repo-a')
    expect(await content('ssh://github.com/org/repo-a')).toBe('ROW-NAMED-A-URL-B')
    expect((await request.get('/v1/wiki/ssh%3A%2F%2Fgithub.com%2Forg%2Frepo-a/raw').set(AUTH)).text).not.toContain('A-TILDE')
  })

  it('the same row with no docs: the listed name is 404, not repo-a\'s docs', async () => {
    row('ssh://git@github.com/org/repo-a', 'https://github.com/org/repo-b')
    doc('github.com~org~repo-a', 'A-TILDE')
    expect(await content('ssh://github.com/org/repo-a')).toBe(404)
  })

  it('a row name with a password: the answer never carries it', async () => {
    row('ssh://u:FAKEPW-zz9@github.com/org/repo-a', 'https://github.com/org/repo-b')
    doc('ssh://u:FAKEPW-zz9@github.com/org/repo-a', 'ROW DOCS')
    const res = await request.get('/v1/wiki/ssh%3A%2F%2Fgithub.com%2Forg%2Frepo-a').set(AUTH)
    expect(res.status).toBe(200)
    expect(JSON.stringify(res.body)).not.toContain('FAKEPW')
    expect((await request.get('/v1/wiki/ssh%3A%2F%2Fgithub.com%2Forg%2Frepo-a/raw').set(AUTH)).text).not.toContain('FAKEPW')
    expect(JSON.stringify((await request.get('/v1/wiki/ssh%3A%2F%2Fgithub.com%2Forg%2Frepo-a/hl_overview').set(AUTH)).body)).not.toContain('FAKEPW')
  })
})

// AUD-API-10: docs saved under an ssh name with a user part and no row. GET /wiki
// lists them without the user part; that listed name must open those docs.
describe('a listed legacy ssh doc name (no row, userinfo left out by GET /wiki) opens its own docs', () => {
  const LISTED = 'ssh://github.com/org/legacy'
  const index = () => request.get(`/v1/wiki/${encodeURIComponent(LISTED)}`).set(AUTH)
  const raw = () => request.get(`/v1/wiki/${encodeURIComponent(LISTED)}/raw`).set(AUTH)

  it('the listed name opens its own docs, not the docs of the repo key', async () => {
    doc('ssh://git@github.com/org/legacy', 'LEGACY')
    doc('github.com~org~legacy', 'OTHER-KEY-DOCS')
    expect(await wikiNames()).toEqual(expect.arrayContaining([LISTED, 'github.com~org~legacy']))
    expect(await content(LISTED)).toBe('LEGACY')
    expect((await raw()).text).not.toContain('OTHER-KEY-DOCS')
    expect(await content('github.com~org~legacy')).toBe('OTHER-KEY-DOCS')
    expect(await content('ssh://git@github.com/org/legacy')).toBe('LEGACY') // the stored name, as before
  })

  it('with only that doc in the table the listed name is not 404', async () => {
    doc('ssh://git@github.com/org/legacy', 'LEGACY')
    expect(await wikiNames()).toEqual([LISTED])
    expect(await content(LISTED)).toBe('LEGACY')
    expect((await index()).body.data.sections.map((s: any) => s.id)).toEqual(['hl_overview'])
  })

  it('a row of the same repository does not take the listed name', async () => {
    row('legacy', 'https://github.com/org/legacy')
    doc('legacy', 'ROW-DOCS')
    doc('ssh://git@github.com/org/legacy', 'LEGACY')
    expect(await content(LISTED)).toBe('LEGACY')
    expect(await content('legacy')).toBe('ROW-DOCS')
  })

  it('two stored names listed under one name: the first by name order opens; each still opens by its stored name', async () => {
    doc('ssh://git@github.com/org/legacy', 'GIT-USER')
    doc('ssh://bob@github.com/org/legacy', 'BOB-USER')
    expect(await content(LISTED)).toBe('BOB-USER')
    expect((await raw()).text).not.toContain('GIT-USER')
    expect(await content('ssh://git@github.com/org/legacy')).toBe('GIT-USER')
    expect(await content('ssh://bob@github.com/org/legacy')).toBe('BOB-USER')
  })

  it('docs saved under the listed name itself come first', async () => {
    doc(LISTED, 'LITERAL')
    doc('ssh://git@github.com/org/legacy', 'WITH-USER')
    expect(await content(LISTED)).toBe('LITERAL')
  })

  it('a stored name with a password: no answer carries it', async () => {
    doc('ssh://u:FAKEPW-zz9@github.com/org/legacy', 'LEGACY')
    const idx = await index()
    expect(idx.status).toBe(200)
    const section = await request.get(`/v1/wiki/${encodeURIComponent(LISTED)}/hl_overview`).set(AUTH)
    expect(section.body.data.content).toBe('LEGACY')
    for (const text of [JSON.stringify(idx.body), (await raw()).text, JSON.stringify(section.body), JSON.stringify((await request.get('/v1/wiki').set(AUTH)).body)])
      expect(text).not.toContain('FAKEPW')
    const missing = await request.get(`/v1/wiki/${encodeURIComponent(LISTED)}/no_such_step`).set(AUTH)
    expect(missing.status).toBe(404)
    expect(JSON.stringify(missing.body)).not.toContain('FAKEPW')
  })

  it.each(['u:FAKEPW/zz9', 'u:FAKEPW zz9', 'u:FAKEPW\tzz9', 'FAKEPW', 'u:FAKEPW@zz9', 'u:FAKEPW%2Fzz9'])('a stored name with the user part "%s": no answer carries it, and `repo` is the listed name', async (userinfo) => {
    doc(`ssh://${userinfo}@github.com/org/legacy`, 'LEGACY')
    expect(await wikiNames()).toEqual([LISTED])
    const idx = await index()
    expect(idx.body.data.repo).toBe(LISTED)
    const section = await request.get(`/v1/wiki/${encodeURIComponent(LISTED)}/hl_overview`).set(AUTH)
    expect(section.body.data).toEqual({ repo: LISTED, section: 'hl_overview', content: 'LEGACY' })
    const rawText = (await raw()).text
    expect(rawText).toContain(`# ${LISTED} `)
    for (const text of [JSON.stringify(idx.body), JSON.stringify(section.body), rawText]) {
      expect(text).not.toContain('FAKEPW')
      expect(text).not.toContain('zz9')
    }
  })

  it('a row listed under the name keeps it, as before: stored doc names come after rows', async () => {
    row('ssh://git@github.com/org/legacy', 'https://github.com/org/legacy')
    doc('ssh://git@github.com/org/legacy', 'GIT-ROW')
    doc('ssh://bob@github.com/org/legacy', 'BOB-NO-ROW')
    expect(await content(LISTED)).toBe('GIT-ROW')
    expect(await content('ssh://bob@github.com/org/legacy')).toBe('BOB-NO-ROW')
  })

  it('a name that has a user part itself is never a listed name: no extra table scan', async () => {
    doc('github.com~org~legacy', 'KEY-DOCS')
    const scans = async (name: string) => { scanCount.n = 0; await content(name); return scanCount.n }
    expect(await scans('ssh://git@github.com/org/legacy')).toBe(await scans('https://github.com/org/legacy') + 1)
  })

  it('a listed name with no host (port out of range) opens its own docs too', async () => {
    doc('ssh://git@h.example:99999/r', 'NO-HOST')
    expect(await wikiNames()).toEqual(['ssh://h.example:99999/r'])
    expect(await content('ssh://h.example:99999/r')).toBe('NO-HOST')
  })

  it('a name that only looks alike opens nothing of it', async () => {
    doc('ssh://git@github.com/org/legacy', 'LEGACY')
    for (const name of ['ssh://github.com/org/legac', 'ssh://github.com/org/legacy-x', 'SSH://github.com/org/legacy', 'ssh://github.com/org/legacy.git', 'git+ssh://github.com/org/legacy'])
      expect(await content(name)).toBe(404)
  })
})

// AUD-API-15: the same for every other name GET /wiki lists without its user
// part: a URL name of a scheme that is not ssh or http(s), the scp form with
// a password, and a plain name holding '//...@'.
describe('a listed legacy doc name that is no ssh URL (userinfo left out by GET /wiki) opens its own docs', () => {
  const NAMES = [
    ['git://u:FAKEPW-zz9@host/o/r', 'git://host/o/r'],
    ['sftp://git@host/o/r', 'sftp://host/o/r'],
    ['u:FAKEPW-zz9@host:o/r', 'u@host:o/r'],
    ['plain//x@y', 'plain//y'],
  ]
  const routes = (name: string) => ['', '/raw', '/hl_overview'].map(tail => request.get(`/v1/wiki/${encodeURIComponent(name)}${tail}`).set(AUTH))
  const scans = async (name: string) => { scanCount.n = 0; await content(name); return scanCount.n }

  it.each(NAMES)('docs under %s and no row: listed as %s, and that name opens them on all three routes', async (stored, listed) => {
    doc(stored, 'LEGACY')
    expect(await wikiNames()).toEqual([listed])
    const [index, raw, section] = await Promise.all(routes(listed))
    expect([index.status, raw.status, section.status]).toEqual([200, 200, 200])
    expect(index.body.data.repo).toBe(listed)
    expect(section.body.data).toEqual({ repo: listed, section: 'hl_overview', content: 'LEGACY' })
    expect(raw.text).toContain(`# ${listed} `)
    for (const text of [JSON.stringify(index.body), raw.text, JSON.stringify(section.body)]) expect(text).not.toContain('FAKEPW')
    expect(await content(stored)).toBe('LEGACY') // the stored name, as before
  })

  it.each(NAMES)('docs under %s with a row of that name: the listed name %s opens them on all three routes', async (stored, listed) => {
    row(stored, 'https://host/o/r')
    doc(stored, 'LEGACY')
    expect(await wikiNames()).toEqual([listed])
    expect((await Promise.all(routes(listed))).map(r => r.status)).toEqual([200, 200, 200])
    expect(await content(listed)).toBe('LEGACY')
  })

  it.each(NAMES)('docs saved under the listed name itself (%s -> %s) come first', async (stored, listed) => {
    doc(listed, 'LITERAL')
    doc(stored, 'WITH-USER')
    expect(await content(listed)).toBe('LITERAL')
    expect(await content(stored)).toBe('WITH-USER')
  })

  it('a row listed under the name comes before stored doc names with no row', async () => {
    row('git://zed@host/o/r', 'https://host/o/r')
    doc('git://zed@host/o/r', 'ZED-ROW')
    doc('git://amy@host/o/r', 'AMY-NO-ROW')
    expect(await content('git://host/o/r')).toBe('ZED-ROW')
    expect(await content('git://amy@host/o/r')).toBe('AMY-NO-ROW')
  })

  it('two stored names listed under one name: the first by name order opens', async () => {
    doc('u:pw2@host:o/r', 'SECOND')
    doc('u:pw1@host:o/r', 'FIRST')
    expect(await content('u@host:o/r')).toBe('FIRST')
  })

  it('a name that only looks alike opens nothing of it', async () => {
    for (const [stored] of NAMES) doc(stored, 'LEGACY')
    for (const name of ['git://host/o', 'git://host/o/r2', 'GIT://host/o/r', 'sftp://host/o/r.git', 'u@host:o', 'v@host:o/r', 'u@host2:o/r', 'plain//yy', 'plain/y', 'git://other/o/r'])
      expect(await content(name)).toBe(404)
  })

  it('a registered name is never looked up this way: its row decides', async () => {
    row('git://host/o/r', 'https://elsewhere.example/a/b')
    doc('git://u:FAKEPW-zz9@host/o/r', 'LEGACY')
    expect(await content('git://host/o/r')).toBe(404)
  })

  it('the extra look costs a table scan only for a name that can be a listed one', async () => {
    doc('known', 'DOCS')
    const plain = await scans('no-such-repo')
    expect(await scans('no/such/repo')).toBe(plain)
    expect(await scans('no:such@repo')).toBe(plain)
    // A name with a user part is never a listed name.
    expect(await scans('git://u@host/o/r')).toBe(plain)
    expect(await scans('u:pw@host:o/r')).toBe(plain)
    // Holds '//' or is scp-shaped: one look at its own docs, one for the stored names.
    expect(await scans('git://host/o/r')).toBe(plain + 2)
    expect(await scans('u@host:o/r')).toBe(plain + 2)
  })

  it('the scan for an scp name reads only names that start with its user and a ":"', async () => {
    doc('u:FAKEPW-zz9@host:o/r', 'LEGACY')
    doc('unrelated', 'OTHER')
    const prefixes: string[] = []
    scanCount.onScan = (p: any) => { if (p.ExpressionAttributeValues?.[':prefix']) prefixes.push(p.ExpressionAttributeValues[':prefix']) }
    expect(await content('u@host:o/r')).toBe('LEGACY')
    scanCount.onScan = undefined
    expect(prefixes).toEqual(['_result_u:'])
  })
})

describe('round 2, blind helper finds', () => {
  it('docs saved under an ssh name stay its own even when a row with that name plus a user part is listed under it', async () => {
    row('ssh://git@h.example/o/r', 'https://other.example/x/y')
    doc('ssh://h.example/o/r', 'LEGACY-LITERAL')
    doc('ssh://git@h.example/o/r', 'ROW-DOCS')
    expect(await content('ssh://h.example/o/r')).toBe('LEGACY-LITERAL')
    expect(await content('ssh://git@h.example/o/r')).toBe('ROW-DOCS')
  })

  it.each(['ssh://ｇｉｔｈｕｂ.com/o/r', 'ssh://git­hub.com/o/r', 'ssh://git@bücher.example/o/r', 'ssh://gït@github.com/o/r'])('a non-ASCII user or host part (git sends it as typed): %s gets the raw-text key', async (name) => {
    expect(nameKey(name)).toBe(`raw ${name}`)
    expect(nameRuleError(name, 'https://github.com/o/r')).toMatch(/must name the same repository/)
    row('gh', 'https://github.com/o/r')
    doc('gh', 'GH DOCS')
    expect(await content(name)).toBe(404)
  })

  it('a non-ASCII path keeps its key (only the user and host part are checked)', () => {
    expect(nameKey('ssh://git@h.example/o/é')).toBe(docKey('https://h.example/o/é'))
  })
})

describe('round 2, third blind pass: brackets in the user part, a NUL in the path', () => {
  // git (2.50) reads '[' after the scheme or an '@' as a bracketed host and cuts the rest of the authority.
  it.each([
    ['ssh://[evil.com]@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://u@[evil.com]@github.com/o/r', 'https://github.com/o/r'],
    ['git+ssh://git@[evil.com]@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://[git@evil.com]@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://u@[evil.com:2222]@github.com/o/r', 'https://github.com/o/r'],
    ['ssh://h.example/o/r%00x', 'https://h.example/o/r%00x'],
    ['ssh://github.com/x@[evil.com]/o/r', 'https://github.com/x@[evil.com]/o/r'],
    ['git+ssh://github.com/x@[evil.com]/o/r', 'https://github.com/x@[evil.com]/o/r'],
    ['ssh://github.com/x%40%5Bevil.com%5D/o/r', 'https://github.com/x%40%5Bevil.com%5D/o/r'],
    ['ssh://h.example/o@[x/y]/r', 'https://h.example/o@[x/y]/r'],
    ['ssh://h.example/o/r%0ax', 'https://h.example/o/r%0ax'],
  ])('the name %s gets the raw-text key and is refused with %s', async (name, url) => {
    expect(nameKey(name)).toBe(`raw ${name}`)
    expect(nameRuleError(name, url)).toMatch(/must name the same repository/)
    row('gh', 'https://github.com/o/r')
    doc('gh', 'GH DOCS')
    expect(await content(name)).toBe(404)
  })

  it('an IPv6 host in brackets still reads as that host', () => {
    expect(nameKey('ssh://git@[::1]:2222/o/r')).toBe(docKey('https://[::1]:2222/o/r'))
  })
})
