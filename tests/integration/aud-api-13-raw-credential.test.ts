// AUD-API-13: a repo URL whose user or password part holds a raw '/', '?' or
// '#' still parses as a URL (the text before that character reads as the
// host), so answers cannot cut the secret out. POST, PUT and PATCH /repos
// refuse such a `url` (400), and no answer repeats it.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { table, AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api13-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'silent'
  return { table: [] as Record<string, any>[], AUTH_TOKEN: 'api13-test-bearer-0123456789' }
})

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))

// A small table that keeps what Put and Update write (as in run11-api16.test.ts).
vi.mock('@aws-sdk/lib-dynamodb', () => {
  const find = (k: any) => table.findIndex(r => r.repository_name === k.repository_name && r.analysis_timestamp === k.analysis_timestamp)
  const scan = (p: any) => {
    const v = p.ExpressionAttributeValues || {}
    let rows = table
    if (String(p.FilterExpression || '').includes('#sk = :zero')) rows = rows.filter(r => r.analysis_timestamp === 0)
    if (v[':prefix'] !== undefined) rows = rows.filter(r => r.repository_name.startsWith(v[':prefix']))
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

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }
beforeEach(() => { table.length = 0 })

const row = (name: string, url: string) => table.push({ repository_name: name, analysis_timestamp: 0, url, enabled: true })
const post = (body: object) => request.post('/v1/repos').set(AUTH).send(body)
const put = (name: string, body: object) => request.put(`/v1/repos/${encodeURIComponent(name)}`).set(AUTH).send(body)
const patch = (name: string, body: object) => request.patch(`/v1/repos/${encodeURIComponent(name)}`).set(AUTH).send(body)
const list = () => request.get('/v1/repos').set(AUTH)
const one = (name: string) => request.get(`/v1/repos/${encodeURIComponent(name)}`).set(AUTH)

// Fake secrets: the password, or the part of it before a '//'.
const SECRET = /SEKRET99|PWPWPW/
const RAW_CREDENTIAL_URLS = [
  'ssh://u:PWPWPW//SEKRET99@host/org/repo',
  'ssh://u:22/SEKRET99@host/org/repo',
  'https://u:/SEKRET99@github.com/org/repo',
  'https://tok/SEKRET99@github.com/org/repo',
  'https://u:p@ss/SEKRET99@github.com/org/repo',
  'https://user?SEKRET99@github.com/org/repo',
  'https://user#SEKRET99@github.com/org/repo',
  'https://u:12345/SEKRET99@git-codecommit.us-east-1.amazonaws.com/v1/repos/x',
  'HTTPS://tok/SEKRET99@github.com/org/repo',
  // No path behind the real host.
  'https://u:22/SEKRET99@github.com',
  'https://tok/SEKRET99@github.com/',
  // AUD-API-16: the URL parser reads a '\\' in an http(s) URL as '/'.
  'https://PWPWPW\\SEKRET99@github.com/org/repo',
  'HTTP://tok\\SEKRET99@github.com/org/repo',
  // AUD-API-17: a raw '/' and then a '?' or '#' before the last '@'.
  'https://tok/SEKRET99?x=@github.com/org/repo',
  'https://tok/SEKRET99#x@github.com/org/repo',
  'https://u:22/SEKRET99?x@github.com',
  'https://tok/PWPWPW?a=b#SEKRET99@git.example:8443/org/repo',
  'https://tok/SEKRET99?x@github.com?ref=main',
  'https://tok/SEKRET99?x@10.0.0.7#readme',
  // A '\\' and then a '?' or '#': refused before AUD-API-16, and still.
  'https://tok\\SEKRET99?x@gitserver/org/repo',
  'https://dom\\jo?SEKRET99@gitserver/org/repo',
  'https://tok\\SEKRET99#x@[::1]/org/repo',
  // Two '\\' read as '//'; a '//' in the query, which the userinfo cut takes for a URL.
  'https://tok\\\\SEKRET99@github.com/org/repo',
  'https://tok/SEKRET99?x//y@github.com/org/repo',
  // The same in a URL that does not parse: the '//y@' cut leaves no '@' for the whole cut.
  'https://u:pw/a@SEKRET99?x//y@github.com/org/repo',
  // A '\\' right behind the scheme's '//': the parser skips it and reads host 'tok'.
  'https://\\tok\\\\SEKRET99@github.com/org/repo',
  // AUD-API-23: the parser drops blanks before a URL, and a tab or line break anywhere.
  ' https://tok\\SEKRET99.x?x@github.com/org/repo',
  '\thttps://tok\\SEKRET99.x?x@github.com/org/repo',
  'https:/\t/tok/SEKRET99?x@github.com/org/repo',
  'https:/\n/tok/SEKRET99@github.com/org/repo',
  '\r\n https:/\r/tok/SEKRET99@github.com/org/repo',
  // AUD-API-23: no URL, and the cut stops at an '@' inside the password.
  'https://u:pw\\a@SEKRET99.x?x@github.com/org/repo',
  'https://u:pw/a@SEKRET99.x?x//y@github.com/org/repo',
  'https://u:pw/a@SEKRET99.x:99999?x//y@github.com/org/repo',
]
const CLEAN = 'https://github.com/org/repo'

describe('a url with a raw "/", "?" or "#" in its user or password part is refused, and never repeated', () => {
  it.each(RAW_CREDENTIAL_URLS)('POST /repos with url %s: 400 that says to percent-encode, nothing stored', async (url) => {
    const res = await post({ name: 'r', url })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/percent-encode/)
    expect(res.text).not.toMatch(SECRET)
    expect(table).toHaveLength(0)
  })

  it.each(RAW_CREDENTIAL_URLS)('PUT and PATCH /repos/:name with url %s: 400, the row keeps its URL, no answer holds the secret', async (url) => {
    row('r', CLEAN)
    const answers = [await put('r', { url }), await patch('r', { url })]
    for (const res of answers) {
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/percent-encode/)
    }
    answers.push(await list(), await one('r'))
    for (const res of answers) expect(res.text).not.toMatch(SECRET)
    expect(table[0].url).toBe(CLEAN)
  })

  it.each(RAW_CREDENTIAL_URLS)('as the row name too (%s): 400, not repeated', async (url) => {
    const res = await post({ name: url, url })
    expect(res.status).toBe(400)
    expect(res.text).not.toMatch(SECRET)
    row('r', CLEAN)
    const renamed = await patch('r', { name: url })
    expect(renamed.status).toBe(400)
    expect(renamed.text).not.toMatch(SECRET)
    expect(table).toHaveLength(1)
  })
})

