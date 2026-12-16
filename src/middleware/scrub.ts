import type { Request } from 'express'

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

// `name<sep>value`, every repeat in the name and separator bounded.
// `\\{0,8}` before each quote: the pair may sit inside an escaped JSON string (\", \\\", ...).
// Only the first 4 value chars are matched; a secret value is extended to the end
// of its run by hand, so a skipped value is never scanned twice.
const PAIR = /([\w-]{1,64})(\\{0,8}["']?[ \t]{0,8}[:=][ \t]{0,8}\\{0,8}["']?)[^\s"'\\,;&}]{4}/g
// What ends a token-like run, for the cut below.
const RUN_END = /[\s"'\\,;&}]/

/**
 * Hide the value of every secret-named pair. A non-secret pair (`message=…`, `url=…`)
 * is skipped by its name and separator only, so the scan goes on inside its value and
 * still finds `token=x` there. A secret value is hidden to the end of its run.
 * Linear: each start position costs at most the 64-char name plus the separator.
 */
function scrubPairs(text: string): string {
  let out = ''
  let last = 0
  PAIR.lastIndex = 0
  for (let m = PAIR.exec(text); m; m = PAIR.exec(text)) {
    const [, name, sep] = m
    if (secretName(name)) {
      let end = m.index + name.length + sep.length
      while (end < text.length && !RUN_END.test(text[end])) end++
      out += text.slice(last, m.index) + name + sep + REDACTED
      last = end
      PAIR.lastIndex = end
    } else {
      PAIR.lastIndex = m.index + name.length + sep.length
    }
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

function scrubWith(text: string, secrets: string[]): string {
  let out = cut(text)
  for (const secret of secrets) out = out.split(secret).join(REDACTED)
  out = out
    // userinfo with or without a password (`//user:pw@`, `//token@`), up to the
    // last '@' before the host (a password may hold '@'); one run per `//`, linear.
    .replace(/\/\/[^\s/]+@/g, `//${REDACTED}@`)
    .replace(/\b(Bearer|Basic)[ \t]{1,8}[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`)
  return scrubPairs(out)
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,}|ASIA[A-Z0-9]{12,})/g, REDACTED)
}

/**
 * A log-safe copy of an error (or any value logged as one): every string in it,
 * including message, stack and the cause chain, goes through scrub().
 * The base logger runs this on every `err`, `error` and `detail` field.
 * At most MAX_DEPTH levels, MAX_WIDTH keys or items per level and MAX_STRINGS strings (and
 * MAX_TOTAL_CHARS characters) in total are kept; the secret list is built once per call.
 * A body-parser error's `body` (the raw request body) is never logged.
 */
// A run that is not valid UTF-8 (e.g. '%ff%40'): decode its ASCII bytes only.
const asciiOnly = (run: string) => run.replace(/%([0-7][0-9a-f])/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))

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
    const next = clean(decodeRuns(out))
    plain = decodeRuns(plain)
    if (next === out) break
    out = next
  }
  return out === plain ? text : out
}

function decodeRuns(s: string): string {
  return s.replace(/(?:%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run) } catch { return asciiOnly(run) } })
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
