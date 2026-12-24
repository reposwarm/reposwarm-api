import { DynamoDBClient, CreateTableCommand, DescribeTableCommand } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, ScanCommand, GetCommand, PutCommand, DeleteCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { config } from '../config.js'
import { Repository, Prompt, PromptVersion, WikiRepoSummary, WikiSection, RepoSwarmConfig } from '../types/index.js'
import { logger } from '../middleware/logger.js'
import { docKey, nameKey, keyDocName, looksLikeUrl, sourceLabel, trimmedUrl, uncheckedKeyName, isRawKey, withoutUserinfo, hasUserinfo, scpUser } from '../utils/repo-key.js'

const clientConfig: any = { region: config.region }
if (config.dynamoEndpoint) {
  clientConfig.endpoint = config.dynamoEndpoint
  // DynamoDB Local needs valid SigV4 signatures but doesn't verify the actual
  // credentials — any access key/secret will do. Using static dummy credentials
  // avoids IMDS/STS lookups that hang in Docker environments without network
  // access to AWS metadata services.
  clientConfig.credentials = { accessKeyId: 'local', secretAccessKey: 'local' }
}
const client = new DynamoDBClient(clientConfig)
const docClient = DynamoDBDocumentClient.from(client)
const TABLE = config.dynamoTable

async function paginatedScan(params: any): Promise<Record<string, any>[]> {
  let items: Record<string, any>[] = []
  let lastKey: Record<string, any> | undefined
  do {
    const command = new ScanCommand({ ...params, ...(lastKey ? { ExclusiveStartKey: lastKey } : {}) })
    const response = await docClient.send(command)
    items = items.concat(response.Items || [])
    lastKey = response.LastEvaluatedKey
  } while (lastKey)
  return items
}

// === Repos ===

export async function listRepos(): Promise<Repository[]> {
  const items = await paginatedScan({
    TableName: TABLE,
    FilterExpression: '#sk = :zero',
    ExpressionAttributeNames: { '#sk': 'analysis_timestamp' },
    ExpressionAttributeValues: { ':zero': 0 }
  })
  return items
    .filter(i => !i.repository_name.startsWith('_'))
    .map(mapRepo)
}

export async function getRepo(name: string): Promise<Repository | null> {
  const res = await docClient.send(new GetCommand({
    TableName: TABLE, Key: { repository_name: name, analysis_timestamp: 0 }
  }))
  return res.Item ? mapRepo(res.Item) : null
}

export async function putRepo(repo: Partial<Repository> & { name: string }): Promise<void> {
  await docClient.send(new PutCommand({
    TableName: TABLE,
    Item: {
      repository_name: repo.name,
      analysis_timestamp: 0,
      url: repo.url || '',
      source: sourceLabel(repo.url, repo.source),
      enabled: repo.enabled !== false,
      status: repo.status || 'active',
      ...(repo.lastAnalyzed && { lastAnalyzed: repo.lastAnalyzed })
    }
  }))
}

