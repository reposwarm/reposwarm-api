import { describe, it, expect } from 'vitest'
import { bedrockModelForRegion } from '../../../src/utils/bedrock-region.js'

// Written from the worker's own function (resolve_model_id in reposwarm
// src/model_ids.py, 2026-12-24): the copy here must give the same IDs.
const MODELS: [string, string][] = [
  ['claude-fable-5-2', 'anthropic.claude-fable-5-2'],
  ['claude-opus-5-5', 'anthropic.claude-opus-5-5'],
  ['claude-sonnet-5-5', 'anthropic.claude-sonnet-5-5'],
  ['claude-haiku-5-5', 'anthropic.claude-haiku-5-5'],
  ['claude-fable-5-1', 'anthropic.claude-fable-5-1'],
  ['claude-fable-5', 'anthropic.claude-fable-5'],
  ['claude-opus-5', 'anthropic.claude-opus-5'],
  ['claude-sonnet-5', 'anthropic.claude-sonnet-5'],
  ['claude-opus-4-8', 'anthropic.claude-opus-4-8'],
  ['claude-opus-4-7', 'anthropic.claude-opus-4-7'],
  ['claude-opus-4-6', 'anthropic.claude-opus-4-6-v1'],
  ['claude-sonnet-4-6', 'anthropic.claude-sonnet-4-6'],
  ['claude-haiku-4-5', 'anthropic.claude-haiku-4-5-20251001-v1:0'],
  ['claude-haiku-4-5-20251001', 'anthropic.claude-haiku-4-5-20251001-v1:0'],
  ['claude-opus-4-5', 'anthropic.claude-opus-4-5-20251101-v1:0'],
  ['claude-opus-4-5-20251101', 'anthropic.claude-opus-4-5-20251101-v1:0'],
  ['claude-sonnet-4-5-20250929', 'anthropic.claude-sonnet-4-5-20250929-v1:0'],
  ['claude-sonnet-4-6-20260120', 'anthropic.claude-sonnet-4-6'],
  ['claude-opus-4-6-20260120', 'anthropic.claude-opus-4-6-v1'],
]

// Region -> the prefix each model above gets there, in that order.
const EXPECTED: Record<string, string> = {
  'us-east-1': 'us us us us us us us us us us us us us us us us us us us',
  'us-gov-west-1': 'us us us us us us us us us us us us us us us us us us us',
  'cn-north-1': 'us us us us us us us us us us us us us us us us us us us',
  'eu-isoe-west-1': 'us us us us us us us us us us us us us us us us us us us',
  'eusc-de-east-1': 'us us us us us us us us us us us us us us us us us us us',
  '': 'us us us us us us us us us us us us us us us us us us us',
  ' EU-WEST-1 ': 'global eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'eu-west-1': 'global eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'eu-west-2': 'global eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'eu-west-3': 'global eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'eu-central-1': 'global eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'eu-north-1': 'global eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'ap-northeast-1': 'global jp jp jp global global global global jp jp global jp jp jp global global jp jp global',
  'ap-northeast-3': 'global jp jp jp global global global global jp jp global jp jp jp global global jp jp global',
  'ap-southeast-2': 'global au au au global global au au au au au au au au global global au au au',
  'ca-central-1': 'us us us us us us us us us us us us us us us us us us us',
  'ap-south-1': 'global global global global global global in in global global global global in in global global global global global',
  'ap-northeast-2': 'global global global global global global global global global global global global global global global global global global global',
  'ap-southeast-1': 'global global global global global global global global global global global global global global global global global global global',
  'sa-east-1': 'global global global global global global global global global global global global global global global global global global global',
  'eu-central-2': 'eu eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'eu-south-1': 'eu eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'eu-south-2': 'eu eu eu eu global global eu eu eu eu eu eu eu eu eu eu eu eu eu',
  'ap-southeast-4': 'global au au au global global au au au au au au au au global global au au au',
  'ap-southeast-6': 'global global global global global global global global global global au au au au global global au au au',
  'ap-south-2': 'global global global in global global in in global global global global in in global global global global global',
  'ca-west-1': 'us us ca ca us us us us us us us us global global global global global us us',
  'me-central-1': 'global global global global global global global global global global global global global global global global global global global',
}

describe('bedrockModelForRegion', () => {
  it.each(Object.entries(EXPECTED))('gives what the worker sends in "%s"', (region, prefixes) => {
    const expected = prefixes.split(' ').map((prefix, i) => `${prefix}.${MODELS[i][1]}`)
    expect(MODELS.map(([plain]) => bedrockModelForRegion(plain, region))).toEqual(expected)
    expect(MODELS.map(([, part]) => bedrockModelForRegion(`us.${part}`, region))).toEqual(expected)
  })

  it.each(['constructor', 'my-model', 'us.my-model', 'us.anthropic.claude-3-opus-20240229-v1:0',
    'apac.anthropic.claude-sonnet-4-6'])('keeps %s', model => {
    expect(bedrockModelForRegion(model, 'eu-west-1')).toBe(model)
  })
})