describe('URLs that were accepted and shown safely before are still accepted and shown the same', () => {
  it('an "@" in the last part of the path (a tag) is no credential', async () => {
    const url = 'https://github.com/org/repo@v1'
    const made = await post({ name: 'tagged', url })
    expect(made.status).toBe(201)
    expect(made.body.data.url).toBe(url)
    expect((await one('tagged')).body.data.url).toBe(url)
    expect((await list()).body.data[0].url).toBe(url)
    row('other', CLEAN)
    expect((await put('other', { url })).body.data.url).toBe(url)
    expect((await patch('other', { url: `${url}.2` })).body.data.url).toBe(`${url}.2`)
    // As a name of its own URL, as before.
    expect((await post({ name: url, url })).status).toBe(201)
  })

  // The host is read right (it holds a dot), so an '@' behind it is path, query or fragment text.
  it.each([
    'https://github.com/org/repo@v1/',
    'https://github.com/org/repo@v1.git/',
    'https://github.com/org/repo@v1/tree/main',
    'https://github.com/org/repo@v1?path=a/b',
    'https://github.com/org/repo?x=a@b/c',
    'https://github.com/org/repo#a@b/c',
    'https://github.com?x=a@b',
    'https://bitbucket.example/scm/~jo@corp.com/repo.git',
    'https://gitlab.com/group/sub@x/repo.git',
    'https://github.com/@org/repo',
    'ssh://git.example:2222/~user@corp.com/repo',
    'https://[::1]:8443/org/repo@v1/x',
    // Behind a host with no dot, an '@' in the query or fragment with no dotted host after it.
    'https://h/x?next=a@b',
    'https://gitserver/org/repo#a@b/c',
    // A '\\' in the path behind a host with a dot is no credential.
    'https://github.com/org\\/repo@v1',
    'https://github.com/org\\repo@v1',
    'https:\\/\\/github.com\\/org\\/repo@v1',
  ])('%s holds no credential: stored and answered unchanged', async (url) => {
    const made = await post({ name: 'r', url })
    expect(made.status).toBe(201)
    expect(made.body.data.url).toBe(url)
    expect((await put('r', { url: `${url}2` })).body.data.url).toBe(`${url}2`)
    expect((await patch('r', { url })).body.data.url).toBe(url)
  })

  it('such a path behind userinfo that can be cut: accepted, the userinfo cut as before', async () => {
    const made = await post({ name: 'r', url: 'https://u:SEKRET99@bitbucket.example/scm/~jo@corp.com/repo.git' })
    expect(made.status).toBe(201)
    expect(made.body.data.url).toBe('https://bitbucket.example/scm/~jo@corp.com/repo.git')
  })

  it.each([
    ['https://u:pa%2FSEKRET99@github.com/org/repo', CLEAN],
    ['https://u:SEKRET99@github.com/org/repo', CLEAN],
    ['https://tokSEKRET99@github.com/org/repo', CLEAN],
    // Userinfo the cut takes out behind a third '/': the rule looks at the text as given in the query and fragment only.
    ['https:///u:SEKRET99@github.com/org/repo', 'https:///github.com/org/repo'],
    ['ssh:///git@git.example/org/repo', 'ssh:///git.example/org/repo'],
    ['https://\\tok@github.com/org/repo', CLEAN],
    // Does not parse: cut whole, as before.
    ['https://u:pw/a@b.c@gitserver/org/repo', 'https://gitserver/org/repo'],
    ['https://u:p@ssSEKRET99@github.com/org/repo', CLEAN],
    ['ssh://git@github.com/org/repo', 'ssh://github.com/org/repo'],
    ['git@github.com:org/repo.git', 'git@github.com:org/repo.git'],
    // host:path or host:port with a password, that holds an '@' too: cut up to the last '@' before the host.
    ['u:SEKRET99@github.com:org/repo', 'u@github.com:org/repo'],
    ['u:p@SEKRET99@github.com:org/repo.git', 'u@github.com:org/repo.git'],
    ['u:SEKRET99@@:x', 'u@:x'],
    ['user:p@SEKRET99@git.example:8443/org/repo', 'user@git.example:8443/org/repo'],
    ['https://github.com/org/repo?ref=main', 'https://github.com/org/repo?ref=main'],
    ['https://github.com/org/repo#readme', 'https://github.com/org/repo#readme'],
  ])('%s is stored and answered as %s', async (url, shownUrl) => {
    const made = await post({ name: 'r', url })
    expect(made.status).toBe(201)
    expect(made.body.data.url).toBe(shownUrl)
    expect(table[0].url).toBe(url)
    expect((await put('r', { url })).status).toBe(200)
    expect((await patch('r', { url })).status).toBe(200)
  })

  it('a row stored with such a URL before can still be updated when its URL is not changed', async () => {
    const url = 'https://tok/SEKRET99@github.com/org/repo'
    row('old', url)
    expect((await put('old', { enabled: false })).status).toBe(200)
    expect((await put('old', { url, enabled: false })).status).toBe(200)
    expect((await patch('old', { enabled: true })).status).toBe(200)
    // Moving it to a clean URL works.
    expect((await put('old', { url: CLEAN })).body.data.url).toBe(CLEAN)
  })
})

