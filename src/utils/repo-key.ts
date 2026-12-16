// Hosts where a leading "www." names the same repository.
const GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org', 'dev.azure.com'])

/**
 * One key per repository, whatever it was called: host and path, lower case,
 * NFC, with no scheme, user, port, query, repeated or trailing '/', '.git', or
 * a leading "www." on a known git host. Lower-casing the path and dropping the
 * port can join two repos that differ only that way; that costs a wrong 409,
 * never a second run.
 */
export function repoKey(url: string): string {
  let host = '', path = url
  try {
    const u = new URL(url)
    host = u.hostname.toLowerCase().replace(/\.$/, '')
    path = u.pathname
  } catch { /* keep the raw text */ }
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

export const looksLikeUrl = (s: string) => /^(https?:\/\/|git@)/i.test(s)

/**
 * The name a run started with a URL saves its docs under: its repo key with
 * '/' as '~' (github.com~chalk~strip-ansi). The UI proxy and the CLI put a
 * repo name in one URL path segment, which cannot hold '/'. GitHub, GitLab
 * and CodeCommit names have no '~', so it maps back to the key.
 */
export function docRepoName(url: string): string {
  return repoKey(url).replace(/\//g, '~')
}

/** The repo key a doc name stands for: a URL (docs saved before this change) or a '~' name. Undefined for a plain name. */
export function keyOfDocName(name: string): string | undefined {
  if (name.includes('~') && !name.includes('/')) return name.replace(/~/g, '/')
  if (looksLikeUrl(name)) return repoKey(name)
  return undefined
}