export async function updateRepo(name: string, updates: Record<string, any>): Promise<void> {
  const expressions: string[] = []
  const names: Record<string, string> = {}
  const values: Record<string, any> = {}
  for (const [key, val] of Object.entries(updates)) {
    const attr = `#${key}`
    const valKey = `:${key}`
    expressions.push(`${attr} = ${valKey}`)
    names[attr] = key
    values[valKey] = val
  }
  if (expressions.length === 0) return
  await docClient.send(new UpdateCommand({
    TableName: TABLE,
    Key: { repository_name: name, analysis_timestamp: 0 },
    UpdateExpression: `SET ${expressions.join(', ')}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values
  }))
}

export async function deleteRepo(name: string): Promise<void> {
  await docClient.send(new DeleteCommand({
    TableName: TABLE, Key: { repository_name: name, analysis_timestamp: 0 }
  }))
}

function mapRepo(item: Record<string, any>): Repository {
  return {
    name: item.repository_name || '',
    url: trimmedUrl(item.url) || '', // rows stored before /repos cut the blanks
    source: item.source || 'GitHub',
    enabled: item.enabled !== false,
    status: item.status || 'active',
    lastAnalyzed: item.lastAnalyzed,
    lastCommit: item.lastCommit
  }
}

// === Wiki ===
// Docs are items `_result_<repo>_<step>_<commit>_v<n>` (or `..._<step>_result_<id>`)
// with a step_name. <repo> is the name the run was started with: a registered
// name, a '~' doc name (a URL-started run, see docRepoName), or a full URL
// (URL-started runs before that). Each item is shown under one repo: its
// registered name when a registered repo has the same repo key, else its own.

/** The repo name inside a doc key, or null when it cannot be read or is internal ('_' first). */
export function docItemRepo(fullKey: string, step: unknown): string | null {
  if (typeof step !== 'string' || !step || !fullKey.startsWith('_result_')) return null
  const at = fullKey.lastIndexOf(`_${step}_`)
  if (at <= '_result_'.length) return null
  const name = fullKey.slice('_result_'.length, at)
  return name.startsWith('_') ? null : name
}

/**
 * The repo list as the wiki needs it: registered names, and repo key ->
 * every registered name of that URL (in name order). A key's URL-run docs
 * show under each of them, so registering the same URL again cannot take
 * them from a row.
 */
export interface Registry { names: Map<string, string | undefined>; byKey: Map<string, string[]> }

async function registry(registered?: Repository[]): Promise<Registry> {
  const names = new Map<string, string | undefined>()
  const byKey = new Map<string, string[]>()
  for (const r of [...(registered ?? await listRepos())].sort((x, y) => x.name.localeCompare(y.name))) {
    const key = r.url ? docKey(r.url) : undefined
    names.set(r.name, key)
    if (key !== undefined) byKey.set(key, [...(byKey.get(key) ?? []), r.name])
  }
  return { names, byKey }
}

/**
 * The names a doc name is shown under, or none when it is hidden.
 * - A registered name is itself, unless it is key-shaped: of its own URL,
 *   every registered row of that URL; URL-shaped of another URL, hidden.
 * - An unregistered key-shaped name ('~' key or URL) maps to
 *   its repo key: to every registered row of that key by URL, else to the
 *   '~' form of the key.
 * - That '~' form is hidden (none) when a repo with another URL is registered
 *   under it: those docs are never folded into an unrelated repo. Rename that
 *   row (POST/PUT/PATCH /repos now refuse such names) to show them.
 */
export function shownNames(name: string, reg: Registry): string[] {
  // An ssh URL name: plain here, as before it was key-shaped (uncheckedKeyName).
  const key = uncheckedKeyName(name) ? undefined : nameKey(name)
  if (reg.names.has(name)) {
    if (key === undefined) return [name]
    // A URL-shaped row whose own URL is another repo: its docs may come from a
    // real start of that URL or from the row's own daily run (the worker sends
    // the row name as given). Ambiguous, so hidden until the row is renamed.
    if (reg.names.get(name) !== key) return looksLikeUrl(name) ? [] : [name]
    // A key-shaped row of its own URL: its docs are that repo's whichever way
    // they were made (its daily run, a start by URL or '~' name), so they
    // show under every row of that URL, as unregistered key-shaped docs do.
    // Registering the URL string as a name cannot take them from the others (R5-S1).
    return reg.byKey.get(key) ?? [name]
  }
  if (key === undefined) return [name]
  return shownForKey(key, reg)
}

/** Where an unregistered key-shaped name's docs show: the rows of its key, else its '~' form (hidden: none). */
function shownForKey(key: string, reg: Registry): string[] {
  const owners = reg.byKey.get(key)
  if (owners !== undefined) return owners
  const fallback = keyDocName(key)
  if (reg.names.has(fallback) && reg.names.get(fallback) !== key) return []
  return [fallback]
}

const docKeyName = (name: string) => { const k = nameKey(name); return k === undefined ? name : keyDocName(k) }

/** The repo key whose unregistered '~' and URL docs are shown under `name`, if any. */
function keyShownAs(name: string, reg: Registry): string | undefined {
  if (reg.names.has(name)) {
    const key = reg.names.get(name)
    return key !== undefined && reg.byKey.get(key)?.includes(name) ? key : undefined
  }
  const key = nameKey(name)
  return key !== undefined && !reg.byKey.has(key) ? key : undefined
}

// A repo name the wiki takes: not internal ('_' first), no control characters, not too long.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const BAD_WIKI_NAME = /[\u0000-\u001f\u007f]/
export function wikiNameOk(name: string): boolean {
  return !!name && !name.startsWith('_') && name !== '.' && name !== '..' &&
    Buffer.byteLength(name, 'utf8') <= 1100 && !BAD_WIKI_NAME.test(name)
}

/** What one wiki request reads: the name its docs are shown under, and the key prefixes to scan. */
export interface WikiRepo { name: string; prefixes: string[]; reg: Registry }

export async function resolveWikiRepo(asked: string): Promise<WikiRepo> {
  const reg = await registry()
  let shown = shownNames(asked, reg)
  // An unregistered ssh URL name (unchecked, see uncheckedKeyName):
  // 1. docs saved under that very name before stay its own: when there are
  //    any, it opens those only;
  // 2. else, when its key is not raw text and GET /wiki lists a row under it
  //    (an ssh name with userinfo is listed without it: ssh://git@h/o/r as
  //    ssh://h/o/r), it opens that row (first by name order), never the repo
  //    the name points at;
  // 3. else, when GET /wiki lists docs with no row under it (saved under
  //    the name plus userinfo), it opens those (first name by name order);
  // 4. else, when its key is raw text (no host), it opens nothing;
  // 5. else it opens its repo key's docs, as the https URL does.
  const sshKey = uncheckedKeyName(asked) && !reg.names.has(asked) ? nameKey(asked) : undefined
  if (sshKey !== undefined) {
    const own = { name: asked, prefixes: [`_result_${asked}_`], reg }
    if ((await wikiItems(own)).length > 0) return own
    const row = isRawKey(sshKey) ? undefined : [...reg.names.keys()].sort().find(n => withoutUserinfo(n) === asked)
    // A listed name holds no userinfo, so a name that does needs no look.
    const listed = row ?? (hasUserinfo(asked) ? undefined : (await docNamesListedAs(asked))[0])
    if (listed !== undefined) { asked = listed; shown = shownNames(listed, reg) }
    else if (isRawKey(sshKey)) return own
    else shown = shownForKey(sshKey, reg)
  } else if (!reg.names.has(asked) && nameKey(asked) === undefined && !hasUserinfo(asked) && (asked.includes('//') || scpUser(asked) !== undefined)) {
    // Any other unregistered name GET /wiki can list for docs saved with
    // userinfo (git://u:pw@h/o/r as git://h/o/r, u:pw@h:o/r as u@h:o/r,
    // plain//x@y as plain//y): steps 1 to 3 as above; else it is the plain
    // name it was. Only a plain name that holds '//' or has the scp form can
    // be such a listed name, so any other unknown name costs no extra look.
    if ((await wikiItems({ name: asked, prefixes: [`_result_${asked}_`], reg })).length === 0) {
      const row = [...reg.names.keys()].sort().find(n => withoutUserinfo(n) === asked)
      const listed = row ?? (await docNamesListedAs(asked))[0]
      if (listed !== undefined) { asked = listed; shown = shownNames(listed, reg) }
    }
  }
  // Hidden (see shownNames): nothing to read; the answer is 404 under the key's '~' form.
  if (shown.length === 0) return { name: docKeyName(asked), prefixes: [], reg }
  // Asked by a registered name: that row; else the first row the docs show under.
  const name = shown.includes(asked) ? asked : shown[0]
  const prefixes = new Set([`_result_${name}_`])
  // The repo's key, when its unregistered '~' docs and URL docs show here.
  const key = keyShownAs(name, reg)
  if (key !== undefined) {
    prefixes.add(`_result_${keyDocName(key)}_`)
    prefixes.add('_result_http') // docs saved under the URL (http://, https://), before R5-3
    // Docs under the other rows of this URL that show here (a key-shaped row
    // of its own URL, any spelling); wikiItems keeps only those shownNames gives here.
    for (const other of reg.byKey.get(key) ?? []) prefixes.add(`_result_${other}_`)
  }
  return { name, prefixes: [...prefixes], reg }
}

/**
 * The doc names (in name order) that GET /wiki lists as `listed`: names saved
 * with URL userinfo, which the list leaves out. `listed` has none itself.
 */
async function docNamesListedAs(listed: string): Promise<string[]> {
  // Userinfo comes right after '//', so such a name starts as `listed` does
  // up to there. The scp form (user@host:path) is saved as
  // user:password@host:path: it starts with the user and ':' (the user alone
  // when its path holds '//' too, where either part may have been left out).
  const user = scpUser(listed), slashes = listed.indexOf('//')
  const start = user === undefined ? listed.slice(0, slashes + 2) : slashes < 0 ? `${user}:` : user
  const items = await paginatedScan({
    TableName: TABLE,
    FilterExpression: 'begins_with(repository_name, :prefix)',
    ExpressionAttributeValues: { ':prefix': `_result_${start}` },
    ProjectionExpression: 'repository_name, step_name',
  })
  const names = new Set<string>()
  for (const item of items) {
    const name = docItemRepo(String(item.repository_name ?? ''), item.step_name)
    if (name !== null && name !== listed && withoutUserinfo(name) === listed) names.add(name)
  }
  return [...names].sort()
}

async function wikiItems(repo: WikiRepo, extra: { step?: string; content?: boolean } = {}): Promise<Record<string, any>[]> {
  if (repo.prefixes.length === 0) return []
  const names: Record<string, string> = { '#rn': 'repository_name' }
  const values: Record<string, any> = {}
  const ors = repo.prefixes.map((p, i) => { values[`:p${i}`] = p; return `begins_with(#rn, :p${i})` })
  let filter = `(${ors.join(' OR ')})`
  if (extra.step !== undefined) { filter += ' AND step_name = :step'; values[':step'] = extra.step }
  const items = await paginatedScan({
    TableName: TABLE, FilterExpression: filter, ExpressionAttributeNames: names, ExpressionAttributeValues: values,
    ...(extra.content ? {} : { ProjectionExpression: '#rn, analysis_timestamp, step_name, created_at' }),
  })
  return items.filter(i => {
    const name = docItemRepo(String(i.repository_name ?? ''), i.step_name)
    return name !== null && shownNames(name, repo.reg).includes(repo.name)
  })
}

/** Every repo with docs, under the name its docs are shown under. `registered`: the repo list, when the caller has it. */
export async function listWikiRepos(registered?: Repository[]): Promise<WikiRepoSummary[]> {
  const items = await paginatedScan({
    TableName: TABLE,
    FilterExpression: 'begins_with(repository_name, :prefix)',
    ExpressionAttributeValues: { ':prefix': '_result_' },
    ProjectionExpression: 'repository_name, analysis_timestamp, created_at, step_name'
  })
  const reg = await registry(registered)

  const repoMap = new Map<string, { sections: Set<string>; lastUpdated: string }>()
  for (const item of items) {
    const name = docItemRepo(String(item.repository_name ?? ''), item.step_name)
    if (name === null) continue
    for (const matched of shownNames(name, reg)) {
      if (!repoMap.has(matched)) repoMap.set(matched, { sections: new Set(), lastUpdated: '' })
      const entry = repoMap.get(matched)!
      entry.sections.add(item.step_name)
      const createdAt = item.created_at as string || ''
      if (createdAt > entry.lastUpdated) entry.lastUpdated = createdAt
    }
  }

  const HIGHLIGHT_SECTIONS = ['hl_overview', 'security_check', 'DBs', 'APIs', 'deployment', 'dependencies']
  return Array.from(repoMap.entries())
    .map(([name, data]) => ({
      name,
      sectionCount: data.sections.size,
      lastUpdated: data.lastUpdated,
      highlights: HIGHLIGHT_SECTIONS.filter(s => data.sections.has(s))
        .map(s => s.replace('hl_', '').replace('_', ' ').replace(/\b\w/g, c => c.toUpperCase()))
        .slice(0, 4)
    }))
    .sort((a, b) => b.lastUpdated.localeCompare(a.lastUpdated))
}

const SECTION_LABELS: Record<string, string> = {
  hl_overview: 'Overview', core_entities: 'Core Entities', APIs: 'APIs',
  api_surface: 'API Surface', internals: 'Internals', module_deep_dive: 'Module Deep Dive',
  data_mapping: 'Data Mapping', DBs: 'Databases', authentication: 'Authentication',
  authorization: 'Authorization', security_check: 'Security',
  prompt_security_check: 'Prompt Security', dependencies: 'Dependencies',
  service_dependencies: 'Service Dependencies', deployment: 'Deployment',
  monitoring: 'Monitoring', events: 'Events', feature_flags: 'Feature Flags',
  ml_services: 'ML Services'
}

export async function listWikiSections(repo: WikiRepo): Promise<WikiSection[]> {
  // One row per section: the newest doc of each step (a repo with docs under
  // two names, or several runs, has several).
  const newest = new Map<string, Record<string, any>>()
  for (const i of await wikiItems(repo)) {
    const old = newest.get(i.step_name)
    if (!old || (i.created_at || '') > (old.created_at || '')) newest.set(i.step_name, i)
  }
  return [...newest.values()].map(i => {
    const stepName = i.step_name || ''
    return {
      id: stepName,
      stepName,
      label: SECTION_LABELS[stepName] || stepName.replace(/_/g, ' '),
      createdAt: i.created_at || '',
      hasContent: true
    }
  })
}

export async function getWikiSection(repo: WikiRepo, section: string): Promise<string | null> {
  const items = await wikiItems(repo, { step: section, content: true })
  if (items.length === 0) return null
  const sorted = items.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
  return sorted[0].result_content || null
}

// === Prompts ===

export async function listPrompts(type?: string): Promise<Prompt[]> {
  const items = await paginatedScan({
    TableName: TABLE,
    FilterExpression: 'begins_with(repository_name, :prefix) AND analysis_timestamp = :zero',
    ExpressionAttributeValues: { ':prefix': '_prompt_', ':zero': 0 }
  })
  let prompts = items
    .filter(i => !i.repository_name.startsWith('_prompt_type_'))
    .map(mapPrompt)
  if (type) {
    prompts = prompts.filter(p => p.type === 'shared' || p.type === type)
  }
  return prompts.sort((a, b) => a.order - b.order)
}

export async function getPrompt(name: string): Promise<Prompt | null> {
  const res = await docClient.send(new GetCommand({
    TableName: TABLE, Key: { repository_name: `_prompt_${name}`, analysis_timestamp: 0 }
  }))
  return res.Item ? mapPrompt(res.Item) : null
}

export async function putPrompt(prompt: Partial<Prompt> & { name: string }): Promise<void> {
  const now = new Date().toISOString()
  await docClient.send(new PutCommand({
    TableName: TABLE,
    Item: {
      repository_name: `_prompt_${prompt.name}`,
      analysis_timestamp: 0,
      content: prompt.content || '',
      description: prompt.description || '',
      display_name: prompt.displayName || prompt.name,
      order_num: prompt.order ?? 999,
      enabled: prompt.enabled !== false,
      prompt_type: prompt.type || 'shared',
      context: prompt.context ? JSON.stringify(prompt.context) : undefined,
      version: prompt.version || 1,
      created_at: prompt.createdAt || now,
      updated_at: now,
      created_by: prompt.createdBy || 'api'
    }
  }))
}

export async function deletePrompt(name: string): Promise<void> {
  await docClient.send(new DeleteCommand({
    TableName: TABLE, Key: { repository_name: `_prompt_${name}`, analysis_timestamp: 0 }
  }))
}

export async function listPromptVersions(name: string): Promise<PromptVersion[]> {
  const res = await docClient.send(new QueryCommand({
    TableName: TABLE,
    KeyConditionExpression: 'repository_name = :pk AND analysis_timestamp > :zero',
    ExpressionAttributeValues: { ':pk': `_prompt_${name}`, ':zero': 0 },
    ScanIndexForward: false
  }))
  return (res.Items || []).map(i => ({
    name,
    version: i.analysis_timestamp as number,
    content: i.content || '',
    message: i.message,
    createdBy: i.created_by || '',
    createdAt: i.created_at || ''
  }))
}

export async function getPromptVersion(name: string, version: number): Promise<PromptVersion | null> {
  const res = await docClient.send(new GetCommand({
    TableName: TABLE, Key: { repository_name: `_prompt_${name}`, analysis_timestamp: version }
  }))
  if (!res.Item) return null
  return {
    name, version,
    content: res.Item.content || '',
    message: res.Item.message,
    createdBy: res.Item.created_by || '',
    createdAt: res.Item.created_at || ''
  }
}

export async function putPromptVersion(name: string, version: number, content: string, message?: string, createdBy?: string): Promise<void> {
  await docClient.send(new PutCommand({
    TableName: TABLE,
    Item: {
      repository_name: `_prompt_${name}`,
      analysis_timestamp: version,
      content,
      message: message || '',
      created_by: createdBy || 'api',
      created_at: new Date().toISOString()
    }
  }))
}

function mapPrompt(item: Record<string, any>): Prompt {
  const name = (item.repository_name as string).replace('_prompt_', '')
  let context: any[] | undefined
  try { context = item.context ? JSON.parse(item.context) : undefined } catch { context = undefined }
  return {
    name,
    displayName: item.display_name || name,
    description: item.description || '',
    content: item.content || '',
    order: item.order_num ?? 999,
    enabled: item.enabled !== false,
    type: item.prompt_type || 'shared',
    context,
    version: item.version || 1,
    createdAt: item.created_at || '',
    updatedAt: item.updated_at || '',
    createdBy: item.created_by
  }
}

// === Prompt Types ===

export async function listPromptTypes(): Promise<any[]> {
  const items = await paginatedScan({
    TableName: TABLE,
    FilterExpression: 'begins_with(repository_name, :prefix) AND analysis_timestamp = :zero',
    ExpressionAttributeValues: { ':prefix': '_prompt_type_', ':zero': 0 }
  })
  return items.map(i => ({
    type: (i.repository_name as string).replace('_prompt_type_', ''),
    description: i.description || '',
    additionalPrompts: i.additional_prompts ? JSON.parse(i.additional_prompts) : [],
    detectionPatterns: i.detection_patterns ? JSON.parse(i.detection_patterns) : {}
  }))
}

export async function getPromptType(type: string): Promise<any> {
  const res = await docClient.send(new GetCommand({
    TableName: TABLE, Key: { repository_name: `_prompt_type_${type}`, analysis_timestamp: 0 }
  }))
  if (!res.Item) return null
  return {
    type,
    description: res.Item.description || '',
    additionalPrompts: res.Item.additional_prompts ? JSON.parse(res.Item.additional_prompts) : [],
    detectionPatterns: res.Item.detection_patterns ? JSON.parse(res.Item.detection_patterns) : {}
  }
}

// === Config ===

const CONFIG_DEFAULTS: RepoSwarmConfig = {
  defaultModel: 'claude-sonnet-5-5',
  chunkSize: 10, sleepDuration: 2000, parallelLimit: 3, tokenLimit: 200000,
  scheduleExpression: 'rate(6 hours)'
}
const CONFIG_KEY = { repository_name: '_config', analysis_timestamp: 0 }

/** The type a setting's value must have. */
export const configType = (key: keyof RepoSwarmConfig) => typeof CONFIG_DEFAULTS[key] as 'number' | 'string'
/** True when `value` has the type of setting `key` (a number must be finite). */
export function configValueOk(key: keyof RepoSwarmConfig, value: unknown): boolean {
  return typeof value === configType(key) && (typeof value !== 'number' || Number.isFinite(value))
}

async function getConfigItem(): Promise<Record<string, any> | undefined> {
  const res = await docClient.send(new GetCommand({ TableName: TABLE, Key: CONFIG_KEY }))
  return res.Item
}

/**
 * The settings, one shape whether or not the record exists: each setting
 * from the record, else its default. Never the record's own key fields
 * (repository_name, analysis_timestamp) or other stored fields.
 */
export async function getConfig(): Promise<RepoSwarmConfig> {
  const item = await getConfigItem() || {}
  const cfg = { ...CONFIG_DEFAULTS }
  // A stored value of another type (an old write) reads as the default.
  for (const k of Object.keys(cfg) as (keyof RepoSwarmConfig)[]) if (configValueOk(k, item[k])) (cfg as any)[k] = item[k]
  return cfg
}

export async function putConfig(cfg: Partial<RepoSwarmConfig>): Promise<void> {
  // Other fields already in the record are kept as they are.
  const current = await getConfigItem() || CONFIG_DEFAULTS
  await docClient.send(new PutCommand({
    TableName: TABLE,
    Item: { ...current, ...cfg, ...CONFIG_KEY }
  }))
}

// === Table Bootstrap (for DynamoDB Local) ===
export async function ensureTable(): Promise<void> {
  if (!config.dynamoEndpoint) return // Only for local DynamoDB
  try {
    await client.send(new DescribeTableCommand({ TableName: TABLE }))
    logger.info({ table: TABLE }, 'DynamoDB Local table exists')
  } catch (e: any) {
    if (e.name === 'ResourceNotFoundException') {
      logger.info({ table: TABLE }, 'Creating DynamoDB Local table...')
      await client.send(new CreateTableCommand({
        TableName: TABLE,
        KeySchema: [
          { AttributeName: 'repository_name', KeyType: 'HASH' },
          { AttributeName: 'analysis_timestamp', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: [
          { AttributeName: 'repository_name', AttributeType: 'S' },
          { AttributeName: 'analysis_timestamp', AttributeType: 'N' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
      }))
      logger.info({ table: TABLE }, 'DynamoDB Local table created')
    } else {
      throw e
    }
  }
}

// === Health ===
export async function healthCheck(): Promise<boolean> {
  try {
    await docClient.send(new ScanCommand({ TableName: TABLE, Limit: 1 }))
    return true
  } catch (e) {
    logger.error({ err: e }, 'DynamoDB health check failed')
    return false
  }
}

// === API Tokens ===

export interface ApiToken {
  id: string
  prefix: string
  tokenHash: string
  label: string
  createdAt: string
  createdBy: string
}

export async function createApiToken(token: ApiToken): Promise<void> {
  await docClient.send(new PutCommand({
    TableName: TABLE,
    Item: {
      repository_name: `_api_token_${token.id}`,
      analysis_timestamp: 0,
      token_id: token.id,
      token_prefix: token.prefix,
      token_hash: token.tokenHash,
      token_label: token.label,
      created_at: token.createdAt,
      created_by: token.createdBy
    }
  }))
}

export async function listApiTokens(): Promise<Omit<ApiToken, 'tokenHash'>[]> {
  const items = await paginatedScan({
    TableName: TABLE,
    FilterExpression: 'begins_with(repository_name, :prefix)',
    ExpressionAttributeValues: { ':prefix': '_api_token_' }
  })
  return items.map(i => ({
    id: i.token_id || '',
    prefix: i.token_prefix || '',
    label: i.token_label || '',
    createdAt: i.created_at || '',
    createdBy: i.created_by || ''
  }))
}

export async function getApiTokenByHash(hash: string): Promise<ApiToken | null> {
  const items = await paginatedScan({
    TableName: TABLE,
    FilterExpression: 'begins_with(repository_name, :prefix) AND token_hash = :hash',
    ExpressionAttributeValues: { ':prefix': '_api_token_', ':hash': hash }
  })
  if (items.length === 0) return null
  const i = items[0]
  return {
    id: i.token_id, prefix: i.token_prefix, tokenHash: i.token_hash,
    label: i.token_label, createdAt: i.created_at, createdBy: i.created_by
  }
}

export async function deleteApiToken(id: string): Promise<void> {
  await docClient.send(new DeleteCommand({
    TableName: TABLE,
    Key: { repository_name: `_api_token_${id}`, analysis_timestamp: 0 }
  }))
}

// ── Start leases (one start of a repo at a time across API copies) ─────────
// One item per repo key: `_lease_<key>`, sort key -1 (never 0, so repo, wiki
// and prompt scans skip it). `expires_at` (ms) ends a lease by itself; `run_*`
// is the last run a holder started, kept after the lease ends, so the next
// holder can ask Temporal about it even while the visibility list lags.

export interface LeaseRun { workflowId: string; runId: string; startTime: string }

const leaseKey = (key: string) => ({ repository_name: `_lease_${key}`, analysis_timestamp: -1 })
const conditionFailed = (err: any) => err?.name === 'ConditionalCheckFailedException'
function runOf(item: Record<string, any> | undefined): LeaseRun | undefined {
  return item && typeof item.run_workflow_id === 'string'
    ? { workflowId: item.run_workflow_id, runId: String(item.run_id ?? ''), startTime: String(item.run_start ?? '') }
    : undefined
}

/** Take the lease if nobody holds it (or theirs expired). Returns the last recorded run, or false if held. */
export async function takeLease(key: string, holder: string, ms: number): Promise<{ run?: LeaseRun } | false> {
  const now = Date.now()
  try {
    const out = await docClient.send(new UpdateCommand({
      TableName: TABLE, Key: leaseKey(key),
      UpdateExpression: 'SET holder = :h, expires_at = :e',
      ConditionExpression: 'attribute_not_exists(expires_at) OR expires_at < :now',
      ExpressionAttributeValues: { ':h': holder, ':e': now + ms, ':now': now },
      ReturnValues: 'ALL_NEW',
    }))
    return { run: runOf(out?.Attributes) }
  } catch (err) {
    if (conditionFailed(err)) return false
    throw err
  }
}

/** Extend our lease, and record our run when given. False if it is no longer ours. */
export async function holdLease(key: string, holder: string, ms: number, run?: LeaseRun): Promise<boolean> {
  try {
    await docClient.send(new UpdateCommand({
      TableName: TABLE, Key: leaseKey(key),
      UpdateExpression: run ? 'SET expires_at = :e, run_workflow_id = :w, run_id = :r, run_start = :s' : 'SET expires_at = :e',
      ConditionExpression: 'holder = :h',
      ExpressionAttributeValues: { ':h': holder, ':e': Date.now() + ms, ...(run ? { ':w': run.workflowId, ':r': run.runId, ':s': run.startTime } : {}) },
    }))
    return true
  } catch (err) {
    if (conditionFailed(err)) return false
    throw err
  }
}

/** End our lease now (the recorded run stays). A lease already taken over is left alone. */
export async function endLease(key: string, holder: string): Promise<void> {
  try {
    await docClient.send(new UpdateCommand({
      TableName: TABLE, Key: leaseKey(key),
      UpdateExpression: 'SET expires_at = :zero',
      ConditionExpression: 'holder = :h',
      ExpressionAttributeValues: { ':h': holder, ':zero': 0 },
    }))
  } catch (err) {
    if (!conditionFailed(err)) throw err
  }
}

/** The run last recorded in a key's lease item, if any. */
export async function leaseRun(key: string): Promise<LeaseRun | undefined> {
  const out = await docClient.send(new GetCommand({ TableName: TABLE, Key: leaseKey(key) }))
  return runOf(out?.Item)
}

// ── How a table error should be answered ───────────────────────────────────

const SETUP_ERRORS = new Set(['AccessDeniedException', 'ResourceNotFoundException'])
// A ValidationException is setup only when it is about the table's key
// schema (a table keyed differently), which no key value can cause. Any
// other (a key or item too large, a bad value) is about this one request.
const KEY_SCHEMA = /key element does not match the schema|required keys? (was|were) not given a value|type mismatch for key/i
const TRANSIENT_ERRORS = new Set([
  'ThrottlingException', 'ProvisionedThroughputExceededException', 'RequestLimitExceeded', 'LimitExceededException',
  'InternalServerError', 'ServiceUnavailable', 'ServiceUnavailableException', 'TransactionConflictException',
  'TimeoutError', 'RequestTimeout', 'RequestTimeoutException',
  // Short-lived credentials that ran out before the SDK refreshed them.
  'ExpiredTokenException', 'ExpiredToken',
  // The SDK could not load credentials (a metadata endpoint slow or down).
  'CredentialsProviderError', 'ProviderError', 'TokenProviderError',
  // STS and the identity provider behind the credentials, busy or down.
  'Throttling', 'IDPCommunicationError',
])
// Credentials the table does not accept at all: a setup problem, but not one
// the lease fallback is for (every other table use fails too): 502.
const REFUSED_ERRORS = new Set(['UnrecognizedClientException', 'InvalidSignatureException', 'MissingAuthenticationTokenException', 'IncompleteSignatureException'])
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_HTTP2_STREAM_ERROR', 'ERR_HTTP2_SESSION_ERROR'])

/**
 * 'setup': the table or role cannot do this at all (wrong key schema, no
 * permission, no table); retrying will not help. 'invalid': the table
 * refused this one request (a ValidationException not about the key schema). 'refused': the credentials
 * are not accepted at all. 'transient': slow, busy,
 * failing or unreachable; retrying may. 'other': anything else.
 */
export function tableErrorKind(err: any): 'setup' | 'refused' | 'transient' | 'invalid' | 'other' {
  const name = String(err?.name ?? '')
  const http = Number(err?.$metadata?.httpStatusCode)
  // A server-side fault is transient whatever its name.
  if (http >= 500 || err?.$fault === 'server') return 'transient'
  if (name === 'ValidationException') return KEY_SCHEMA.test(String(err?.message ?? '')) ? 'setup' : 'invalid'
  if (SETUP_ERRORS.has(name)) return 'setup'
  if (REFUSED_ERRORS.has(name)) return 'refused'
  if (TRANSIENT_ERRORS.has(name) || TRANSIENT_ERRORS.has(String(err?.cause?.name ?? '')) || err?.$retryable) return 'transient'
  if (NETWORK_CODES.has(String(err?.code ?? '')) || NETWORK_CODES.has(String(err?.cause?.code ?? ''))) return 'transient'
  return 'other'
}

/** Whether the start lease can be used on this table, as last seen (shown on /health). */
export const startLease: { usable: boolean; reason?: string; since?: string } = { usable: true }
