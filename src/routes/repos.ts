import { Router } from 'express'
import { sendError, PublicError } from '../middleware/error-handler.js'
import * as dynamodb from '../services/dynamodb.js'
import { logger } from '../middleware/logger.js'
import type { Repository } from '../types/index.js'
import { nameRuleError, withoutUserinfo, hasUserinfo, hasRawCredential, RAW_CREDENTIAL, hasUncutUserinfo, UNCUT_USERINFO, sourceLabel, trimmedUrl } from '../utils/repo-key.js'
import * as codecommit from '../services/codecommit.js'
import * as github from '../services/github.js'
import * as gitlab from '../services/gitlab.js'
import * as azure from '../services/azure.js'
import * as bitbucket from '../services/bitbucket.js'

const router = Router()

// Every repo these routes answer with goes through shown(): a URL (or a URL
// name) can hold a password or token in its userinfo; the table keeps it as
// given (the worker clones with it), answers never carry it. The source
// label is the URL host's (sourceLabel), the same rule putRepo stores, so
// rows stored with the old 'GitHub' default answer right too.
function shown<T extends Record<string, any>>(repo: T): T {
  return {
    ...repo,
    ...(typeof repo.name === 'string' ? { name: withoutUserinfo(repo.name) } : {}),
    ...(typeof repo.url === 'string' ? { url: withoutUserinfo(repo.url), source: sourceLabel(repo.url, repo.source) } : {}),
  }
}
/**
 * `body` with the source label PUT/PATCH store, through the one rule
 * (sourceLabel): when it sends a source, or a new URL (then the new host's
 * label, not the old one's).
 */
function withLabel(repo: Repository, body: Record<string, any>): Record<string, any> {
  if (!body || (body.source === undefined && (body.url === undefined || body.url === repo.url))) return body
  return { ...body, source: sourceLabel(body.url !== undefined ? body.url : repo.url, body.source) }
}
// A name is shown in lists, the wiki and logs: it must not hold a credential.
const NAME_USERINFO = 'the repo name holds a user or password (user:pw@ in a URL); put it in url only'
// A name the answers cannot show without its credential (see hasRawCredential, hasUncutUserinfo) is refused like any name with userinfo.
const nameHoldsCredential = (name: string) => hasUserinfo(name) || hasRawCredential(name) || hasUncutUserinfo(name)
// A url that is no string, or whose credential the answers could not cut out, is not stored.
function urlError(url: unknown): string | undefined {
  if (typeof url !== 'string') return 'url must be a string'
  if (hasRawCredential(url)) return `url ${RAW_CREDENTIAL}`
  if (hasUncutUserinfo(url)) return `url ${UNCUT_USERINFO}`
  return undefined
}

/**
 * hasDocs: whether the wiki lists docs under the repo (the same names GET
 * /wiki lists), for GET /repos and GET /repos/:name alike. Best effort: if
 * the doc scan fails, rows are answered without hasDocs (unknown). With no
 * `registered`, the repo list is read inside that same best effort.
 */
async function withHasDocs<T extends { name: string }>(rows: T[], registered?: Repository[]): Promise<(T & { hasDocs?: boolean })[]> {
  let withDocs: Set<string>
  try {
    withDocs = new Set((await dynamodb.listWikiRepos(registered)).map(w => w.name))
  } catch (err) {
    logger.warn({ err }, 'Could not read which repos have docs; the repo is sent without hasDocs')
    return rows
  }
  return rows.map(r => ({ ...r, hasDocs: withDocs.has(r.name) }))
}

// POST, PUT and PATCH read, check and store a pasted URL without the blanks around it.
router.use('/repos', (req, _res, next) => {
  if (req.body?.url !== undefined) req.body.url = trimmedUrl(req.body.url)
  next()
})

router.get('/repos', async (_req, res) => {
  const repos = await dynamodb.listRepos()
  res.json({ data: (await withHasDocs(repos, repos)).map(shown) })
})

router.post('/repos', async (req, res) => {
  const { name, url, source, enabled } = req.body
  if (!name || !url) {
    res.status(400).json({ error: 'name and url are required' })
    return
  }
  // The one rule (nameRuleError in utils/repo-key.ts).
  const ruleError = typeof name === 'string' ? (nameHoldsCredential(name) ? NAME_USERINFO : nameRuleError(name, url)) : undefined
  const error = ruleError ?? urlError(url)
  if (error) { res.status(400).json({ error }); return }
  await dynamodb.putRepo({ name, url, source, enabled })
  res.status(201).json({ data: shown({ name, url, source, enabled: enabled !== false }) })
})

