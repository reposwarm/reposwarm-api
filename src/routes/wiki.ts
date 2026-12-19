import { Router, Request, Response } from 'express'
import * as dynamodb from '../services/dynamodb.js'
import { scrub } from '../middleware/scrub.js'
import { withoutUserinfo } from '../utils/repo-key.js'

const router = Router()

router.get('/wiki', async (_req, res) => {
  // Names as /repos lists them: a legacy name holding userinfo is listed without it.
  const repos = (await dynamodb.listWikiRepos()).map(r => ({ ...r, name: withoutUserinfo(r.name) }))
  res.json({ data: { repos } })
})

// A repo's name in an answer, as GET /wiki lists it: without userinfo (scrub()
// alone misses a password holding '/' or a blank).
const shownName = (repo: dynamodb.WikiRepo) => scrub(withoutUserinfo(repo.name))

// The repo a wiki request names, or null after a 400. A name may be a
// registered name, a '~' doc name or a URL (its docs are found by repo key).
// Internal items ('_' first: leases, tokens, caches) are not wiki repos.
async function wikiRepo(req: Request, res: Response): Promise<dynamodb.WikiRepo | null> {
  const asked = String(req.params.repo)
  const section = req.params.section
  if (!dynamodb.wikiNameOk(asked) || (section !== undefined && !dynamodb.wikiNameOk(String(section)))) {
    res.status(400).json({ error: 'Invalid repo or section name' }); return null
  }
  return dynamodb.resolveWikiRepo(asked)
}

router.get('/wiki/:repo', async (req, res) => {
  const repo = await wikiRepo(req, res)
  if (!repo) return
  const sections = await dynamodb.listWikiSections(repo)
  if (sections.length === 0) { res.status(404).json({ error: 'No wiki found for this repo' }); return }
  res.json({ data: { repo: shownName(repo), sections, hasDocs: sections.length > 0 } })
})

// Raw markdown endpoint — returns all sections concatenated as text/markdown
// Useful for giving the URL to an AI agent or downloading
router.get('/wiki/:repo/raw', async (req, res) => {
  const repo = await wikiRepo(req, res)
  if (!repo) return
  const sections = await dynamodb.listWikiSections(repo)
  if (sections.length === 0) { res.status(404).type('text').send(`No wiki found for repo: ${shownName(repo)}`); return }

  // Preferred section order
  const ORDER = [
    'hl_overview', 'module_deep_dive', 'core_entities', 'data_mapping',
    'DBs', 'APIs', 'events', 'dependencies', 'service_dependencies',
    'authentication', 'authorization', 'security_check', 'prompt_security_check',
    'deployment', 'monitoring', 'ml_services', 'feature_flags'
  ]
  const sorted = [...sections].sort((a, b) => {
    const ai = ORDER.indexOf(a.id); const bi = ORDER.indexOf(b.id)
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi)
  })

  const parts: string[] = [`# ${shownName(repo)} — Architecture Documentation\n`]
  for (const section of sorted) {
    const content = await dynamodb.getWikiSection(repo, section.id)
    if (content) {
      parts.push(`\n---\n\n## ${section.label}\n\n${content}`)
    }
  }

  res.type('text/markdown; charset=utf-8').send(parts.join('\n'))
})

router.get('/wiki/:repo/:section', async (req, res) => {
  const repo = await wikiRepo(req, res)
  if (!repo) return
  const content = await dynamodb.getWikiSection(repo, req.params.section)
  if (!content) { res.status(404).json({ error: 'Section not found' }); return }
  res.json({ data: { repo: shownName(repo), section: req.params.section, content } })
})

export default router