// AUD-API-26: no body at all was a 500, and a name that is no string reached the table.
describe('a request with no body, or a name that is not a string (AUD-API-26)', () => {
  it('POST /repos with no body: 400 that names what is missing', async () => {
    const res = await request.post('/v1/repos').set(AUTH)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('name and url are required')
    expect(table).toHaveLength(0)
  })

  it('PUT and PATCH /repos/:name with no body: 200, the row is unchanged', async () => {
    row('r', CLEAN)
    for (const res of [await request.put('/v1/repos/r').set(AUTH), await request.patch('/v1/repos/r').set(AUTH)]) {
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({ name: 'r', url: CLEAN, enabled: true })
    }
    expect(table[0]).toMatchObject({ repository_name: 'r', url: CLEAN, enabled: true })
    expect((await request.put('/v1/repos/none').set(AUTH)).status).toBe(404)
  })

  it.each([
    ['a number', 5], ['true', true], ['an object', { a: 1 }], ['an array', ['https://u:SEKRET99@github.com/org/repo']],
  ])('POST /repos with %s as name: 400 "name must be a string", nothing stored', async (_label, name) => {
    const res = await post({ name, url: CLEAN })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('name must be a string')
    expect(table).toHaveLength(0)
  })
})

// AUD-API-18: the URL parser reads a special-scheme URL with no '//' behind
// its scheme (https:/u:pw@host, https:u:pw@host, https:\\u:pw@host) as
// https://u:pw@host, but the userinfo cut needs the '//': the password stayed
// in every /repos answer.
describe('a url or name whose userinfo sits behind a scheme with no "//" is refused, and never repeated (AUD-API-18)', () => {
  const NO_SLASHES = [
    'https:/u:SEKRET99@github.com/org/repo',
    'https:u:SEKRET99@github.com/org/repo',
    'https:\\\\u:SEKRET99@github.com/org/repo',
    'https:\\/u:SEKRET99@github.com/org/repo',
    'https:/\t/u:SEKRET99@github.com/org/repo',
    'HTTP:/SEKRET99@github.com/org/repo',
    'ftp:u:SEKRET99@github.com/org/repo',
    // A user that holds an '@' (an email): the scp rule of the cut misreads it.
    'https:jo@corp.com:SEKRET99@github.com/org/repo',
    'https:\\\\jo@corp.com:SEKRET99@github.com/org/repo',
    'ws:git@u:SEKRET99@host.example/org/repo',
  ]

  it.each(NO_SLASHES)('POST /repos with url %j: 400 that says how to write it, nothing stored', async (url) => {
    const res = await post({ name: 'r', url })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/^url .*scheme:\/\/user:password@host\/path/)
    expect(res.text).not.toMatch(SECRET)
    expect(table).toHaveLength(0)
  })

  it.each(NO_SLASHES)('PUT and PATCH /repos/:name with url %j: 400, the row keeps its URL, no answer holds the secret', async (url) => {
    row('r', CLEAN)
    const answers = [await put('r', { url }), await patch('r', { url })]
    for (const res of answers) expect(res.status).toBe(400)
    answers.push(await list(), await one('r'))
    for (const res of answers) expect(res.text).not.toMatch(SECRET)
    expect(table[0].url).toBe(CLEAN)
  })

  it.each(NO_SLASHES.slice(0, 2))('as the row name (%j): 400, not repeated', async (name) => {
    const res = await post({ name, url: CLEAN })
    expect(res.status).toBe(400)
    expect(res.text).not.toMatch(SECRET)
    row('r', CLEAN)
    const renamed = await patch('r', { name })
    expect(renamed.status).toBe(400)
    expect(renamed.text).not.toMatch(SECRET)
    expect(table).toHaveLength(1)
  })

  // No password, and no user but git's: nothing to cut, stored as before.
  it.each([
    'https:git@github.com/o/r',
    'https:/github.com/o/r',
    'https:github.com/o/r',
    'https:\\\\github.com/o/r',
    'https:user@github.com:o/r',
    'git@github.com:o/r.git',
    'ssh://git@github.com/o/r',
  ])('%j is still stored', async (url) => {
    expect((await post({ name: 'r', url })).status).toBe(201)
    expect(table[0].url).toBe(url)
    expect((await put('r', { url: `${url}2` })).status).toBe(200)
    expect((await patch('r', { url })).status).toBe(200)
  })

  it('a row stored with such a URL before can still be updated when its URL is not changed', async () => {
    const url = 'https:/u:SEKRET99@github.com/org/repo'
    row('old', url)
    expect((await put('old', { enabled: false })).status).toBe(200)
    expect((await patch('old', { enabled: true })).status).toBe(200)
    expect((await put('old', { url: CLEAN })).body.data.url).toBe(CLEAN)
  })
})

