import { Router } from 'express'
import { sendError, PublicError } from '../middleware/error-handler.js'
import * as dynamodb from '../services/dynamodb.js'
import { logger } from '../middleware/logger.js'
import { nameRuleError, withoutUserinfo, hasUserinfo } from '../utils/repo-key.js'
import * as codecommit from '../services/codecommit.js'
import * as github from '../services/github.js'
import * as gitlab from '../services/gitlab.js'
import * as azure from '../services/azure.js'
import * as bitbucket from '../services/bitbucket.js'

const router = Router()

// Every repo these routes answer with goes through shown(): a URL (or a URL
// name) can hold a password or token in its userinfo; the table keeps it as
// given (the worker clones with it), answers never carry it.
function shown<T extends Record<string, any>>(repo: T): T {
  return {
    ...repo,
    ...(typeof repo.name === 'string' ? { name: withoutUserinfo(repo.name) } : {}),
    ...(typeof repo.url === 'string' ? { url: withoutUserinfo(repo.url) } : {}),
  }
}
// A name is shown in lists, the wiki and logs: it must not hold a credential.
const NAME_USERINFO = 'the repo name holds a user or password (user:pw@ in a URL); put it in url only'

router.get('/repos', async (_req, res) => {
  const repos = await dynamodb.listRepos()
  // hasDocs: whether the wiki shows docs for the repo. Best effort: if the
  // doc scan fails, the list is still answered, without hasDocs (unknown).
  let withDocs: Set<string> | undefined
  try {
    withDocs = new Set((await dynamodb.listWikiRepos(repos)).map(w => w.name))
  } catch (err) {
    logger.warn({ err }, 'Could not read which repos have docs; the repo list is sent without hasDocs')
  }
  res.json({ data: (withDocs ? repos.map(r => ({ ...r, hasDocs: withDocs.has(r.name) })) : repos).map(shown) })
})

router.post('/repos', async (req, res) => {
  const { name, url, source, enabled } = req.body
  if (!name || !url) {
    res.status(400).json({ error: 'name and url are required' })
    return
  }
  // The one rule (nameRuleError in utils/repo-key.ts).
  const ruleError = typeof name === 'string' ? (hasUserinfo(name) ? NAME_USERINFO : nameRuleError(name, url)) : undefined
  if (ruleError) { res.status(400).json({ error: ruleError }); return }
  await dynamodb.putRepo({ name, url, source, enabled })
  res.status(201).json({ data: shown({ name, url, source: source || 'GitHub', enabled: enabled !== false }) })
})

router.get('/repos/:name', async (req, res) => {
  const repo = await dynamodb.getRepo(req.params.name)
  if (!repo) { res.status(404).json({ error: 'Repository not found' }); return }
  res.json({ data: shown(repo) })
})

router.put('/repos/:name', async (req, res) => {
  const repo = await dynamodb.getRepo(req.params.name)
  if (!repo) { res.status(404).json({ error: 'Repository not found' }); return }
  // The rule applies when the URL changes; an update that keeps name and URL
  // (e.g. enabled: false) works for any existing row.
  if (req.body?.url !== undefined && req.body.url !== repo.url) {
    const ruleError = nameRuleError(req.params.name, req.body.url)
    if (ruleError) { res.status(400).json({ error: ruleError }); return }
  }
  await dynamodb.updateRepo(req.params.name, req.body)
  res.json({ data: shown({ ...repo, ...req.body }) })
})

router.patch('/repos/:name', async (req, res) => {
  const { name } = req.params
  const existing = await dynamodb.getRepo(name)
  if (!existing) return res.status(404).json({ error: `Repo '${withoutUserinfo(name)}' not found` })
  const updated = { ...existing, ...req.body }
  // The rule applies when the name or the URL changes (see PUT).
  if (updated.name !== existing.name || updated.url !== existing.url) {
    const ruleError = typeof updated.name !== 'string' ? 'name must be a string'
      : updated.name !== existing.name && hasUserinfo(updated.name) ? NAME_USERINFO : nameRuleError(updated.name, updated.url)
    if (ruleError) return res.status(400).json({ error: ruleError })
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
