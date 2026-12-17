// Every shape the log scrubber claims, and every hostile input found so far, in one table.
// Change a pattern and a row here fails. Rows come from the PR #35 test reports
// (sweep-1/api-3-test.md, api-3-retest.md, api-3-retest2.md, api-3-retest3.md, api-3-retest4.md).
import { describe, it, expect } from 'vitest'
import { scrub, scrubError, MAX_SCRUB_CHARS } from '../../../src/middleware/scrub.js'

const S = 'S3CRETvalue-a1b2c3d4' // fake secret; must never survive a must-scrub row
const BS1 = '\\', BS2 = '\\\\', BS3 = '\\\\\\'

const MUST_SCRUB: Array<[string, string]> = [
  ['name=value', `token=${S}`],
  ['name: value', `password: ${S}`],
  ['spaces around =', `client_secret = ${S}`],
  ['prefixed name', `x_token=${S} and GITHUB_TOKEN=${S}`],
  ['plain JSON pair', `{"api_key":"${S}"}`],
  ['plain JSON pair, spaced', `{"password" : "${S}"}`],
  ['escaped JSON, 1 backslash', `{${BS1}"api_key${BS1}":${BS1}"${S}${BS1}"}`],
  ['escaped JSON, 2 backslashes', `{${BS2}"api_key${BS2}":${BS2}"${S}${BS2}"}`],
  ['escaped JSON, 3 backslashes', `{${BS3}"client_secret${BS3}": ${BS3}"${S}${BS3}"}`],
  ['pair inside a JSON message (MF-5)', `{"code":13,"message":"token=${S}"}`],
  ['name: value inside a JSON message (MF-5)', `{"code":13,"message":"password: ${S}"}`],
  ['Temporal HTTP error text (MF-5)', `Temporal HTTP 500: {"code":13,"message":"api_key=${S}"}`],
  ['pair inside a path value (MF-5)', `next=/login?token=${S}`],
  ['pair inside a URL value (MF-5)', `url=https://h/x?api_key=${S}`],
  ['pair after another pair', `a=bbbb&token=${S}`],
  ['secret value longer than 512 chars (MF-5)', `api_key=${'Q'.repeat(600)}${S}`],
  ['upstream "Invalid key: x"', `{"error":{"message":"Invalid key: ${S}"}}`],
  ['Bearer value', `Authorization: Bearer ${S}`],
  ['Basic value', `Proxy-Authorization: Basic ${S}`],
  ['URL userinfo', `fetch https://svc:${S}@proxy:4000/v1/messages`],
  ['git URL userinfo', `clone failed for https://x:${S}@github.com/o/r.git`],
  // found by the diff-only helper review
  ['token-only URL userinfo', `clone failed for https://${S}@github.com/o/r.git`],
  ['URL password over 256 chars', `fetch https://svc:${'J'.repeat(300)}${S}@proxy/v1`],
  ['single-quoted value', `token='${S}'`],
  ['JSON key, single-quoted value', `"api_key":'${S}'`],
  ['Python dict repr', `{'password': '${S}'}`],
  // api-3-retest4.md: checked by hand, now in the table
  ['escaped JSON, spaces around the colon', `{${BS1}"password${BS1}" : ${BS1}"${S}${BS1}"}`],
  ['x-auth-token header', `x-auth-token: ${S}`],
  ['name over 64 chars, keyword at the end', `${'a'.repeat(70)}_token=${S}`],
  ['Python exception repr', `ClientError(api_key='${S}')`],
  // benign words are cut out of a name, the rest of the name still counts
  ['benign word + secret word', `monkey_api_key=${S}`],
  ['path + token', `pathToken=${S}`],
  ['token count + secret', `max_tokens_secret=${S}`],
  ['plain plural tokens', `tokens=${S}`],
  ['name is just key', `key: ${S}`],
  ['_PAT name', `AZURE_DEVOPS_PAT=${S}`],
  ['pat followed by _', `github_pat_x=${S}`],
  // blind helper review of the benign-word change: none of these may survive
  ...([
    'commonKey', 'daemonKey', 'adhocKey', 'abandonKey', 'londonKey', 'MAXTOKENSECRET', 'maxtokensecret',
    'used_tokensecret', 'tokens_internal', 'tokensInternal', 'accessTokensInbound', 'tokens_outbound',
    'TOKENS_INFO', 'x-tokens-in', 'refreshTokensTotal', 'user_tokens_count', 'totaltokens_used',
    'inputtokenstotal', 'unused_tokens', 'githubPatHash', 'monkeyToken', 'patchSecret', 'passWord', 'apiKey', 'secretKey', 'pathPassWord',
  ].map(n => [`benign-word edge: ${n}`, `${n}=${S}`] as [string, string])),
  ['benign-word edge in a URL value', `url=https://h/x?commonKey=${S}`],
  ['benign-word edge in a JSON message', `{"message":"daemonKey=${S}"}`],
  ['benign-word edge, escaped JSON', `{${BS1}"adhocKey${BS1}":${BS1}"${S}${BS1}"}`],
]

