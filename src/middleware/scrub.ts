import type { Request } from 'express'
import { isUtf8 } from 'node:buffer'
import { withoutUserinfo, hasRawCredential, behindCredential } from '../utils/repo-key.js'

const REDACTED = '[redacted]'
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|_PAT$/i

/** Values that must never reach a log line: this request's credentials and secret env values. */
function secretsFor(req?: Request, env: Record<string, string | undefined> = {}): string[] {
  const out: string[] = []
  const auth = req?.headers?.authorization
  if (typeof auth === 'string') {
    const token = auth.replace(/^\S+\s+/, '')
    if (token) out.push(token)
  }
  const cookie = req?.headers?.cookie
  if (typeof cookie === 'string') {
    for (const part of cookie.split(';')) {
      const value = part.slice(part.indexOf('=') + 1).trim()
      if (value) out.push(value)
    }
  }
  for (const source of [process.env, env]) {
    for (const [key, value] of Object.entries(source)) {
      if (value && SECRET_ENV.test(key)) out.push(value)
    }
  }
  // shortcut: values under 8 chars are not scrubbed (too many false hits); fine for real tokens.
  // Longest first, so a secret that is a prefix of another cannot leave the other's tail.
  // At most MAX_SECRETS values, so a header with many cookie parts cannot make scrubbing slow.
  return [...new Set(out.filter(v => v.length >= 8))].sort((a, b) => b.length - a.length).slice(0, MAX_SECRETS)
}

// Limits that keep scrubbing cheap whatever a caller sends.
export const MAX_SCRUB_CHARS = 8192
const MAX_WIDTH = 50
const MAX_DEPTH = 4
const MAX_SECRETS = 64
// Total strings one scrubError() call scrubs; shared or huge structures cannot multiply the work.
const MAX_STRINGS = 500
const MAX_TOTAL_CHARS = 65_536

const SECRET_WORD = /key|token|secret|password|passwd|pat|credential/i
// Names that hold a secret word but name no secret. A name is split into parts
// at `_`, `-` and camelCase; a part that is exactly one of BENIGN_PART is dropped,
// the rest is rejoined and tested as before (`monkey_api_key`, `daemonKey`, `githubPatHash`
// stay secret). A whole name in COUNT_NAME (separators dropped, any case) is a
// token count, not a token. Exact matches only: no part of a longer word is cut.
const BENIGN_PART = new Set(['monkey', 'donkey', 'turkey', 'jockey', 'hockey', 'whiskey',
  'keyboard', 'keyword', 'keystroke', 'path', 'pathname', 'patch', 'pattern'])
const COUNT_NAME = new Set(['maxtokens', 'inputtokens', 'outputtokens', 'totaltokens', 'prompttokens',
  'completiontokens', 'usedtokens', 'tokensused', 'tokensin', 'tokensout', 'tokenscount', 'tokenstotal'])

function secretName(name: string): boolean {
  if (!SECRET_WORD.test(name)) return false
  if (COUNT_NAME.has(name.replace(/[_-]/g, '').toLowerCase())) return false
  // Rejoined, so a secret word split by camelCase (`passWord`) still counts.
  return SECRET_WORD.test(name.split(/[_-]+|(?<=[a-z0-9])(?=[A-Z])/).filter(p => !BENIGN_PART.has(p.toLowerCase())).join(''))
}

