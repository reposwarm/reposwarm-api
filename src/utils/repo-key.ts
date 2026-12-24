// Hosts where a leading "www." names the same repository.
const GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org', 'dev.azure.com'])

/**
 * One key per repository, whatever it was called: host and path, lower case,
 * NFC, with no scheme, user, port, query, repeated or trailing '/', '.git', or
 * a leading "www." on a known git host. Lower-casing the path and dropping the
 * port can join two repos that differ only that way; that costs a wrong 409,
 * never a second run. The run guard (one run per repository) only: docs are
 * shared by docKey, which keeps those apart.
 */
export function repoKey(url: string): string {
  url = trimmedUrl(url) // a run an older API started can have a blank behind a URL that does not parse
  let host = '', path = url
  try {
    const u = new URL(url)
    host = u.hostname
    path = u.pathname
  } catch { /* keep the raw text */ }
  return keyOf(host, path)
}

/** repoKey from a parsed host and a raw (still encoded) path. */
function keyOf(rawHost: string, rawPath: string): string {
  let host = rawHost.toLowerCase().replace(/\.$/, ''), path = rawPath
  if (host.startsWith('www.') && GIT_HOSTS.has(host.slice(4))) host = host.slice(4)
  // Azure DevOps' old host form: <org>.visualstudio.com[/DefaultCollection]/<path>
  // is dev.azure.com/<org>/<path>.
  const vs = /^([^.]+)\.visualstudio\.com$/.exec(host)
  if (vs) { host = 'dev.azure.com'; path = `/${vs[1]}${path.replace(/^\/+defaultcollection(?=\/|$)/i, '')}` }
  path = decodeURIComponentSafe(path).normalize('NFC').toLowerCase()
    .replace(/\/+/g, '/').replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '')
  return `${host}${path}`
}