// The shape itself is the secret: the whole token must go.
const TOKEN_SHAPES: Array<[string, string]> = [
  ['ghp_', 'ghp_FAKEFAKEFAKEFAKE1234'],
  ['gho_', 'gho_FAKEFAKEFAKEFAKE1234'],
  ['sk-ant-', 'sk-ant-fakekey0123456789'],
  ['glpat-', 'glpat-FAKEfake0123456789'],
  ['AKIA', 'AKIAFAKEFAKE12345678'],
  ['ASIA', 'ASIAFAKEFAKE12345678'],
]

const MUST_NOT_MANGLE: string[] = [
  'Temporal HTTP 500: Not found',
  'primary key: id',
  'connect ECONNREFUSED 127.0.0.1:7233',
  'clone https://github.com/o/r.git',
  'status=500 message=workflow already running',
  '{"code":5,"message":"workflow not found"}',
  'token verification failed',
  'repo_name must be a string',
  'max_tokens must be an integer from 100 to 21000',
  'GitHub API error 401',
  // api-3-retest4.md over-redaction: words that hold a secret word but name no secret
  'tokens_used=1500 max_tokens=4000',
  'input_tokens=1200 output_tokens=300 total_tokens=1500',
  '{"prompt_tokens":1200,"completion_tokens":300}',
  'monkey: banana',
  'pathname: /v1/repos',
  'patch: 1.2.3',
  'keyword: hello',
  'x_pathname: /v1/repos',
  'maxTokens=4000 inputTokens=10',
]

// Hostile inputs (keyword-like text with no ':'/'=', separator runs, ...) that once
// made the scrubber backtrack for minutes. Each must stay fast at 100 KB and 1 MB.
const FAMILIES: Record<string, string> = {
  'keykeykey-': 'keykeykey-', 'key_': 'key_', 'token': 'token', 'secret-': 'secret-',
  'password': 'password', 'key x21 + -': 'key'.repeat(21) + '-', '-': '-', '_': '_',
  'backslash': '\\', 'quote': '"', 'escaped quote': '\\"', 'a': 'a', 'key=': 'key=',
  'k:': 'k:', 'a= ': 'a= ', 'a=': 'a=', '//a:': '//a:', '//:@': '//:@', 'Bearer ': 'Bearer ',
  'ghp_': 'ghp_', '64 x + =': 'x'.repeat(64) + '=', 'mix -_\\"': '-_\\"',
  'mixed words': 'api_key token-secret_', 'token=a': 'token=a', 'msg pair': 'message=token=',
  'monkey=': 'monkey=abcd ', 'max_tokens=': 'max_tokens=1500 ', 'monkeymonkey': 'monkey', 'pathpat': 'pathpat',
  'tokens_used_': 'tokens_used_',
}