// `name<sep>value`: name `[\w-]{1,64}`, separator `\\{0,8}["']?[ \t]{0,8}[:=][ \t]{0,8}\\{0,8}["']?`,
// then 4 value chars `[^\s"'\\,;&}]`. `\\{0,8}` before each quote: the pair may sit inside an
// escaped JSON string (\", \\\", ...). Found from each `:` or `=` (nextPair), not by a regex
// that tries a 64-char name at every start position.
// Only the first 4 value chars are matched; a secret value is extended to the end
// of its run by hand, so a skipped value is never scanned twice.
// [\w-] and [^\s"'\\,;&}] by char code (a regex test per char is slow on long runs).
const isNameChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45
const VALUE_STOP = /[\s"'\\,;&}]/
const isValueChar = (text: string, i: number) => {
  const c = text.charCodeAt(i)
  if (c > 32 && c < 127) return c !== 34 && c !== 39 && c !== 92 && c !== 44 && c !== 59 && c !== 38 && c !== 125
  return !VALUE_STOP.test(text[i])
}
// What ends a token-like run, for the cut below.
const RUN_END = /[\s"'\\,;&}]/

// === What an answer keeps that a log line does not ===
// A log may hide too much; an answer is read by people and clients, so text that
// only looks like a secret stays. These are used by scrubAnswer() only.

// Plain words: `string`, `your-key-here`, `{item.id}`, `process.env.SECRET_KEY`, `<token>`.
// Each part between `.`, `_` and `-` is at most 15 ASCII letters in one case (or with a first
// capital): no digit, no mixed case, no long run, as a made-up secret has. Around the words
// only the few signs code and docs put there (brackets, `$`, a backtick, a closing dot or colon).
// shortcut: a secret that is itself plain words (`password=hunter`, `Bearer opensesame`) is
// kept in free text; under a secret-named JSON key it is still hidden.
const WORD = '(?:[A-Z][a-z]{0,14}|[a-z]{1,15}|[A-Z]{1,15})'
const NUMBER = '[0-9]{1,12}'
const wrapped = (part: string) => new RegExp(`^[<{(\\[$\`]{0,2}${part}(?:[._-]${part})*[>)\\].:\`]{0,3}$`)
const PLAIN_WORDS = wrapped(WORD)
// `KeyError: 'repo_name'`, `KeyError: 'api_hl_overview_1'`: an error class in front of its
// message, not a key. Kept when the message is plain words and numbers.
const ERROR_NAME = /(?:Error|Exception)$/
const WORDS_AND_NUMBERS = wrapped(`(?:${WORD}|${NUMBER})`)
// A value longer than this is never kept, so a long run of kept pairs is not read again per pair.
const MAX_KEPT_VALUE = 256
// An `sk-` name that is a repo name, not a key (`sk-learn-pipeline-1797692000`, `sk-api-v2`):
// each part is a word not all in capitals, a number, or a letter and a digit or two;
// digits in one part only.
const SK_NAME = new RegExp(`^sk(?:[-_](?:[A-Z][a-z]{1,14}|[a-z]{1,15}|${NUMBER}|[a-z][0-9]{1,2}))+$`)
const skName = (token: string) => SK_NAME.test(token) && (token.match(/[0-9]+/g)?.length ?? 0) <= 1

const isBlank = (c: string | undefined) => c === ' ' || c === '\t'
const isQuote = (c: string | undefined) => c === '"' || c === "'"

/**
 * The first `name<sep>value` pair whose name starts at `from` or later, as the regex
 * /([\w-]{1,64})(\\{0,8}["']?[ \t]{0,8}[:=][ \t]{0,8}\\{0,8}["']?)[^\s"'\\,;&}]{4}/ run from
 * `from` finds it. The pieces of a separator use disjoint characters, so each `:`/`=` has
 * at most one way to match: blanks, a quote and backslashes before it, the name before
 * those (its last 64 chars, not before `from`), blanks, backslashes and a quote after it.
 * A later mark's name starts after an earlier mark, so the first mark that matches is
 * the leftmost match. Each mark costs at most 17 + 64 + 17 + 4 steps.
 */
function nextPair(text: string, from: number): { index: number; name: string; sep: string } | null {
  for (let mark = from; mark < text.length; mark++) {
    const c = text.charCodeAt(mark)
    if (c !== 58 && c !== 61) continue // ':' '='
    let k = mark, n = 0
    while (n <= 8 && isBlank(text[k - 1])) { k--; n++ }
    if (n > 8) continue
    if (isQuote(text[k - 1])) k--
    n = 0
    while (n <= 8 && text[k - 1] === '\\') { k--; n++ }
    if (n > 8) continue
    const nameEnd = k
    while (k > from && nameEnd - k < 64 && isNameChar(text.charCodeAt(k - 1))) k--
    if (k === nameEnd) continue
    let e = mark + 1
    n = 0
    while (n < 8 && isBlank(text[e])) { e++; n++ }
    n = 0
    while (n < 8 && text[e] === '\\') { e++; n++ }
    if (isQuote(text[e])) e++
    let v = 0
    while (v < 4 && e + v < text.length && isValueChar(text, e + v)) v++
    if (v < 4) continue
    return { index: k, name: text.slice(k, nameEnd), sep: text.slice(nameEnd, e) }
  }
  return null
}

/**
 * Hide the value of every secret-named pair. A non-secret pair (`message=…`, `url=…`)
 * is skipped by its name and separator only, so the scan goes on inside its value and
 * still finds `token=x` there. A secret value is hidden to the end of its run.
 */
const keptInAnswer = (name: string, value: string) =>
  value.length <= MAX_KEPT_VALUE && (PLAIN_WORDS.test(value) || (ERROR_NAME.test(name) && WORDS_AND_NUMBERS.test(value)))

export function scrubPairs(text: string, inAnswer = false): string {
  let out = ''
  let last = 0
  for (let m = nextPair(text, 0); m; ) {
    const { index, name, sep } = m
    const start = index + name.length + sep.length
    let end = start
    if (secretName(name)) {
      while (end < text.length && !RUN_END.test(text[end])) end++
      if (inAnswer && keptInAnswer(name, text.slice(start, end))) end = start
    }
    if (end > start) {
      out += text.slice(last, index) + name + sep + REDACTED
      last = end
    }
    m = nextPair(text, end)
  }
  return out + text.slice(last)
}

/** Cut to MAX_SCRUB_CHARS, also dropping a token-like run cut in half (up to 256 chars). */
function cut(text: string): string {
  if (text.length <= MAX_SCRUB_CHARS) return text
  let end = MAX_SCRUB_CHARS
  const floor = end - 256
  if (!RUN_END.test(text[end] ?? ' ')) {
    while (end > floor && !RUN_END.test(text[end - 1])) end--
  }
  return `${text.slice(0, end)}…[truncated ${text.length - end} chars]`
}

/**
 * Remove secrets from text bound for a log, best-effort: this request's credentials,
 * secret-named values in process.env and in `env` (e.g. the worker .env), URL userinfo,
 * and anything shaped like `Bearer x`, `token=x`, `"api_key": "x"`. Text past
 * MAX_SCRUB_CHARS is cut off (with a marker) before scrubbing.
 */
export function scrub(text: string, req?: Request, env?: Record<string, string | undefined>): string {
  return scrubWith(text, secretsFor(req, env))
}

// userinfo with or without a password (`//user:pw@`, `//token@`), up to the
// last '@' before the host (a password may hold '@'); one run per `//`, linear.
const USERINFO = /\/\/[^\s/]+@/g
// In an answer `//git@` stays: the user name of an ssh remote, with no password.
const hideUserinfo = (text: string) => text.replace(USERINFO, m => m === '//git@' ? m : `//${REDACTED}@`)

/**
 * The rule. `inAnswer` (scrubAnswer() only) keeps what merely looks like a secret:
 * `//git@`, `Basic authentication`, `KeyError: 'x'`, `API_KEY=your-key-here`, and an
 * `sk-` name made of small words and numbers (`sk-learn-pipeline`).
 */
function scrubWith(text: string, secrets: string[], inAnswer = false): string {
  let out = cut(text)
  for (const secret of secrets) out = out.split(secret).join(REDACTED)
  out = (inAnswer ? hideUserinfo(out) : out.replace(USERINFO, `//${REDACTED}@`))
    .replace(/\b(Bearer|Basic)([ \t]{1,8})([A-Za-z0-9._~+/=-]{8,})/gi, (m, scheme, _blanks, value) =>
      inAnswer && PLAIN_WORDS.test(value) ? m : `${scheme} ${REDACTED}`)
  return scrubPairs(out, inAnswer)
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,}|ASIA[A-Z0-9]{12,})/g, m =>
      inAnswer && skName(m) ? m : REDACTED)
}