// AUD-API-22: a password with no '//' before it, in text the URL parser reads
// no user in: https:// forgotten, a scheme it knows no host for, or a URL it
// refuses. Every /repos answer showed it.
describe('a url or name with a password and no "//" is refused, and never repeated (AUD-API-22)', () => {
  const NO_SCHEME = [
    'user:SEKRET99@github.com/org/repo',
    'oauth2:SEKRET99@gitlab.com/org/repo.git',
    'ssh:u:SEKRET99@host.example/org/repo',
    'file:u:SEKRET99@host.example/org/repo',
    'https:/u:SEKRET99@host.example:99999/org/repo',
    'https:/git:SEKRET99@host.example:org/repo.git',
    // An '@' in the user (an email) or in the password.
    'jo@corp.com:SEKRET99@github.com/org/repo',
    'user:PWPWPW@SEKRET99@github.com/org/repo',
    // Blanks before it, or a line break inside.
    ' user:SEKRET99@github.com/org/repo',
    'user:PWPWPW\nSEKRET99@github.com/org/repo',
    // No user (an Azure DevOps token), and an email before host:path.
    ':SEKRET99@dev.azure.com/org/p/_git/r',
    'jo@corp.com:SEKRET99@git.example:repo.git',
  ]

  it.each(NO_SCHEME)('POST /repos with url %j: 400 that says how to write it, nothing stored', async (url) => {
    const res = await post({ name: 'r', url })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/^url .*scheme:\/\/user:password@host\/path/)
    expect(res.text).not.toMatch(SECRET)
    expect(table).toHaveLength(0)
  })

  it.each(NO_SCHEME)('PUT and PATCH /repos/:name with url %j: 400, the row keeps its URL, no answer holds the secret', async (url) => {
    row('r', CLEAN)
    const answers = [await put('r', { url }), await patch('r', { url })]
    for (const res of answers) expect(res.status).toBe(400)
    answers.push(await list(), await one('r'))
    for (const res of answers) expect(res.text).not.toMatch(SECRET)
    expect(table[0].url).toBe(CLEAN)
  })

  it.each(NO_SCHEME)('as the row name (%j): 400, not repeated', async (name) => {
    row('r', CLEAN)
    for (const res of [await post({ name, url: CLEAN }), await patch('r', { name })]) {
      expect(res.status).toBe(400)
      expect(res.text).not.toMatch(SECRET)
    }
    expect(table).toHaveLength(1)
  })

  it.each([
    'git@github.com:org/repo.git',
    'git@github.com:org/repo@v1',
    'git@gitsrv.example:~jo@corp.com/repo.git',
    'org-123@github.com:org/repo.git',
    'github.com:org/repo',
    'ssh:git@github.com/org/repo',
    'ssh://git@git.example:2222/org/repo@v1/x',
    'https://github.com/org/repo@v1/x',
    'https://github.com:8443/@org/repo',
    'codecommit::us-east-1://prof@repo',
    'gitsrv:repo@v1',
  ])('%j holds no password: still stored', async (url) => {
    expect((await post({ name: 'r', url })).status).toBe(201)
    expect(table[0].url).toBe(url)
  })
})