describe('scrub(): must scrub', () => {
  it.each(MUST_SCRUB)('%s', (_name, input) => {
    const out = scrub(input)
    expect(out).not.toContain(S)
    expect(out).not.toContain('Q'.repeat(20))
    expect(out).toContain('[redacted]')
  })

  it.each(TOKEN_SHAPES)('token shape %s', (_name, token) => {
    const out = scrub(`upstream said ${token} here`)
    expect(out).not.toContain(token)
    expect(out).toBe('upstream said [redacted] here')
  })

  it('exact values: env secret, request bearer and cookie (no shape needed)', () => {
    const req: any = { headers: { authorization: 'Bearer plainBearerValue0123', cookie: 'a=plainCookieValue0123' } }
    const out = scrub('saw plainBearerValue0123 plainCookieValue0123 plainEnvValue0123', req, { MY_SERVICE_SECRET: 'plainEnvValue0123' })
    expect(out).toBe('saw [redacted] [redacted] [redacted]')
  })

  // PAIR_HINT skips the pair scan when no separator could start a match: the
  // longest separator tail (8 blanks, 8 backslashes, a quote) must still be scrubbed.
  it.each([
    ['longest separator tail', 'token:' + ' '.repeat(8) + '\\'.repeat(8) + '"abcd1234'],
    ['tab then =', 'api_key=\tabcd1234'],
  ])('a pair with the %s', (_name, text) => {
    expect(scrub(text)).toMatch(/\[redacted\]$/)
  })

  it('a token cut in half by the length limit leaves none of its body', () => {
    const token = 'ghp_FAKEFAKEFAKEFAKE1234'
    const text = 'x'.repeat(MAX_SCRUB_CHARS - 7) + ' ' + token + ' tail'
    const out = scrub(text)
    expect(out).not.toMatch(/ghp_|FAKE/)
    expect(out).toMatch(/…\[truncated \d+ chars\]$/)
  })
})

describe('scrub(): overlapping exact values', () => {
  it('a secret that is a prefix of a longer one does not leave the longer one\'s tail', () => {
    expect(scrub('x abcdefgh12345678 y', undefined, { A_TOKEN: 'abcdefgh', B_SECRET: 'abcdefgh12345678' })).toBe('x [redacted] y')
  })
})

describe('scrub(): must not mangle', () => {
  it.each(MUST_NOT_MANGLE)('%s', (input) => {
    expect(scrub(input)).toBe(input)
  })
})

describe('scrub(): cost stays bounded', () => {
  for (const size of [100_000, 1_000_000]) {
    it.each(Object.entries(FAMILIES))(`%s x ${size} chars`, (_name, unit) => {
      const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size)
      const t = performance.now()
      scrub(text)
      expect(performance.now() - t).toBeLessThan(250)
    })
  }
})

describe('scrubError(): total work stays bounded', () => {
  const time = (fn: () => unknown) => { const t = performance.now(); fn(); return performance.now() - t }

  it('a Cookie header with 1400 parts', () => {
    const cookie = Array.from({ length: 1400 }, (_, i) => `${i.toString(36)}=aaaaaaab`).join(';')
    expect(time(() => scrub('a'.repeat(8192), { headers: { cookie } } as any))).toBeLessThan(250)
  })

  it('a nested 50x50x50 array of strings', () => {
    const tree = Array.from({ length: 50 }, () => Array.from({ length: 50 }, () => Array(50).fill('x')))
    expect(time(() => scrubError(tree))).toBeLessThan(250)
  })

  it('shared references five levels deep', () => {
    let leaf: unknown = 'x'
    for (let i = 0; i < 5; i++) leaf = Array(50).fill(leaf)
    expect(time(() => scrubError(leaf))).toBeLessThan(250)
  })

  it('an error object with many long string fields', () => {
    const err = Object.assign(new Error('m'), Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, 'keykeykey-'.repeat(10_000)])))
    expect(time(() => scrubError(err))).toBeLessThan(250)
  })
})