function decodeURIComponentSafe(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

// Known git hosts that ignore case in owner and repo names.
const CASE_FREE_HOSTS = GIT_HOSTS

/**
 * THE rule for "same repository" wherever docs are shared across names (the
 * wiki): two URLs or key-shaped names stand for one repository only when
 * their docKey is equal. Unlike repoKey (the run guard, wider on purpose):
 * - a port other than 22, 80 and 443 is part of the repo (git.corp:8443 is
 *   not git.corp:9443 or git.corp). 22, 80 and 443 are the default ports of
 *   ssh, http and https; they are dropped whatever the scheme, so
 *   http://h:443, https://h:80 and ssh://h:22 are h (the scheme is not part
 *   of the key either), and the port a doc name writes reads back the same;
 * - path case is kept, except on hosts known to ignore it (GIT_HOSTS), where
 *   only ASCII is lower-cased;
 * - no Unicode case folding or normalization (U+212A KELVIN SIGN is not 'k').
 * Same-repo spellings still meet: scheme (http/https/ssh), userinfo, port
 * 22/80/443, host case, a trailing '.', "www." on a known host, '%'-escapes,
 * repeated or trailing '/', '.git', and the scp form.
 */
export function docKey(url: string): string {
  // The scp form (user@host:path, no scheme) is ssh to host:22 with that
  // path. Read here, so a row's scp URL (the write side: registry) and an scp
  // name (the read side: nameKey) get one key. git sends an scp path to ssh
  // as typed, so one holding '?', '#', '%', a '.' or '..' part, a space or a
  // control character (or such a host) is not given URL meaning (the URL
  // parser would drop or resolve it): it keeps the raw-text key (the text
  // as typed, no host).
  const scp = SCP.exec(url)
  if (scp && !SCP_LITERAL.test(`${scp[1]}:${scp[2]}`)) url = `ssh://${scp[1]}/${scp[2]}` // a leading '/' in path: docKeyOf folds the '//'
  try {
    // Only scheme://... text is read as a URL. The URL parser also reads
    // https:h/p or https:user@h:8443/p (no '//') as a host; git does not
    // (it is ssh to host 'https'), so such text keeps the raw-text key.
    if (!SCHEME_URL.test(url)) throw new Error('not scheme://')
    const u = new URL(url)
    // A non-special scheme (ssh://) leaves the host as typed (%-escaped, no
    // IDNA); read it as https does, the way nameKey reads a '~' name's host.
    let hostname = u.hostname
    try { hostname = new URL(`https://${u.hostname}/`).hostname } catch { /* keep it */ }
    return docKeyOf(hostname, u.port, u.pathname)
  } catch {
    // Not a URL git or the parser agree on: the text itself, as typed (no
    // decoding or folding, so two such texts meet only when they are equal),
    // after RAW_KEY: github.com/o/r with no scheme is a local path to git,
    // and must not meet https://github.com/o/r.
    return RAW_KEY + url
  }
}

// user@host:path with no scheme. git takes the text before the first ':' as
// the ssh host, so a ':' or '/' before the '@' is not this form: u:pw@h:p and
// https:user@h:8443/t/a go to ssh host 'u' / 'https', never to h.
const SCP = /^[^@/:\s]+@([^:/\s]+):(.+)$/
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i
/** The user of a name in the scp form (user@host:path, no scheme), or undefined for any other name. */
export const scpUser = (name: string): string | undefined => SCP.test(name) ? name.slice(0, name.indexOf('@')) : undefined
// Starts every raw-text key. A host never holds a space, so no key with a
// host (or a hostless '/path' key) starts with it.
const RAW_KEY = 'raw '
// host:path text an scp key must not read with URL rules.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const SCP_LITERAL = /[?#%\u0000-\u0020\u007f]|(^|[:/])\.\.?(\/|$)/

/**
 * docKey for a name (nameKey) and for the URL a key-shaped name goes with
 * (nameRuleError). The same as docKey, except for ssh-family text git does
 * not read the way the URL parser does. git %-decodes the whole ssh URL
 * (user, host and port too) before it splits it, then sends the path as
 * typed: ssh://github.com%2F@evil.com/o/r is host github.com, path
 * /@evil.com/o/r, and h%3A2222 is port 2222, while the parser drops that
 * userinfo and keeps that host. So ssh-family text with a '%', '\\' or a
 * non-ASCII character in the user or host part, a '[' or ']' in the user
 * part, a raw '?', '#', space or control character (the parser drops or
 * strips them), a '.' or '..' part, a '[' or ']' or a control character in the path
 * after %-decoding (the parser resolves the first; git does not decode
 * %00), or no host gets the raw-text key: such a name meets only the same
 * text.
 * Rows keep docKey for their own URL, so rows stored with such a URL open
 * the docs they opened before.
 * shortcut: such a row URL still shares the key of the path the parser reads; a stricter row key would take its old docs away.
 */
function nameDocKey(text: string): string {
  if (!SSH_URL.test(text)) return docKey(text)
  const rest = text.replace(SCHEME_URL, '')
  const slash = rest.indexOf('/')
  const authority = slash < 0 ? rest : rest.slice(0, slash)
  const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, '')
  // git reads '[' in the user part as the start of a bracketed host (ssh://[evil.com]@github.com is evil.com).
  const user = authority.slice(0, Math.max(authority.lastIndexOf('@'), 0))
  if (SSH_LITERAL.test(rest) || SSH_AUTHORITY_LITERAL.test(authority) || /[[\]]/.test(user) || !host ||
    (slash >= 0 && SSH_DECODED_PATH_LITERAL.test(decodeURIComponentSafe(rest.slice(slash))))) return RAW_KEY + text
  return docKey(text)
}
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const SSH_LITERAL = /[?#\u0000-\u0020\u007f]/
// In the user or host part: a '%' or '\\' (git decodes or keeps them), or any
// non-ASCII character (git sends the host as typed; the parser maps it to
// ASCII, so ssh://ｇｉｔｈｕｂ.com would read as github.com).
// In the %-decoded path: a '.' or '..' part, a control character (git keeps %00 as typed), or a
// '[' or ']' (git reads '@[' anywhere as a bracketed host: ssh://github.com/x@[evil.com]/o/r is evil.com).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const SSH_DECODED_PATH_LITERAL = /\/\.\.?(\/|$)|[[\]\u0000-\u001f\u007f]/
const SSH_AUTHORITY_LITERAL = /[%\\\u0080-\u{10ffff}]/u

// Dropped from the key whatever the scheme (see docKey). A '~' name has no
// scheme, so a scheme-free rule is the only one both sides can share.
const DEFAULT_PORTS = new Set(['', '22', '80', '443'])

/** docKey from a parsed host name, port (as the URL parser gives it) and raw (still encoded) path. */
function docKeyOf(hostname: string, rawPort: string, rawPath: string): string {
  const port = DEFAULT_PORTS.has(rawPort) ? '' : rawPort
  let host = hostname.toLowerCase().replace(/\.$/, ''), path = rawPath
  if (host.startsWith('www.') && GIT_HOSTS.has(host.slice(4))) host = host.slice(4)
  const vs = /^([^.]+)\.visualstudio\.com$/.exec(host)
  if (vs) { host = 'dev.azure.com'; path = `/${vs[1]}${path.replace(/^\/+defaultcollection(?=\/|$)/i, '')}` }
  path = decodeURIComponentSafe(path).replace(/\/+/g, '/').replace(/\/+$/, '')
  if (CASE_FREE_HOSTS.has(host)) path = path.replace(/[A-Z]+/g, c => c.toLowerCase())
  path = path.replace(/\.git$/, '').replace(/\/+$/, '')
  return `${host}${port ? `:${port}` : ''}${path}`
}

/**
 * An http(s) URL without the spaces, tabs and line breaks a paste leaves
 * around it: the worker takes no URL that starts with one, and its daily run
 * none that ends with one. The URL parser drops these too, so the URL reads
 * the same without them. Any other value comes back as it is, also a URL with
 * another kind of blank. With a no-break space or a BOM before it, text is no
 * URL to the parser, and withoutUserinfo cuts its password whole; without that
 * blank the password could read as a path and be shown.
 */
export const trimmedUrl = <T>(url: T): T | string =>
  typeof url === 'string' && /^\s*https?:\/\//i.test(url) && !OTHER_BLANK.test(url) ? url.trim() : url

// Any blank but a space, a tab or a line break.
const OTHER_BLANK = /[^\S \t\r\n]/

export const looksLikeUrl = (s: string) => /^(https?:\/\/|git@)/i.test(s)

// ─── The one rule for names that stand for a repository ────────────────
//
// A name is key-shaped when it is a URL (http(s)://, ssh://), an scp-style URL
// (git@host:path), or a '~' name whose first part looks like a host (holds a
// dot, is an IP, or has a port): github.com~o~r, 10.0.1.253~c-late. A
// key-shaped name stands for the repo key it normalizes to (nameKey), the
// same way docKey normalizes a URL (scheme, '.git', 'www.', a default port). Any other
// '~' name (my~repo, team~svc, ~legacy, a~b) is a plain name.
//
// nameRuleError is the rule, used at start, by POST/PUT/PATCH /repos, and
// (through nameKey) by the wiki mapping: a key-shaped name goes only with a
// URL whose key is the same.

const HOST_LIKE = /\.|^\[[0-9a-f:.]+\]$|:\d+$/i

// ssh URLs as git writes them (ssh://, git+ssh://, ssh+git://, any case).
const SSH_URL = /^(ssh|git\+ssh|ssh\+git):\/\//i

/**
 * True for a name that is key-shaped now but was a plain name until ssh URL
 * names became key-shaped: docs and rows saved under such a name were never
 * checked against a URL, so the wiki keeps them under the name itself and
 * never folds them into its key's repo (shownNames).
 */
export const uncheckedKeyName = (name: string) => SSH_URL.test(name)

/** The repo key a key-shaped name stands for, or undefined for a plain name. */
export function nameKey(name: string): string | undefined {
  if (/^https?:\/\//i.test(name) || SSH_URL.test(name)) return nameDocKey(name)
  // An scp-shaped name is key-shaped only with the git user (a@b:c stays plain).
  if (SCP.test(name) && name.toLowerCase().startsWith('git@')) return docKey(name)
  if (name.includes('~') && !name.includes('/')) {
    const host = name.slice(0, name.indexOf('~'))
    if (HOST_LIKE.test(host)) {
      // Only the host goes through the URL parser: the path parts are taken
      // as they are, so a '..' part is never resolved into another repo's
      // path (keyDocName writes a key's own '..' parts the same way).
      let parsed: URL
      // A first part the URL parser refuses as a host (v1.2, 999.1): a plain name.
      try { parsed = new URL(`https://${host}/`) } catch { return undefined }
      return docKeyOf(parsed.hostname, parsed.port, name.slice(name.indexOf('~')).replace(/~/g, '/'))
    }
  }
  return undefined
}

// Bidi controls (U+202A-U+202E, U+2066-U+2069) let a name display as another.
const BIDI = /[\u202a-\u202e\u2066-\u2069]/

/** The rule. Undefined when `name` may be used with `url`; else the reason for a 400. */
export function nameRuleError(name: string, url: unknown): string | undefined {
  if (BIDI.test(safeDecode(name))) return 'the repo name holds a bidi control character'
  const key = nameKey(name)
  if (key === undefined) return undefined
  if (typeof url !== 'string' || !url) return 'a repo name shaped like a URL or a repo key (host~owner~repo) needs a URL'
  return nameDocKey(url) === key ? undefined : 'a repo name shaped like a URL or a repo key (host~owner~repo) must name the same repository as its URL'
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/**
 * The name a run whose name is key-shaped saves its docs under: the URL's
 * repo key with '/' as '~' (github.com~chalk~strip-ansi). The UI proxy and
 * the CLI put a repo name in one URL path segment, which cannot hold '/'.
 * A host with no dot, IP or port (localhost) gets a trailing '.', so the
 * name is always key-shaped and never equals a plain '~' name.
 * nameKey(keyDocName(k)) === k for every docKey with a host.
 */
export function keyDocName(key: string): string {
  const slash = key.indexOf('/')
  const host = slash < 0 ? key : key.slice(0, slash)
  const rest = slash < 0 ? '' : key.slice(slash)
  // A '%' or '~' in the key is written %25 / %7e, so nameKey reads the
  // name back to the same key (git.sr.ht/~user/repo -> git.sr.ht~%7euser~repo).
  const escaped = rest.replace(/%/g, '%25').replace(/~/g, '%7e')
  return `${HOST_LIKE.test(host) || !host ? host : `${host}.`}${escaped}`.replace(/\//g, '~')
}

/** True when `key` (a docKey) is a raw-text key: the text had no host the API reads. */
export const isRawKey = (key: string) => key.startsWith(RAW_KEY)

export function docRepoName(url: string): string {
  return keyDocName(docKey(url))
}

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE = /[\u0000-\u001f\u007f\\?#%]/
/** True when `text`, percent-decoded, holds a control character, NUL, '\\', '?' or '#' or '%' (bidi controls in a name: nameRuleError). Undecodable text counts as unsafe. */
export function unsafeText(text: string): boolean {
  let decoded: string
  try { decoded = decodeURIComponent(text) } catch { return true }
  return UNSAFE.test(decoded)
}

/** The raw (still encoded) path of a URL, or the text itself when it is not one. */
function urlPath(url: string): string {
  try { return new URL(url).pathname } catch { return url }
}

/**
 * unsafeText for a URL's path only, never its userinfo (a password may hold
 * an encoded '#', '%' or '?'). Both the raw text after the host, before any
 * raw '?' or '#' (the parser turns a raw '\\' into '/'), and the parsed path.
 */
export function unsafeUrlPath(url: string): boolean {
  const raw = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/)[0]
  return unsafeText(raw) || unsafeText(urlPath(url))
}

/**
 * `text` (a repo URL or a name) with any URL userinfo taken out, for answers
 * and logs: `https://user:pw@host/p`, `https://token@host/p`,
 * `ssh://git@host/p` -> `//host/p`, any scheme or case, the userinfo up to
 * the last '@' before the path (a password may hold '@' or %-escapes). A URL
 * with a raw '/', '?' or '#' in its password does not parse; there everything
 * from the first '//' to the last '@' goes. The scp form keeps
 * its user (git@host:path) and drops a password (user:pw@host:path -> user@host:path).
 * The stored value is never changed: the worker clones with it.
 * shortcut: a token used as the scp user name (tok@host:path) is kept; no git host takes that form.
 */
export function withoutUserinfo(text: string): string {
  if (typeof text !== 'string') return text
  let out = text.replace(/\/\/[^/?#]*@/g, '//')
  const from = out.indexOf('//'), at = out.lastIndexOf('@')
  if (from >= 0 && at > from && !parses(out)) out = out.slice(0, from + 2) + out.slice(at + 1)
  return out.replace(/^([^@/\s:]+):[^/\s]*@(?=[^@:/\s]*:)/, '$1@')
}

function parses(url: string): boolean {
  try { new URL(url); return true } catch { return false }
}

/** True when `text` holds URL userinfo that withoutUserinfo would take out. */
export function hasUserinfo(text: string): boolean {
  return withoutUserinfo(text) !== text
}

/**
 * True when the URL parser reads a password, or a user other than `git`, in
 * `text` that withoutUserinfo's cut does not take out. The cut needs the
 * '//'; the parser also reads an http, https, ftp, ws or wss URL without it
 * (https:/u:pw@host/o/r, https:u:pw@host/o/r, https:\\u:pw@host/o/r) as
 * https://u:pw@host/o/r, and drops a tab or line break between the slashes
 * of any scheme. Three signs: the parser still reads userinfo in the text
 * after the cut, or it reads userinfo before the cut and no URL after it
 * (the scp rule of the cut misread https:jo@corp.com:pw@host/o/r), or the
 * text after the cut has the shape user:password@host/path with no '//',
 * in which the parser reads no user (NO_SLASHES_PASSWORD).
 * Such text is refused where it comes in (/repos, the name of a start).
 */
export function hasUncutUserinfo(text: string): boolean {
  const shown = withoutUserinfo(text)
  return readsUserinfo(shown) || (readsUserinfo(text) && !parses(shown)) || NO_SLASHES_PASSWORD.test(shown)
}

// user:password@host/path, also with no user or with a ':' behind the host:
// 'https://' was forgotten (user:pw@github.com/o/r, :pw@github.com/o/r), or
// the first part is a scheme with no '//' (ssh:u:pw@host/o/r). The user `git`
// is no secret: git@host:path and ssh:git@host/path do not match.
// shortcut: a path with an '@' in its first part (host:~jo@corp.com/r) looks the same and is refused too; a token with no ':' (TOKEN@github.com/o/r), a password with a raw '/', and one behind git@ (git@u:pw@host/o/r) look like harmless text and are not.
const NO_SLASHES_PASSWORD = /^(?!git@)[^/:]*:\/?(?!git@)[^/]+@[^/@:]+[/:]/

function readsUserinfo(text: string): boolean {
  let url: URL
  try { url = new URL(text) } catch { return false }
  return url.password !== '' || (url.username !== '' && url.username !== 'git')
}

/** What a 400 says after the name of the field that hasUncutUserinfo refused. */
export const UNCUT_USERINFO = 'holds a user or password the answers cannot cut out; write it as scheme://user:password@host/path'

// user:password@host:path with no scheme (the scp form with a password).
const SCP_PASSWORD = /^[^@/\s:]+:[^@/\s]*@[^:/\s]+:/

/** True when `text` is the scp form with a password: user:password@host:path. */
export const hasScpPassword = (text: string) => SCP_PASSWORD.test(text)

/**
 * True when `text` reads as a URL whose user or password part holds a raw
 * '/', '?' or '#' that withoutUserinfo cannot cut out. The URL parser, git
 * and curl end the host at the first '/', '?' or '#' behind '//', so in
 * https://tok/SECRET@host/o/r or https://user?SECRET@host/o/r the start of
 * the credential reads as the host and the secret as path or query: it
 * would stay in answers, repo keys, doc names and workflow ids. Three signs:
 * 1. after withoutUserinfo, the text read as the host (from the first '//'
 *    to the next '/', '?' or '#') holds no dot (tok, u, u:22, or nothing,
 *    as in https:///x; not an IPv6 host in brackets) and an '@' is left behind it: in
 *    the path, or anywhere when a '?' or '#' ends the host, or in the query
 *    or fragment with text with a dot right after it
 *    (https://tok/SECRET?x=@host.com/o/r; https://h/x?next=a@b is kept).
 *    That last '@' is looked for in the query and fragment of the text as
 *    given too: the cut takes '//y@' out of https://tok/SECRET?x//y@host.com.
 * 2. the path holds '//...@' (ssh://u:PW//SECRET@host: only the part from
 *    that '//' on is cut).
 * 3. the text does not parse, and withoutUserinfo cuts less than up to the
 *    last '@' (https://u:pw/a@SECRET.x?x//y@host/o/r): the rest is still
 *    the credential.
 * The URL parser reads a '\\' in an http(s) URL as '/', and any run of
 * slashes behind the scheme as the one '//'. So such a URL is asked
 * signs 1 and 2 again as the parser reads it (https://PW\\SECRET@host/o/r,
 * https://PW\\\\SECRET@host/o/r); there sign 2 counts only behind a host
 * with no dot, so https://github.com/o\\/r@v1 is kept.
 * The parser also drops blanks before a URL and tabs and line breaks in it,
 * so the text is asked again without them.
 * Such text is refused where it comes in (POST/PUT/PATCH /repos, a start);
 * the caller must percent-encode the password.
 * Not refused: an '@' behind a host with a dot (https://github.com/o/r@v1,
 * https://git.example/~jo@corp.com/r), and a URL that does not parse and
 * shows no sign (https://u:pw/x@host/o/r): withoutUserinfo cuts that
 * one whole, where it is used (/repos, wiki and start answers).
 * shortcut: a path '@' behind a host with no dot (https://gitserver/o/r@v1) is refused too, as are '?...@dotted.host' in its query or fragment (https://gitserver/o/r?by=jo@corp.com) and an '@' behind a '\\' where the text before that '\\' reads as a host with no dot (https://gitserver\\o\\r@v1), and a credential that starts with dotted text (https://a.b/SECRET@host/o/r) is not; no rule can tell them apart. Each can be sent as %40.
 */
export function hasRawCredential(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const asRead = text.replace(PARSER_DROPS, '')
  if (asRead !== text && hasRawCredential(asRead)) return true
  if (!parses(text) && withoutUserinfo(text) !== withoutRawCredential(text)) return true
  if (SLASHES_AT.test(pathOf(text)) || atBehindDotlessHost(text)) return true
  if (!/^https?:/i.test(text) || !text.includes('\\')) return false
  // As the parser reads it: any run of slashes behind the scheme is the one '//'.
  const read = text.replace(/\\/g, '/').replace(/^(https?:)\/*/i, '$1//')
  return atBehindDotlessHost(read) || (!HOST_WITH_DOT.test(readHost(read)) && SLASHES_AT.test(pathOf(read)))
}

// What the URL parser drops: blanks and control characters before the URL, and every tab and line break.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const PARSER_DROPS = /^[\u0000-\u0020]+|[\t\n\r]/g

// Sign 2: '//...@'.
const SLASHES_AT = /\/\/[^/?#]*@/
// A host the parser reads right: it holds a dot, or is IPv6 in brackets.
const HOST_WITH_DOT = /[.[]/

/** `text` behind its host, before any '?' or '#'. */
const pathOf = (text: string) => afterHost(text).split(/[?#]/)[0]

/** Sign 1 of hasRawCredential. */
function atBehindDotlessHost(text: string): boolean {
  const shown = withoutUserinfo(text)
  if (!shown.includes('//') || HOST_WITH_DOT.test(readHost(shown))) return false
  const queryAsGiven = afterHost(text).replace(/^[^?#]*/, '')
  if (AT_DOTTED_HOST.test(queryAsGiven)) return true
  const rest = afterHost(shown)
  if (!rest.startsWith('/')) return rest.includes('@')
  return pathOf(shown).includes('@') || AT_DOTTED_HOST.test(rest)
}

// '@', then text with a dot before any '/', '?', '#' or '@'. The first part
// takes no '.', so the match is found in one pass (linear).
const AT_DOTTED_HOST = /@[^/?#@.]*\./

/** `text` from the first '/', '?' or '#' behind its first '//' on; '' when it has none. */
function afterHost(text: string): string {
  const rest = text.includes('//') ? text.slice(text.indexOf('//') + 2) : ''
  const end = rest.search(/[/?#]/)
  return end < 0 ? '' : rest.slice(end)
}

/** What the URL parser, git and curl read as the host of `text`: from its first '//' to the first '/', '?' or '#', with no user part. */
function readHost(text: string): string {
  const authority = text.slice(text.indexOf('//') + 2).split(/[/?#]/)[0]
  return authority.slice(authority.lastIndexOf('@') + 1)
}

/** What a 400 says after the name of the field that hasRawCredential refused. */
export const RAW_CREDENTIAL = "holds a raw '/', '\\', '?' or '#' in its user or password part (the text before the last '@'); percent-encode them there (%2F, %5C, %3F, %23). An '@' that belongs to the path, query or fragment is written %40"

/**
 * How the answer that refuses a name for its credential calls it: the text
 * behind the last '@'. The secret can be anywhere before that.
 */
export const behindCredential = (text: string) => text.slice(text.lastIndexOf('@') + 1)

/** `text` with everything from its first '//' to its last '@' cut, then what withoutUserinfo takes out (sign 3 of hasRawCredential). */
function withoutRawCredential(text: string): string {
  const from = text.indexOf('//'), at = text.lastIndexOf('@')
  return withoutUserinfo(from >= 0 && at > from ? text.slice(0, from + 2) + text.slice(at + 1) : text)
}

/**
 * The `source` label of a repository row: what its URL's host is. GitHub,
 * GitLab, Bitbucket, AzureDevOps and CodeCommit for their own hosts (the
 * names discover and the CLI use), else the caller's own label (a
 * self-hosted GitLab may be called GitLab), else 'Git'. 'GitHub' only for
 * github.com: it was the old default for every row, so a stored or sent
 * 'GitHub' on any other host reads as 'Git'.
 * shortcut: GitHub Enterprise on its own host shows as 'Git'; the URL cannot tell.
 */
export function sourceLabel(url: unknown, given?: unknown): string {
  const known = typeof url === 'string' ? knownHostLabel(url) : undefined
  if (known) return known
  if (typeof given === 'string' && given.trim() && given.trim().toLowerCase() !== 'github') return given
  return 'Git'
}

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const NO_HOST_TEXT = /[\u0000-\u0020\u007f\\]/
// [user@]host:path, the CLI's scpURL pattern (reposwarm-cli repos.go): the
// user is optional, and a ':' before any '@' ends the host (u:pw@h:p is host
// u), as git reads it. The label only; docKey keeps SCP (a user is needed).
const LABEL_SCP = /^(?:[^@/:]+@)?([^@/:[\]]+):./

function knownHostLabel(url: string): string | undefined {
  if (/^codecommit:/i.test(url)) return 'CodeCommit' // git-remote-codecommit (codecommit::region://repo)
  // Text with no '://' is read as the CLI reads it: the scp form, else no host.
  let host: string
  if (!url.includes('://')) {
    const scp = LABEL_SCP.exec(url)
    if (!scp) return undefined
    host = scp[1]
  } else {
    // scheme://host only. The URL parser drops tabs and newlines, reads '\\'
    // as '/' and decodes '%' in a host; curl refuses control characters and
    // does neither. So text with any of them is read for no host.
    if (!SCHEME_URL.test(url) || NO_HOST_TEXT.test(url) || url.replace(SCHEME_URL, '').split(/[/?#]/)[0].includes('%')) return undefined
    try { host = new URL(url).hostname } catch { return undefined }
  }
  host = host.toLowerCase().replace(/\.$/, '')
  const is = (domain: string) => host === domain || host.endsWith(`.${domain}`)
  if (is('github.com')) return 'GitHub'
  if (is('gitlab.com')) return 'GitLab'
  if (is('bitbucket.org')) return 'Bitbucket'
  if (is('dev.azure.com') || is('visualstudio.com')) return 'AzureDevOps'
  if (/^git-codecommit(-fips)?\./.test(host) && /\.amazonaws\.com(\.cn)?$/.test(host)) return 'CodeCommit'
  return undefined
}