// AUD-API-19: a `url` that is no string (an array, an object) was stored as
// sent, and answers cut userinfo out of strings only.
describe('a url that is not a string is refused (AUD-API-19)', () => {
  const WITH_PASSWORD = 'https://u:SEKRET99@github.com/org/repo'
  const NOT_STRINGS: [string, unknown][] = [
    ['an array', [WITH_PASSWORD]],
    ['an object', { href: WITH_PASSWORD }],
    ['a number', 5],
    ['true', true],
  ]

  it.each(NOT_STRINGS)('POST /repos with %s as url: 400 "url must be a string", nothing stored', async (_label, url) => {
    const res = await post({ name: 'r', url })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('url must be a string')
    expect(table).toHaveLength(0)
  })

  it.each([...NOT_STRINGS, ['null', null] as [string, unknown]])('PUT and PATCH /repos/:name with %s as url: 400, the row keeps its URL', async (_label, url) => {
    row('r', CLEAN)
    for (const res of [await put('r', { url }), await patch('r', { url })]) {
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('url must be a string')
    }
    expect((await list()).text).not.toMatch(SECRET)
    expect(table[0].url).toBe(CLEAN)
  })

  it('a row stored with such a url before can still be updated when its url is not sent', async () => {
    table.push({ repository_name: 'old', analysis_timestamp: 0, url: [CLEAN], enabled: true })
    expect((await put('old', { enabled: false })).status).toBe(200)
    expect((await patch('old', { enabled: true })).status).toBe(200)
    expect((await put('old', { url: CLEAN })).body.data.url).toBe(CLEAN)
  })
})