/**
 * A log-safe copy of an error (or any value logged as one): every string in it,
 * including message, stack and the cause chain, goes through scrub().
 * The base logger runs this on every `err`, `error` and `detail` field.
 * At most MAX_DEPTH levels, MAX_WIDTH keys or items per level and MAX_STRINGS strings (and
 * MAX_TOTAL_CHARS characters) in total are kept; the secret list is built once per call.
 * A body-parser error's `body` (the raw request body) is never logged.
 */
/**
 * `clean(text)`, then decoded per %XX run and cleaned again until it stops
 * changing (at most 3 rounds): a token encoded up to 3 times is caught, and a
 * password's encoded '/' or '@' is scrubbed before decoding can split it. A
 * broken sequence ('%zz', a lone '%') does not stop the decode. The text comes
 * back as it was when nothing in it was scrubbed. For log text only.
 */
export function scrubDecoded(text: string, clean: (s: string) => string): string {
  let out = clean(text), plain = text
  for (let i = 0; i < 3; i++) {
    const decoded = decodeRuns(out)
    const next = clean(decoded)
    // Nothing scrubbed so far: the two texts are one, decoded once.
    plain = plain === out ? decoded : decodeRuns(plain)
    if (next === out) break
    out = next
  }
  return out === plain ? text : out
}

/** The value of the hex digit at `i`, or -1 when none is there. By char code, as isNameChar. */
function hexAt(s: string, i: number): number {
  const c = s.charCodeAt(i)
  if (c >= 48 && c <= 57) return c - 48 // '0'-'9'
  const lower = c | 32
  return lower >= 97 && lower <= 102 ? lower - 87 : -1 // 'a'-'f', 'A'-'F'
}
/** The byte `%XX` at `i` stands for, or a negative number when no `%XX` is there. */
const byteAt = (s: string, i: number) => s.charCodeAt(i) === 37 ? hexAt(s, i + 1) << 4 | hexAt(s, i + 2) : -1

// The smallest code point a sequence of 1, 2, 3 and 4 bytes may encode (a lower one is overlong).
const UTF8_MIN = [0, 0x80, 0x800, 0x10000]

/**
 * The `%XX` run s[from, to) as the text its bytes are in UTF-8, or null when they are
 * not well-formed UTF-8: a wrong or missing byte, an overlong form, a surrogate, a
 * code point past U+10FFFF. What decodeURIComponent takes and gives, with no throw.
 */