router.get('/repos/:name', async (req, res) => {
  const repo = await dynamodb.getRepo(req.params.name)
  if (!repo) { res.status(404).json({ error: 'Repository not found' }); return }
  // Which docs show under a row depends on every registered row (rows of one
  // URL share them), so the whole list is read, as GET /repos does.
  const [withDocs] = await withHasDocs([repo])
  res.json({ data: shown(withDocs) })
})

router.put('/repos/:name', async (req, res) => {
  const repo = await dynamodb.getRepo(req.params.name)
  if (!repo) { res.status(404).json({ error: 'Repository not found' }); return }
  // The rule applies when the URL changes; an update that keeps name and URL
  // (e.g. enabled: false) works for any existing row.
  if (req.body?.url !== undefined && req.body.url !== trimmedUrl(repo.url)) {
    const error = nameRuleError(req.params.name, req.body.url) ?? urlError(req.body.url)
    if (error) { res.status(400).json({ error }); return }
  }
  const updates = withLabel(repo, req.body)
  await dynamodb.updateRepo(req.params.name, updates)
  res.json({ data: shown({ ...repo, ...updates }) })
})

router.patch('/repos/:name', async (req, res) => {
  const { name } = req.params
  const existing = await dynamodb.getRepo(name)
  if (!existing) return res.status(404).json({ error: `Repo '${withoutUserinfo(name)}' not found` })
  const updated = { ...existing, ...withLabel(existing, req.body) }
  // The rule applies when the name or the URL changes (see PUT).
  const urlChanged = trimmedUrl(updated.url) !== trimmedUrl(existing.url)
  if (updated.name !== existing.name || urlChanged) {
    const ruleError = typeof updated.name !== 'string' ? 'name must be a string'
      : updated.name !== existing.name && nameHoldsCredential(updated.name) ? NAME_USERINFO : nameRuleError(updated.name, updated.url)
    const error = ruleError ?? (urlChanged ? urlError(updated.url) : undefined)
    if (error) return res.status(400).json({ error })
  }
  await dynamodb.putRepo(updated)
  res.json({ data: shown(updated) })
})

router.delete('/repos/:name', async (req, res) => {
  await dynamodb.deleteRepo(req.params.name)
  res.json({ data: { deleted: true } })
})

router.post('/repos/discover', async (req, res) => {
  let source = (req.body?.source as string | undefined)?.toLowerCase()
  let org = req.body?.org as string | undefined

  // Auto-detect provider from available credentials when source not specified
  if (!source) {
    if (process.env.GITHUB_TOKEN) source = 'github'
    else if (process.env.GITLAB_TOKEN) source = 'gitlab'
    else if (process.env.AZURE_DEVOPS_PAT) source = 'azure'
    else if (process.env.BITBUCKET_APP_PASSWORD) source = 'bitbucket'
    else source = 'codecommit'
  }

  // Auto-detect org/group/workspace from env when not provided in the request body.
  // Users can set these in worker.env and they will be passed into the API container
  // automatically via the env_file directive in docker-compose.yml.
  //   GITHUB_ORG=myorg          — limits GitHub discovery to a specific org
  //   GITLAB_GROUP=mygroup      — limits GitLab discovery to a specific group
  //   BITBUCKET_WORKSPACE=myws  — limits Bitbucket discovery to a specific workspace
  //   AZURE_DEVOPS_ORG=myorg    — required for Azure DevOps (always read from env)
  if (!org && source === 'github') {
    org = process.env.GITHUB_ORG
  }

  const group = (req.body?.group as string | undefined) || (source === 'gitlab' ? process.env.GITLAB_GROUP : undefined)
  const workspace = (req.body?.workspace as string | undefined) || (source === 'bitbucket' ? process.env.BITBUCKET_WORKSPACE : undefined)

  let discovered: { name: string; url: string; source: string }[]

  try {
    switch (source) {
      case 'github':
        discovered = await github.discoverRepos(org)
        break
      case 'gitlab':
        discovered = await gitlab.discoverRepos(group)
        break
      case 'azure':
      case 'azuredevops':
        discovered = await azure.discoverRepos()
        break
      case 'bitbucket':
        discovered = await bitbucket.discoverRepos(workspace)
        break
      case 'codecommit':
      default:
        discovered = await codecommit.discoverRepos()
        break
    }
  } catch (err: unknown) {
    sendError(req, res, 500, err instanceof PublicError ? err.message : 'Repository discovery failed', err)
    return
  }

  const existing = await dynamodb.listRepos()
  const existingNames = new Set(existing.map(r => r.name))
  let added = 0
  for (const repo of discovered) {
    if (!existingNames.has(repo.name)) {
      await dynamodb.putRepo({ name: repo.name, url: repo.url, source: repo.source, enabled: true })
      added++
    }
  }
  res.json({ data: { discovered: discovered.length, added, skipped: discovered.length - added } })
})

export default router