// AUD-API-25: a URL pasted with blanks around it was stored as sent. No start
// works for a URL with a blank before it, and the daily run refuses both.
describe('blanks around an http(s) url are not stored (AUD-API-25)', () => {
  const PASTED = [` ${CLEAN}`, `${CLEAN} `, `\t${CLEAN}\r\n`, ' HTTPS://github.com/org/repo']

  it.each(PASTED)('POST, PUT and PATCH /repos with url %j: stored, answered and labelled as the clean URL', async (url) => {
    const CLEAN = url.trim()
    const made = await post({ name: 'r', url })
    expect(made.status).toBe(201)
    expect(made.body.data).toMatchObject({ url: CLEAN, source: 'GitHub' })
    expect(table[0]).toMatchObject({ url: CLEAN, source: 'GitHub' })
    for (const send of [put, patch]) {
      table.length = 0
      row('r', 'https://gitlab.com/org/other')
      const res = await send('r', { url })
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({ url: CLEAN, source: 'GitHub' })
      expect(table[0]).toMatchObject({ url: CLEAN, source: 'GitHub' })
    }
  })

  it.each([' git@github.com:org/repo.git', 'git@github.com:org/repo.git ', ' ssh://git@github.com/org/repo'])('%j is no http(s) URL: stored as sent', async (url) => {
    expect((await post({ name: 'r', url })).status).toBe(201)
    expect(table[0].url).toBe(url)
  })

  it('a row stored with blanks before, sent back with its URL unchanged: accepted, and the blanks go', async () => {
    // A URL the rules refuse today: an update that keeps the URL is not asked them.
    const old = ' https://tok/SEKRET99@github.com/org/repo'
    for (const send of [put, patch]) {
      table.length = 0
      row('old', old)
      expect((await send('old', { url: old, enabled: false })).status).toBe(200)
      expect(table[0].url).toBe(old.trim())
      expect((await send('old', { enabled: true })).status).toBe(200)
    }
  })

  it('a row stored with blanks before is read without them, and keeps its own label when its URL is sent back', async () => {
    const old = ' https://gitlab.corp/g/r '
    for (const send of [put, patch]) {
      table.length = 0
      table.push({ repository_name: 'old', analysis_timestamp: 0, url: old, source: 'GitLab', enabled: true })
      expect((await one('old')).body.data).toMatchObject({ url: old.trim(), source: 'GitLab' })
      expect((await send('old', { url: old, enabled: false })).body.data).toMatchObject({ url: old.trim(), source: 'GitLab' })
      expect(table[0].source).toBe('GitLab')
    }
  })

  // With a blank the URL parser does not drop, such text is no URL and its credential is cut whole; without it, 'tok' reads as the host.
  const OTHER_BLANKS = ['\u00a0', '\ufeff', '\u00a0 ', ' \u00a0']
  const CREDENTIALS = ['tok/SEKRET99', 'u:22/SEKRET99', 'a.b/SEKRET99', 'tok?SEKRET99', 'tok#SEKRET99']

  it.each(OTHER_BLANKS.flatMap(blank => CREDENTIALS.map(user => `${blank}https://${user}@github.com/org/repo`)))('%j, with another kind of blank: stored as sent, its password never shown', async (url) => {
    const shown = url.replace(/\/\/.*@/, '//')
    row('r', url)
    expect((await one('r')).body.data.url).toBe(shown)
    expect((await list()).body.data[0].url).toBe(shown)
    for (const send of [put, patch]) expect((await send('r', { enabled: false })).body.data.url).toBe(shown)
    table.length = 0
    const made = await post({ name: 'r', url })
    expect(made.status).toBe(201)
    expect(made.body.data.url).toBe(shown)
    expect(table[0].url).toBe(url)
  })

  it.each([`\u00a0${CLEAN}`, `${CLEAN}\u00a0`, ` ${CLEAN}\ufeff`])('%j, with another kind of blank: stored as sent', async (url) => {
    expect((await post({ name: 'r', url })).status).toBe(201)
    expect(table[0].url).toBe(url)
  })
})