function utf8Run(s: string, from: number, to: number): string | null {
  let out = ''
  for (let i = from; i < to;) {
    const lead = byteAt(s, i)
    i += 3
    if (lead < 0x80) { out += String.fromCharCode(lead); continue }
    const more = lead < 0xc2 ? 0 : lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : lead < 0xf5 ? 3 : 0
    if (more === 0 || i + 3 * more > to) return null
    let code = lead & (0x3f >> more)
    for (const end = i + 3 * more; i < end; i += 3) {
      const next = byteAt(s, i)
      if ((next & 0xc0) !== 0x80) return null
      code = code << 6 | (next & 0x3f)
    }
    if (code < UTF8_MIN[more] || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return null
    out += String.fromCodePoint(code)
  }
  return out
}

/**
 * The `%XX` run s[from, to), which is not UTF-8 (e.g. '%ff%40'), with its ASCII bytes
 * decoded and the others left as they are; null when it has no ASCII byte.
 */
function asciiRun(s: string, from: number, to: number): string | null {
  let out = '', last = from
  for (let i = from; i < to; i += 3) {
    const byte = byteAt(s, i)
    if (byte >= 0x80) continue
    out += s.slice(last, i) + String.fromCharCode(byte)
    last = i + 3
  }
  return last === from ? null : out + s.slice(last, to)
}

/**
 * `s` with every `%XX` run decoded: as UTF-8 when the whole run is that, else its
 * ASCII bytes only. One pass and no throw, so megabytes of `%XX` text that does not
 * decode cost no more than any other text; a string with nothing to decode comes
 * back as it is.
 */
export function decodeRuns(s: string): string {
  let out = '', last = 0
  for (let i = s.indexOf('%'); i >= 0; i = s.indexOf('%', i)) {
    let end = i
    while (byteAt(s, end) >= 0) end += 3
    if (end === i) { i++; continue }
    const decoded = utf8Run(s, i, end) ?? asciiRun(s, i, end)
    if (decoded !== null) {
      out += s.slice(last, i) + decoded
      last = end
    }
    i = end
  }
  return last === 0 ? s : out + s.slice(last)
}

export function scrubError(err: unknown, req?: Request): unknown {
  return walk(err, { secrets: secretsFor(req), left: MAX_STRINGS, chars: MAX_TOTAL_CHARS }, 0)
}

function walk(err: unknown, ctx: { secrets: string[]; left: number; chars: number }, depth: number): unknown {
  if (typeof err === 'string') {
    if (ctx.left <= 0 || ctx.chars <= 0) return '[truncated]'
    ctx.left--
    ctx.chars -= Math.min(err.length, MAX_SCRUB_CHARS)
    // Log text: a token in an encoded path (a URIError for a bad param) is caught decoded.
    return scrubDecoded(err, t => scrubWith(t, ctx.secrets))
  }
  if (err === null || typeof err !== 'object') return err
  if (depth > MAX_DEPTH || ctx.left <= 0) return '[truncated]'
  if (Array.isArray(err)) {
    const items = err.slice(0, MAX_WIDTH).map(v => walk(v, ctx, depth + 1))
    if (err.length > MAX_WIDTH) items.push(`[truncated ${err.length - MAX_WIDTH} items]`)
    return items
  }
  const out: Record<string, unknown> = {}
  if (err instanceof Error) {
    out.type = err.name
    out.message = walk(err.message ?? '', ctx, depth)
    if (err.stack) out.stack = walk(err.stack, ctx, depth)
  }
  const isBodyParserError = err instanceof Error && typeof (err as any).type === 'string' && 'body' in err
  const entries = Object.entries(err).filter(([key]) => !(isBodyParserError && key === 'body'))
  for (const [key, value] of entries.slice(0, MAX_WIDTH)) {
    if (key === 'type' && 'type' in out) out.bodyType = walk(value, ctx, depth + 1)
    else out[key] = walk(value, ctx, depth + 1)
  }
  if (entries.length > MAX_WIDTH) out.truncated = `${entries.length - MAX_WIDTH} more keys`
  if (err instanceof Error && err.cause !== undefined) out.cause = walk(err.cause, ctx, depth + 1)
  return out
}

// === Answers that carry Temporal payloads ===

// A whole string in base64 as Temporal's HTTP API (protojson) sends bytes, or URL-safe.
const BASE64 = /^(?:[A-Za-z0-9+/]+|[A-Za-z0-9_-]+)={0,2}$/
// A base64 run inside other text, 12 chars (9 bytes) or more: the shortest URL with a
// password (`//u:p@h`) and the shortest secret pair (`pat=abcd`) fit in 9 bytes.
const MIN_RUN = 12
// `{12}` then `*`, not `{12,}`: V8 runs out of regex stack on a counted run of 7 MB.
const BASE64_RUN = /[A-Za-z0-9+/_-]{12}[A-Za-z0-9+/_-]*={0,2}/g
// Text a reader would take for text: no control chars but tab, CR, LF.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
// Levels of objects, arrays and decoded payloads kept in one answer; deeper is '[truncated]'.
const MAX_ANSWER_DEPTH = 64
// Strings and characters (decoded ones too) one answer scrubs; past either, a string is
// '[truncated]' and a base64 run not yet checked counts as a secret. This also bounds
// the decoding of base64 inside base64.
const MAX_ANSWER_STRINGS = 100_000
const MAX_ANSWER_CHARS = 8 * 1024 * 1024
// The second check of a payload whose values changed (its whole text and the other base64
// offsets) has a limit of its own, so it never makes the answer show less. It reads each
// payload several times, hence 5 times the size; past it, such a payload is '[redacted]'.
const RECHECK = 5
// Not cut past those limits: a string of the answer itself (not one out of a decoded payload) of
// at most SHORT_CHARS. The ids, times, types and names of a run's events are such, and a reader
// fails without them. Each is still checked, within SHORT_BUDGET of its own.
const SHORT_CHARS = 1024
// 32 times: text with `%20`, backslashes and paths is read in several forms and at 4 offsets.
const SHORT_BUDGET = { strings: 500, chars: 32 * SHORT_CHARS }
// The id a client opens, watches and stops a run by. Only URL userinfo is hidden in
// it: any other change (a repo named `sk-learn-pipeline` reads as a token) breaks the run's links.
// It is Temporal's own id only where Temporal puts one: in the answer's own object (or
// each item of a list answer), in an event's `details`, and under a `…Execution` key
// there (`workflowExecution`, `parentWorkflowExecution`). Anywhere else, and in every
// list below those, a `workflowId` key is the run's own data and gets the whole rule.
const ID_KEY = 'workflowId'
type IdScope = 'answer' | 'events' | 'own' | 'none'
function scopeUnder(scope: IdScope, key: string): IdScope {
  if (scope === 'answer' && key === 'events') return 'events'
  if (scope === 'events' && key === 'details') return 'own'
  if ((scope === 'answer' || scope === 'own') && key.endsWith('Execution')) return 'own'
  return 'none'
}
/** `ctx` for the second check of a payload that changed: it counts toward its own limit. */
const secondCheck = (ctx: AnswerCtx): AnswerCtx => ({ ...ctx, left: ctx.recheck })
/** `ctx` for a value one level down; what it changes is noted on `ctx` by `noteChange`. */
const scoped = (ctx: AnswerCtx, ids: IdScope): AnswerCtx => ids === ctx.ids ? ctx : { ...ctx, ids, changed: false }
const noteChange = (ctx: AnswerCtx, inner: AnswerCtx) => { if (inner.changed) ctx.changed = true }

// The fields that hold a repo URL in the runs of the API and the worker. They, and a URL that
// is a payload or list item by itself (the clone step's first argument), are read as one URL,
// so a password with a raw '/', space or tab is hidden too. USERINFO stops at those signs: in
// text it would eat normal words up to a later '@'.
// shortcut: a password whose start reads as a host (https://a.b/SECRET@host/o/r) stays, as in every answer (see hasRawCredential).
const URL_KEYS = new Set(['repo_url', 'repoUrl', 'repository_url', 'repository', 'url'])
const ONE_URL = /^[a-z][a-z0-9+.-]*:[/\\].*$/i

/**
 * `url` with its user and password hidden; the user of `//git@` is no secret and stays.
 * Runs on text the general rule has cleaned: the cut can take the name of a `token=x`
 * pair, and the rest of its value would then stay.
 */
function hideInRepoUrl(url: string, ctx: AnswerCtx): string {
  if (!url.includes('@')) return url
  const scheme = /^\s*[a-z][a-z0-9+.-]*:(?=[/\\])/i.exec(url)?.[0] ?? ''
  const bare = hasRawCredential(url) ? `${scheme}//${behindCredential(url)}` : withoutUserinfo(url)
  if (bare === url || bare === url.replace('//git@', '//')) return url
  const shown = bare.replace('//', `//${REDACTED}@`)
  if (shown !== url) ctx.changed = true
  return shown
}

/** `value`, already cleaned by the general rule, with the user and password of its repo URLs hidden. */
function hideRepoUrls(value: unknown, ctx: AnswerCtx, key = ''): unknown {
  if (typeof value === 'string') return URL_KEYS.has(key) || (key === '' && ONE_URL.test(value.trim())) ? hideInRepoUrl(value, ctx) : value
  if (value === null || typeof value !== 'object' || isRawJSON(value)) return value
  if (Array.isArray(value)) return value.map(v => hideRepoUrls(v, ctx))
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideRepoUrls(v, ctx, k)]))
}

