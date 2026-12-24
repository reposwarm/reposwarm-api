// AWS e2e runs 8 and 9 (2026-12-16) and the api-14 re-test: GET /config shows
// only the settings (R9-2), a row's source label says what its host is
// (R8-4), and scp-looking text git does not read as user@host:path keeps its
// own doc key.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { table, AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api15-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'silent'
  return { table: [] as Record<string, any>[], AUTH_TOKEN: 'api15-test-bearer-0123456789' }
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
    if (cmd._type === 'Scan') return scan(cmd)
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
import { docRepoName, docKey, nameKey, nameRuleError, sourceLabel } from '../../src/utils/repo-key.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }
beforeEach(() => { table.length = 0 })

const row = (name: string, url: string, extra: Record<string, any> = {}) =>
  table.push({ repository_name: name, analysis_timestamp: 0, url, enabled: true, ...extra })
const doc = (name: string, content: string) =>
  table.push({ repository_name: `_result_${name}_hl_overview_abc123_v3`, analysis_timestamp: 1797401000 + table.length, step_name: 'hl_overview', result_content: content, created_at: '2026-12-16T06:10:00Z' })
const content = async (name: string) => {
  const r = await request.get(`/v1/wiki/${encodeURIComponent(name)}/hl_overview`).set(AUTH)
  return r.status === 200 ? r.body.data.content : r.status
}

// ─── R9-2: GET /config ─────────────────────────────────────────────────

const SETTINGS = ['chunkSize', 'defaultModel', 'parallelLimit', 'scheduleExpression', 'sleepDuration', 'tokenLimit']

