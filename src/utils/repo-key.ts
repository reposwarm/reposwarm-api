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
  // as typed, so one holding '?', '#', '%' or a '..' part (or such a host) is
  // not given URL meaning: it keeps the raw-text key, with no host, as on main.
  const scp = KNOWN_SCHEME.test(url) ? null : SCP.exec(url)
  if (scp && !SCP_LITERAL.test(`${scp[1]}:${scp[2]}`)) url = `ssh://${scp[1]}/${scp[2]}` // a leading '/' in path: docKeyOf folds the '//'
  try {
    const u = new URL(url)
    // A non-special scheme (ssh://) leaves the host as typed (%-escaped, no
    // IDNA); read it as https does, the way nameKey reads a '~' name's host.
    let hostname = u.hostname
    try { hostname = new URL(`https://${u.hostname}/`).hostname } catch { /* keep it */ }
    return docKeyOf(hostname, u.port, u.pathname)
  } catch {
    return docKeyOf('', '', url)
  }
}

// user@host:path with no scheme ('/' before '@' means a scheme URL's userinfo).
const SCP = /^[^@/\s]+@([^:/\s]+):(.+)$/
// Text that starts with a known scheme and ':' (https:user@h:8443/t/a) is a
// URL, never scp. shortcut: so an scp user named http, https, ssh or git with
// a password (git:pw@h:p) is read as a URL too (no host), as on main.
const KNOWN_SCHEME = /^(https?|ssh|git):/i
// host:path text an scp key must not read with URL rules.
const SCP_LITERAL = /[?#%]|(^|[:/])\.\.(\/|$)/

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

export const looksLikeUrl = (s: string) => /^(https?:\/\/|git@)/i.test(s)

// ─── The one rule for names that stand for a repository ────────────────
//
// A name is key-shaped when it is a URL (http(s)://), an scp-style URL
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

/** The repo key a key-shaped name stands for, or undefined for a plain name. */
export function nameKey(name: string): string | undefined {
  if (/^https?:\/\//i.test(name)) return docKey(name)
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
  return docKey(url) === key ? undefined : 'a repo name shaped like a URL or a repo key (host~owner~repo) must name the same repository as its URL'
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
  return out.replace(/^([^@/\s:]+):[^@/\s]*@(?=[^:/\s]+:)/, '$1@')
}

function parses(url: string): boolean {
  try { new URL(url); return true } catch { return false }
}

/** True when `text` holds URL userinfo that withoutUserinfo would take out. */
export function hasUserinfo(text: string): boolean {
  return withoutUserinfo(text) !== text
}