// A number JavaScript would write in another way (9007199254740993, 1.0) is kept as the text it was.
// Node has both parts since 21; the types of TypeScript 5.9 have neither.
type RawNumber = { rawJSON: string }
const { rawJSON, isRawJSON } = JSON as unknown as { rawJSON: (text: string) => RawNumber; isRawJSON: (v: unknown) => v is RawNumber }
const keepDigits = (_key: string, v: unknown, context?: { source: string }) =>
  typeof v === 'number' && context && String(v) !== context.source ? rawJSON(context.source) : v
/** The value of a JSON text, or undefined when it is none. */
function parseJson(text: string): unknown {
  try { return JSON.parse(text, keepDigits) } catch { /* no JSON, or nested too deep for the callback */ }
  // Nesting of thousands of levels: answerValue cuts it, so its numbers do not matter.
  try { return JSON.parse(text) } catch { return undefined }
}

type Budget = { strings: number; chars: number }

interface AnswerCtx {
  clean: (s: string) => string
  secrets: string[]
  window: number
  changed: boolean
  /** Where a `workflowId` key is Temporal's own id (see ID_KEY). */
  ids: IdScope
  /** True for text decoded from base64. */
  decoded: boolean
  left: Budget
  /** What `left` is for the second check of a payload that changed (see RECHECK). */
  recheck: Budget
  seen: Map<string, { out: string; changed: boolean }>
}