describe('R9-2: GET /config shows the settings only, in one shape', () => {
  it.each(['/config', '/v1/config'])('%s: same keys before and after a PUT, never the key fields', async (path) => {
    const before = (await request.get(path).set(AUTH)).body.data
    expect(Object.keys(before).sort()).toEqual(SETTINGS)
    const put = await request.put(path).set(AUTH).send({ chunkSize: 12 })
    expect(put.status).toBe(200)
    expect(Object.keys(put.body.data).sort()).toEqual(SETTINGS)
    const after = (await request.get(path).set(AUTH)).body.data
    expect(Object.keys(after).sort()).toEqual(SETTINGS)
    expect(after).toEqual({ ...before, chunkSize: 12 })
    expect(JSON.stringify([put.body, after])).not.toMatch(/repository_name|analysis_timestamp|_config/)
    // The record itself still sits under its key.
    expect(table.filter(r => r.repository_name === '_config' && r.analysis_timestamp === 0)).toHaveLength(1)
  })

  it('an old partial record: missing settings come from the defaults; other stored fields are kept but not shown', async () => {
    table.push({ repository_name: '_config', analysis_timestamp: 0, chunkSize: 7, legacyField: 'x' })
    const got = (await request.get('/v1/config').set(AUTH)).body.data
    expect(Object.keys(got).sort()).toEqual(SETTINGS)
    expect(got.chunkSize).toBe(7)
    expect(got.parallelLimit).toBe(3)
    await request.put('/v1/config').set(AUTH).send({ parallelLimit: 4 })
    expect(table.find(r => r.repository_name === '_config')).toMatchObject({ analysis_timestamp: 0, chunkSize: 7, parallelLimit: 4, legacyField: 'x' })
    expect((await request.get('/v1/config').set(AUTH)).body.data).not.toHaveProperty('legacyField')
  })

  it.each([
    [{ defaultModel: { repository_name: 'x', analysis_timestamp: 1 } }, 'defaultModel', 'string'],
    [{ chunkSize: 'big' }, 'chunkSize', 'number'], [{ chunkSize: '12' }, 'chunkSize', 'number'], [{ tokenLimit: null }, 'tokenLimit', 'number'],
    [{ parallelLimit: [3] }, 'parallelLimit', 'number'], [{ scheduleExpression: 6 }, 'scheduleExpression', 'string'],
    [{ defaultModel: 'm', sleepDuration: true }, 'sleepDuration', 'number'],
  ])('PUT %j: 400 (%s must be a %s), nothing written', async (body, key, type) => {
    const res = await request.put('/v1/config').set(AUTH).send(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe(`config key "${key}" must be a ${type}`)
    expect(table).toHaveLength(0)
  })

  it('a stored value of the wrong type (an old write) reads as the default; the shape holds', async () => {
    table.push({ repository_name: '_config', analysis_timestamp: 0, defaultModel: { repository_name: 'x' }, chunkSize: 'big', parallelLimit: 5 })
    const got = (await request.get('/v1/config').set(AUTH)).body.data
    expect(Object.keys(got).sort()).toEqual(SETTINGS)
    expect(got).toMatchObject({ defaultModel: 'claude-sonnet-5-5', chunkSize: 10, parallelLimit: 5 })
    expect(JSON.stringify(got)).not.toMatch(/repository_name/)
  })

  it('a key field sent in the PUT body is still refused (400), and nothing is written', async () => {
    for (const body of [{ repository_name: 'x' }, { analysis_timestamp: 5 }]) {
      expect((await request.put('/v1/config').set(AUTH).send(body)).status).toBe(400)
    }
    expect(table).toHaveLength(0)
  })
})

// ─── R8-4: source label ────────────────────────────────────────────────

const LABELS: [string, string][] = [
  ['https://github.com/o/r', 'GitHub'], ['https://www.github.com/o/r.git', 'GitHub'], ['git@github.com:o/r.git', 'GitHub'],
  ['ssh://git@ssh.github.com:443/o/r', 'GitHub'], ['https://GITHUB.com./o/r', 'GitHub'], ['https://tok:pw@github.com/o/r', 'GitHub'],
  ['https://gitlab.com/g/r', 'GitLab'], ['git@gitlab.com:g/r.git', 'GitLab'],
  ['https://bitbucket.org/w/r', 'Bitbucket'], ['git@bitbucket.org:w/r.git', 'Bitbucket'],
  ['https://dev.azure.com/o/p/_git/r', 'AzureDevOps'], ['https://o.visualstudio.com/p/_git/r', 'AzureDevOps'], ['git@ssh.dev.azure.com:v3/o/p/r', 'AzureDevOps'],
  ['https://git-codecommit.us-east-1.amazonaws.com/v1/repos/r', 'CodeCommit'], ['codecommit::us-east-1://r', 'CodeCommit'],
  ['https://git-codecommit-fips.us-gov-west-1.amazonaws.com/v1/repos/r', 'CodeCommit'],
  ['https://xgit-codecommit.us-east-1.amazonaws.com/v1/repos/r', 'Git'], ['https://evil.git-codecommit.us-east-1.amazonaws.com/v1/repos/r', 'Git'],
  // scp with no user (host:path): git connects to that host, and the CLI labels it by it
  ['github.com:o/r', 'GitHub'], ['GitHub.com:o/r.git', 'GitHub'], ['gitlab.com:g/r', 'GitLab'], ['bitbucket.org:w/r', 'Bitbucket'],
  ['ssh.dev.azure.com:v3/o/p/r', 'AzureDevOps'], ['git-codecommit.us-east-1.amazonaws.com:v1/repos/r', 'CodeCommit'], ['gitsrv.local:c-late.git', 'Git'],
  ['github.com:', 'Git'], ['[::1]:o/r', 'Git'],
  // '://' not right after a scheme: no host (git refuses each: "protocol '...' is not supported")
  ['git@github.com:x://y', 'Git'], ['u@github.com:x://y', 'Git'], ['https:github.com/o://r', 'Git'],
  // Any other host is not GitHub.
  ['http://gitsrv.reposwarm.local/c-late.git', 'Git'], ['https://gitsrv.reposwarm.local:8443/c-late.git', 'Git'],
  ['git@gitsrv.reposwarm.local:c-late.git', 'Git'], ['http://10.0.1.253:8000/x.git', 'Git'], ['https://github.corp.example/o/r', 'Git'],
  ['https://github.com.evil.example/o/r', 'Git'], ['https://notgithub.com/o/r', 'Git'], ['https://gitlab.corp/g/r', 'Git'],
  ['https://git-codecommit.us-east-1.example.com/v1/repos/r', 'Git'],
  // git reads these as ssh host "u" / "https", not github.com.
  ['u:pw@github.com:o/r', 'Git'], ['https:user@github.com:o/r', 'Git'],
  // no '//': git reads it as ssh host 'https'; a '\\': curl reads another host than the URL parser
  ['https:github.com/o/r', 'Git'], ['https:git@github.com/o/r', 'Git'], ['https:/github.com/o/r', 'Git'], ['https:\\\\github.com/o', 'Git'],
  // control characters the URL parser drops, '%' in the host it decodes: curl does neither
  ['https://git\thub.com/o/r', 'Git'], ['https://git\nhub.com/o/r', 'Git'], ['https://github.com\r/o', 'Git'],
  ['https://github%2ecom/o/r', 'Git'], ['https://github.com%E3%80%82/o', 'Git'], ['https://gitlab%2ecom/g/r', 'Git'],
  ['https://github.com\\@evil.example/o/r', 'Git'], ['https://github.com@evil.example/o/r', 'Git'], ['github.com/o/r', 'Git'],
  ['not a url', 'Git'], ['', 'Git'],
]

describe('R8-4: a row\'s source label says what its host is', () => {
  it.each(LABELS)('%s -> %s', (url, label) => {
    expect(sourceLabel(url)).toBe(label)
    // The old default (GitHub) sent or stored for another host reads as that host's label.
    expect(sourceLabel(url, 'GitHub')).toBe(label)
    expect(sourceLabel(url, 'github')).toBe(label)
  })

  it('a caller\'s own label is kept for a host the API does not know, never over a known host', () => {
    expect(sourceLabel('https://gitlab.corp/g/r', 'GitLab')).toBe('GitLab')
    expect(sourceLabel('https://gitlab.corp/g/r', ' ')).toBe('Git')
    expect(sourceLabel('https://gitlab.corp/g/r', 42)).toBe('Git')
    expect(sourceLabel('https://github.com/o/r', 'CodeCommit')).toBe('GitHub')
    expect(sourceLabel(undefined, 'GitHub')).toBe('Git')
    // A blank before the URL: no host. /repos cuts it before it stores the URL (AUD-API-25).
    expect(sourceLabel(' https://github.com/o/r')).toBe('Git')
  })

  it('POST /repos with no source: the answer and the stored row carry the host label', async () => {
    for (const [i, [url, label]] of LABELS.filter(([u]) => u).entries()) {
      const res = await request.post('/v1/repos').set(AUTH).send({ name: `r${i}`, url })
      expect(res.status, url).toBe(201)
      expect(res.body.data.source, url).toBe(label)
      expect(table.find(r => r.repository_name === `r${i}`)?.source, url).toBe(label)
    }
  })

  it('POST /repos with source GitHub (the UI form default) on a self-hosted URL stores Git', async () => {
    const res = await request.post('/v1/repos').set(AUTH).send({ name: 'g', url: 'http://gitsrv.reposwarm.local/c-late.git', source: 'GitHub' })
    expect(res.body.data.source).toBe('Git')
    expect(table[0].source).toBe('Git')
  })

  it('rows stored with the old default (GitHub, or none) read with the host label on GET /repos and GET /repos/:name', async () => {
    row('a', 'http://gitsrv.reposwarm.local/a.git', { source: 'GitHub' })
    row('b', 'git@gitsrv.reposwarm.local:b.git')
    row('c', 'https://github.com/o/c', { source: 'GitHub' })
    row('d', 'https://gitlab.corp/g/d', { source: 'GitLab' })
    const list = (await request.get('/v1/repos').set(AUTH)).body.data
    expect(Object.fromEntries(list.map((r: any) => [r.name, r.source]))).toEqual({ a: 'Git', b: 'Git', c: 'GitHub', d: 'GitLab' })
    for (const r of list) expect((await request.get(`/v1/repos/${r.name}`).set(AUTH)).body.data.source).toBe(r.source)
  })

  it.each(['put', 'patch'] as const)('%s with a new URL and no source: the new host\'s label, in the answer and the table', async (verb) => {
    row('a', 'https://gitlab.com/g/a', { source: 'GitLab' })
    const res = await request[verb]('/v1/repos/a').set(AUTH).send({ url: 'http://gitsrv.reposwarm.local/a.git' })
    expect(res.status).toBe(200)
    expect(res.body.data.source).toBe('Git')
    expect(table.find(r => r.repository_name === 'a')?.source).toBe('Git')
    expect((await request.get('/v1/repos/a').set(AUTH)).body.data.source).toBe('Git')
  })

  it.each([
    [{ url: 'https://gitlab.com/g/p', source: 'GitHub' }, 'GitLab'], [{ source: 'Mine' }, 'GitHub'], [{ source: 'GitHub' }, 'GitHub'],
    [{ url: 'https://gitlab.corp/g/p', source: 'GitLab' }, 'GitLab'], [{ url: 'https://gitlab.corp/g/p', source: 'GitHub' }, 'Git'], [{ url: 'https://gitlab.corp/g/p' }, 'Git'],
  ])('PUT %j on a github.com row stores the label it answers (%s)', async (body, label) => {
    row('a', 'https://github.com/o/a', { source: 'GitHub' })
    const res = await request.put('/v1/repos/a').set(AUTH).send(body)
    expect(res.status).toBe(200)
    expect(res.body.data.source).toBe(label)
    expect(table.find(r => r.repository_name === 'a')?.source).toBe(label)
  })

  it.each(['put', 'patch'] as const)('%s that keeps the URL keeps the label; a sent label is used as POST uses it', async (verb) => {
    row('a', 'https://gitlab.corp/g/a', { source: 'GitLab' })
    expect((await request[verb]('/v1/repos/a').set(AUTH).send({ enabled: false })).body.data.source).toBe('GitLab')
    expect((await request[verb]('/v1/repos/a').set(AUTH).send({ source: 'GitHub' })).body.data.source).toBe('Git')
    expect((await request.get('/v1/repos/a').set(AUTH)).body.data.source).toBe('Git')
  })
})

// ─── Doc keys: text git does not read as user@host:path ────────────────
//
// git takes the text before the first ':' as the ssh host, and sends the
// path after it to ssh as typed. Text where that host is not the one the URL
// parser would see, or a path the URL parser would change, keeps the raw-text
// key (no host), so it joins no https:// or ssh:// repo.

const LITERAL: string[] = [
  // no scheme and no ':' : a local path to git
  'github.com/victim/repo', 'git.corp/team/app', 'git.corp:8443/t/a', '/team/app',
  // a ':' before the '@': ssh host is the text before it (u, ftp, https, ...)
  'u:pw@git.corp:team/app', 'httpx:pw@git.corp:team/app', 'ftp:user@git.corp:team/app', 'git+ssh:user@git.corp:team/app',
  'https:user@git.corp:8443/t/a', 'https:user@git.corp:team/app', 'HTTPS:user@git.corp/team/app', 'ssh:git@git.corp:team/app',
  // control characters and spaces the URL parser drops or keeps differently
  'git@git.corp:te\tam/app', 'git@git.corp:team/app\t', 'git@git.corp:team/app ', 'git@git.corp: team/app', 'git@git.corp:team/a pp',
  'git@git.corp:team/app\n', 'git@git.corp:team/app\r', 'git@git.corp:team/a\u0001pp', 'git@git.corp:team/a\u007fpp', 'git@git.corp:team/app\u0000',
  'git@git.corp:\tteam/app',
  // '.' and '..' parts the URL parser resolves
  'git@git.corp:team/./app', 'git@git.corp:./team/app', 'git@git.corp:team/app/.', 'git@git.corp:team/x/../app', 'git@git.corp:..',
  // already literal on main
  'git@git.corp:team/app?x', 'git@git.corp:team/app#x', 'git@git.corp:team/%61pp', 'git@git.corp:team/%2e%2e/x', 'git@git.corp:../other/x', 'git@git.corp#x:team/b',
]
const PEERS = ['team/app', 'team/a pp', 'team/a%20pp', 'team', 'other/x', 'x', 'team/b', '8443/t/a', 'team/a%01pp', 'team/a%7Fpp', '']
  .flatMap(p => ['https://git.corp', 'http://git.corp', 'ssh://git@git.corp', 'https://git.corp:8443'].map(h => `${h}/${p}`))
  .concat(['git@git.corp:team/app', 'git@git.corp:team/app.git', 'git@git.corp:/team/app'])

describe('doc keys: scp-looking text git does not read as user@host:path', () => {
  it.each(LITERAL.map(u => [JSON.stringify(u), u]))('%s: raw-text key (no host), equal on write and read, shared with no peer', (_l, url) => {
    const key = docKey(url)
    expect(key.startsWith('git.corp')).toBe(false)
    for (const p of PEERS) expect(key, p).not.toBe(docKey(p))
    const asName = nameKey(url)
    if (asName !== undefined) expect(asName).toBe(key)
    // No start writes under docRepoName(url): starts take http(s):// URLs only (route test below).
  })

  it.each(LITERAL.flatMap(u => ['https://git.corp/team/app', 'https://git.corp/8443/t/a', 'https://git.corp/team'].map(o => [JSON.stringify(u), u, o])))(
    '%s row never shows the docs a start of %o wrote, and cannot be named by its doc name', async (_l, url, other) => {
      row('a', url)
      doc(docRepoName(other), 'OTHER REPO')
      expect(await content('a')).toBe(404)
      expect((await request.get('/v1/repos/a').set(AUTH)).body.data.hasDocs).toBe(false)
      expect((await request.post('/v1/repos').set(AUTH).send({ name: docRepoName(other), url })).status).toBe(400)
    })

  it.each([
    ['git@git.corp:team/app', 'https://git.corp/team/app'], ['bob@GIT.corp:team/app.git', 'ssh://git@git.corp:22/team/app'],
    ['git@git.corp:/team/app', 'http://git.corp/team/app/'], ['git@git.corp:team..x/a...b', 'https://git.corp/team..x/a...b'],
    ['git@git.corp:team/.app', 'https://git.corp/team/.app'], ['git@git.corp:team/app.', 'https://git.corp/team/app.'],
    ['git@git.corp:team//app', 'https://git.corp/team/app'],
  ])('%s still shares docs with %s (same repo)', async (url, other) => {
    expect(docKey(url)).toBe(docKey(other))
    row('a', url)
    doc(docRepoName(other), 'SAME REPO')
    expect(await content('a')).toBe('SAME REPO')
  })

  it.each([
    ['u:pw@git.corp:team/%61pp', 'u:pw@git.corp:team/app'], ['git@git.corp:team/%61pp?x', 'git@git.corp:team/app?x'],
    ['git@git.corp:team//app?x', 'git@git.corp:team/app?x'], ['git@git.corp:team/app.git?x', 'git@git.corp:team/app?x'],
    ['https:git.corp/team/app', 'https:git.corp/team//app/'],
  ])('two raw-text rows %s and %s are apart (no decoding or folding of raw text)', async (a, b) => {
    expect(docKey(a)).toBe(`raw ${a}`)
    expect(docKey(a)).not.toBe(docKey(b))
    row('a', a)
    row('b', b)
    doc('b', 'B DOCS')
    expect(await content('a')).toBe(404)
    expect(await content('b')).toBe('B DOCS')
  })

  it('a row URL with no scheme (github.com/victim/repo) never shows the docs of https://github.com/victim/repo', async () => {
    expect(docKey('github.com/victim/repo')).not.toBe(docKey('https://github.com/victim/repo'))
    row('mine', 'github.com/victim/repo')
    doc(docRepoName('https://github.com/victim/repo'), 'VICTIM DOCS')
    expect(await content('mine')).toBe(404)
    expect((await request.get('/v1/repos/mine').set(AUTH)).body.data.hasDocs).toBe(false)
  })

  it.each(['https://h.example:99999/r', 'https://[fe80::1%25eth0]/r', 'http://a b.example/r'])(
    'a start by the URL %s (no host the API reads) is refused: its doc name would be a plain name any row could take', async (url) => {
      expect(docKey(url).startsWith('raw ')).toBe(true)
      expect(nameKey(docRepoName(url))).toBeUndefined()
      const res = await request.post('/v1/investigate/single').set(AUTH).send({ repo_name: url })
      expect(res.status).toBe(400)
      expect(JSON.stringify(res.body)).toMatch(/no host the API can read|holds a character docs cannot be saved under/)
    })

  it('a git@ name with a control character is key-shaped and needs its own URL', () => {
    const name = 'git@git.corp:team/app\t'
    expect(nameRuleError(name, 'https://git.corp/team/app')).toBeDefined()
    expect(nameRuleError(name, name)).toBeUndefined()
  })
})
