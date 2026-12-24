/**
 * The Bedrock model ID the worker sends for a model in a region.
 *
 * A copy of the rule and the table in reposwarm/reposwarm src/model_ids.py
 * (_profile_for_region, BEDROCK_REGION_PROFILES, as of 2026-12-24). That file
 * is the main one: change it first, then this one.
 */

// Plain ID -> the model part of its Bedrock ID, where that is not `anthropic.<plain ID>`.
const OTHER_NAMES: Record<string, string> = {
  'claude-opus-4-6': 'anthropic.claude-opus-4-6-v1',
  'claude-haiku-4-5': 'anthropic.claude-haiku-4-5-20251001-v1:0',
  'claude-haiku-4-5-20251001': 'anthropic.claude-haiku-4-5-20251001-v1:0',
  'claude-opus-4-5': 'anthropic.claude-opus-4-5-20251101-v1:0',
  'claude-opus-4-5-20251101': 'anthropic.claude-opus-4-5-20251101-v1:0',
  'claude-sonnet-4-5-20250929': 'anthropic.claude-sonnet-4-5-20250929-v1:0',
  'claude-opus-4-1-20250805': 'anthropic.claude-opus-4-1-20250805-v1:0',
  // Deprecated aliases the worker still takes.
  'claude-sonnet-4-6-20260120': 'anthropic.claude-sonnet-4-6',
  'claude-opus-4-6-20260120': 'anthropic.claude-opus-4-6-v1',
}
const SAME_NAMES = [
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-5', 'claude-opus-5',
  'claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
  'claude-haiku-5-5',
]
const MODEL_PARTS = new Map([
  ...SAME_NAMES.map((id): [string, string] => [id, `anthropic.${id}`]),
  ...Object.entries(OTHER_NAMES),
])
// Opus 4.1 has only `us.` profiles.
const GLOBAL = new Set([...MODEL_PARTS.values()].filter(part => !part.includes('opus-4-1')))

const parts = (...plain: string[]) => plain.map(id => MODEL_PARTS.get(id)!)
const EU = parts('claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5', 'claude-sonnet-5',
  'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5',
  'claude-opus-4-5', 'claude-sonnet-4-5-20250929')
const EU_CARDS = [...EU, ...parts('claude-fable-5-2')]
const JP = parts('claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-8', 'claude-opus-4-7',
  'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-5-20250929')
const AU = EU.filter(part => !part.includes('opus-4-5'))
const IN = parts('claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5')
const CA = parts('claude-sonnet-5-5', 'claude-haiku-5-5')
const US_IN_CALGARY = [...GLOBAL].filter(part => !CA.includes(part) && !/-4-5-/.test(part))

// Region -> {prefix: the models with a profile of that prefix there}.
const REGION_PROFILES: Record<string, Record<string, string[]>> = {
  'eu-west-1': { eu: EU },
  'eu-west-2': { eu: EU },
  'eu-west-3': { eu: EU },
  'eu-central-1': { eu: EU },
  'eu-north-1': { eu: EU },
  'eu-central-2': { eu: EU_CARDS },
  'eu-south-1': { eu: EU_CARDS },
  'eu-south-2': { eu: EU_CARDS },
  'ap-northeast-1': { jp: JP },
  'ap-northeast-3': { jp: JP },
  'ap-southeast-2': { au: AU },
  'ap-southeast-4': { au: AU },
  'ap-southeast-6': { au: parts('claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-5-20250929') },
  'ap-south-1': { in: IN },
  'ap-south-2': { in: [...IN, ...parts('claude-haiku-5-5')] },
  'ca-central-1': { us: [...GLOBAL] },
  'ca-west-1': { ca: CA, us: US_IN_CALGARY },
}

/**
 * A plain ID becomes its Bedrock ID, and a `us.` ID the same model's profile
 * in `region`. Every other value (another prefix, an ARN, a model the worker
 * does not map, a model with no profile there) is returned as given.
 */
export function bedrockModelForRegion(model: string, region: string): string {
  const plain = MODEL_PARTS.get(model)
  const part = plain ?? (model.startsWith('us.') ? model.slice(3) : '')
  const asUs = plain ? `us.${plain}` : model
  const where = region.trim().toLowerCase()
  if (!GLOBAL.has(part) || !where || /^(us|cn|eusc)-|-iso/.test(where)) return asUs
  const prefix = Object.entries(REGION_PROFILES[where] ?? {}).find(([, models]) => models.includes(part))?.[0]
  return `${prefix ?? 'global'}.${part}`
}