/**
 * A copy of `value` (a JSON answer built from Temporal data) where the scrub() rule
 * hides secrets also in forms a reader can decode:
 * - every string and key gets the rule, also its JSON-unescaped form (`\/`, `@`);
 * - a field that holds a repo URL (URL_KEYS), and a URL that is a payload by itself, is
 *   hidden up to the last '@' of its user part, also when the password holds a raw '/';
 * - a string that is wholly base64 (a payload's `data`, metadata, memo, header, search
 *   attribute, failure details) is decoded; the decoded text, or each string and key of
 *   it when it is JSON, gets this same treatment; a payload that changed is encoded
 *   again in its own alphabet, so readers that decode it still can;
 * - a string of base64 with blanks or line breaks (MIME) is checked without them;
 * - a base64 run of 12 chars or more inside other text (also after %-decoding and JSON
 *   unescaping, and at each of the 4 offsets) is decoded and checked; a string with a
 *   secret in such a run, or in MIME base64, is '[redacted]' as a whole;
 * - a number whose digits the rule hides, and any value but true/false/null under a
 *   secret-named key (`token`, `password`, ...), is '[redacted]', as scrub() hides
 *   `"token": "x"` in plain text.
 * A string longer than MAX_SCRUB_CHARS comes back whole when nothing in it is hidden,
 * else as scrub() gives it (masked, cut). Values nested deeper than MAX_ANSWER_DEPTH,
 * and strings past MAX_ANSWER_STRINGS or MAX_ANSWER_CHARS, are '[truncated]' (short strings
 * outside a decoded payload are not, see SHORT_CHARS).
 */
export function scrubAnswer<T>(value: T, req?: Request): T {
  const secrets = secretsFor(req)
  const window = MAX_SCRUB_CHARS - Math.max(MAX_SCRUB_CHARS / 2, secrets[0]?.length ?? 0)
  const ctx: AnswerCtx = {
    clean: t => scrubDecoded(t, s => scrubWith(s, secrets, true)),
    secrets,
    window: Math.max(window, 1024),
    changed: false,
    ids: 'answer',
    decoded: false,
    left: { strings: MAX_ANSWER_STRINGS, chars: MAX_ANSWER_CHARS },
    recheck: { strings: RECHECK * MAX_ANSWER_STRINGS, chars: RECHECK * MAX_ANSWER_CHARS },
    seen: new Map(),
  }
  return hideRepoUrls(answerValue(value, ctx, 0), ctx) as T
}

function answerValue(value: unknown, ctx: AnswerCtx, depth: number): unknown {
  if (typeof value === 'string') return answerString(value, ctx, depth)
  if (typeof value === 'number' || isRawJSON(value)) {
    const digits = String(typeof value === 'number' ? value : Number(value.rawJSON))
    // Through answerString, so numbers share its memo and its budget.
    if (answerString(digits, ctx, depth) === digits) return value
    ctx.changed = true
    return REDACTED
  }
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_ANSWER_DEPTH) { ctx.changed = true; return '[truncated]' }
  if (Array.isArray(value)) {
    const inner = scoped(ctx, ctx.ids === 'answer' || ctx.ids === 'events' ? ctx.ids : 'none')
    const items = value.map(v => answerValue(v, inner, depth + 1))
    noteChange(ctx, inner)
    return items
  }
  // Entries, not assignments: assigning a `__proto__` key sets the prototype and drops the key.
  const out: [string, unknown][] = []
  for (const [key, v] of Object.entries(value)) {
    const name = answerString(key, ctx, depth)
    if (key === ID_KEY && typeof v === 'string' && (ctx.ids === 'answer' || ctx.ids === 'own')) {
      const id = hideUserinfo(v)
      out.push([name, id])
      if (id !== v) ctx.changed = true
    } else if (secretName(key) && v !== REDACTED && v !== null && typeof v !== 'boolean' && v !== '') {
      out.push([name, REDACTED])
      ctx.changed = true
    } else {
      const inner = scoped(ctx, scopeUnder(ctx.ids, key))
      out.push([name, answerValue(v, inner, depth + 1)])
      noteChange(ctx, inner)
    }
  }
  return Object.fromEntries(out)
}

/**
 * The rule, for a string of any length: scrub() cuts text at MAX_SCRUB_CHARS, so a
 * longer string is checked whole for userinfo and secret values, and in windows of
 * that size (each overlapping the next by half, or by the longest secret value) for
 * the other shapes. A long string with nothing to hide comes back whole; one with
 * something comes back as scrub() gives it (masked, and cut).
 */
function cleanAll(s: string, ctx: AnswerCtx): string {
  if (s.length <= MAX_SCRUB_CHARS) return ctx.clean(s)
  // scrub() would cut it, and a cut can land inside a long password: hidden whole.
  if (hideUserinfo(s) !== s || ctx.secrets.some(secret => s.includes(secret))) return REDACTED
  for (let i = 0; i < s.length; i += ctx.window) {
    const part = s.slice(i, i + MAX_SCRUB_CHARS)
    if (ctx.clean(part) !== part) return REDACTED
  }
  return s
}

function answerString(s: string, ctx: AnswerCtx, depth: number): string {
  const known = s.length <= 256 ? ctx.seen.get(s) : undefined
  if (known) { if (known.changed) ctx.changed = true; return known.out }
  const isShort = !ctx.decoded && s.length <= SHORT_CHARS
  const nearLimit = [ctx.left, ctx.recheck].some(b => b.strings < SHORT_BUDGET.strings || b.chars < SHORT_BUDGET.chars)
  const own = isShort && nearLimit
  const left = own ? { ...SHORT_BUDGET } : ctx.left
  const recheck = own ? left : ctx.recheck
  if (--left.strings < 0 || (left.chars -= s.length) < 0) { ctx.changed = true; return '[truncated]' }
  const inner: AnswerCtx = { ...ctx, left, recheck, changed: false }
  let out: string
  if (s.length >= 4 && s.length % 4 !== 1 && BASE64.test(s)) out = wholeBase64(s, inner, depth)
  else if (/\s/.test(s) && /^[A-Za-z0-9+/_=\s-]+$/.test(s)) {
    // Base64 with line breaks or blanks (MIME): its bytes are checked without them, hidden whole.
    // The text rule is not run on the joined text: a sentence of words and dashes is no token.
    // shortcut: a token or known secret cut in two by a blank is not looked for (as on main): no
    // rule told `sk-e2e 3f220296-…` from a cut key; upgrade if such a cut is seen in real data.
    const compact = s.replace(/\s+/g, '')
    out = compact.length % 4 !== 1 && BASE64.test(compact) && wholeBase64(compact, inner, depth, false) !== compact ? REDACTED : plainText(s, inner, depth)
    if (out === REDACTED) inner.changed = true
  } else out = plainText(s, inner, depth)
  if (inner.changed) ctx.changed = true
  // Not when the limit was reached: `out` may be hidden for that alone.
  if (s.length <= 256 && [left, recheck].every(b => b.chars >= 0 && b.strings >= 0) && ctx.seen.size < 10_000) ctx.seen.set(s, { out, changed: inner.changed })
  return out
}

const decodeAt = (run: string, offset: number) => Buffer.from(run.slice(offset), /[-_]/.test(run) ? 'base64url' : 'base64')
const asText = (bytes: Buffer) => isUtf8(bytes) ? bytes.toString('utf8') : bytes.toString('latin1')

/** A string that is wholly base64: masked inside and encoded again, or '[redacted]'. */
function wholeBase64(s: string, ctx: AnswerCtx, depth: number, textRule = true): string {
  const plain = textRule ? cleanAll(s, ctx) : s
  const bytes = decodeAt(s, 0)
  const utf8 = isUtf8(bytes)
  const inner: AnswerCtx = { ...ctx, changed: false, ids: 'none', decoded: true }
  const masked = answerText(bytes.toString(utf8 ? 'utf8' : 'latin1'), inner, depth + 1)
  // A secret in the base64 text itself, or in its bytes at another offset (a string with a
  // char in front): what is left of it may still decode, so it is hidden whole.
  if (plain !== s || offsetHit(s, inner.changed ? secondCheck(ctx) : ctx, depth)) { ctx.changed = true; return REDACTED }
  if (!inner.changed) return s
  ctx.changed = true
  let encoded = Buffer.from(masked, utf8 ? 'utf8' : 'latin1').toString('base64')
  if (/[-_]/.test(s)) encoded = encoded.replace(/\+/g, '-').replace(/\//g, '_')
  // Unpadded only when the input shows it is: a length no padded base64 has, or URL-safe.
  if (!s.endsWith('=') && (s.length % 4 !== 0 || /[-_]/.test(s))) encoded = encoded.replace(/=+$/, '')
  return encoded
}

function offsetHit(run: string, ctx: AnswerCtx, depth: number): boolean {
  if (run.length < MIN_RUN) return false
  for (let k = 1; k < 4; k++) if (bytesHit(decodeAt(run, k), ctx, depth)) return true
  return false
}

/** Decoded bytes hold something the rule hides: as text (recursively) when they read as text, else byte for byte. */
function bytesHit(bytes: Buffer, ctx: AnswerCtx, depth: number): boolean {
  if (bytes.length < 6) return false
  if ((ctx.left.chars -= bytes.length) < 0) return true
  const inner: AnswerCtx = { ...ctx, changed: false, ids: 'none', decoded: true }
  const text = asText(bytes)
  if (isUtf8(bytes) && !CONTROL.test(text)) answerText(text, inner, depth + 1)
  else plainText(text, inner, depth + 1)
  return inner.changed
}

/** JSON string escapes undone (`\/`, `\"`, `\\`, `\uXXXX`), so `https:\/\/u:p@h` reads as a URL. */
function unescapeJson(s: string): string {
  return s.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_m, hex, c) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[c] ?? c)
}

/** Text that is not wholly base64. */
function plainText(s: string, ctx: AnswerCtx, depth: number): string {
  // Base64 runs, also after %-decoding and JSON unescaping, at every offset.
  const views = new Set([s])
  if (s.includes('%')) views.add(decodeRuns(s))
  for (const v of [...views]) if (v.includes('\\')) views.add(unescapeJson(v))
  for (const view of views) {
    for (const run of view.match(BASE64_RUN) ?? []) {
      if (bytesHit(decodeAt(run, 0), ctx, depth) || offsetHit(run, ctx, depth)) { ctx.changed = true; return REDACTED }
    }
  }
  let out = cleanAll(s, ctx)
  // The rule %-decodes by itself; an escape (also one under %-encoding) is undone here.
  for (const v of views) {
    if (out !== s || v === s) continue
    const masked = cleanAll(v, ctx)
    if (masked !== v) out = masked
  }
  if (out !== s) ctx.changed = true
  return out
}

/** Decoded payload text: JSON gets the rule per string and key (and stays JSON), other text as a whole. */
function answerText(text: string, ctx: AnswerCtx, depth: number): string {
  const body = text.replace(/^\uFEFF/, '')
  if (/^\s*[[{"]/.test(body)) {
    const parsed = parseJson(body)
    if (parsed !== undefined) {
      const inner: AnswerCtx = { ...ctx, changed: false }
      const out = answerValue(parsed, inner, depth)
      // A blank behind each string, so that `"https://h","by":"jo@corp.com"` is not read as one URL.
      // Not behind an escaped quote: that one is inside a string, maybe inside a password.
      const shown = inner.changed ? JSON.stringify(out).replace(/(?<!\\)"(?=[,:}\]])/g, '" ') : body
      // What the values do not show (a number past 2^53, a duplicate key, a name and its
      // secret with a line break between them) is checked on the text itself.
      const whole = inner.changed ? secondCheck(inner) : inner
      let masked = plainText(shown, whole, depth)
      noteChange(inner, whole)
      // Once more with each `\r\n` read as `\n`: the rule finds a secret behind one escape
      // (`PASSWORD=\nx`), not behind two. After the first read, so that hides no less than before.
      const unix = masked.replace(/(?<!\\)\\r(?=\\n)/g, '')
      const again = unix === masked ? unix : cleanAll(unix, inner)
      if (again !== unix) {
        // The rule took the `n` of `\n` with the secret; put back, the payload is still JSON.
        masked = again.replace(/(?<!\\)\\(?=\[redacted\])/g, '\\n')
        inner.changed = true
      }
      // The repo URLs come last: the cut can take the name of a secret that stays behind it.
      const url: AnswerCtx = { ...ctx, changed: false }
      const values = masked === shown ? out : parseJson(masked)
      const cut = hideRepoUrls(values ?? out, url)
      if (!inner.changed && !url.changed) return text
      ctx.changed = true
      // A mask can leave no JSON: then it is shown as it is, or hidden whole when a URL is to be cut in it.
      if (values === undefined) return url.changed ? REDACTED : masked
      return JSON.stringify(cut)
    }
  }
  return hideRepoUrls(answerString(text, ctx, depth), ctx) as string
}
