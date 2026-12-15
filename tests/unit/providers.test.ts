import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'

// The bundle served by GET /workers/providers and copied by the CLI. Every ID in
// it must be one the worker accepts (reposwarm/reposwarm src/model_ids.py).
const bundlePath = fileURLToPath(new URL('../../src/providers.json', import.meta.url))
const bundle = JSON.parse(readFileSync(bundlePath, 'utf-8'))

// Retired on the Claude API and on Bedrock (as in the worker's RETIRED_MODELS).
const RETIRED = [
  'claude-sonnet-4-20250514',
  'claude-opus-4-20250514',
  'claude-3-7-sonnet-20250219',
  'claude-3-5-sonnet-20241022',
  'claude-3-5-sonnet-20240620',
  'claude-3-5-haiku-20241022',
  'claude-3-opus-20240229',
  'claude-3-sonnet-20240229',
  'claude-3-haiku-20240307',
]

// IDs this repo shipped before that never existed (Bedrock answered 400).
const FAKE = [
  'claude-haiku-4-5-20241022',
  'us.anthropic.claude-opus-4-6',
  'us.anthropic.claude-opus-4-6-v1:0',
  'us.anthropic.claude-haiku-4-5',
]

// Known-good IDs per provider: the agreed table. Plain IDs are keys of the
// worker's BEDROCK_MODEL_IDS, Bedrock IDs are its values (ACTIVE profiles).
// A new ID goes here only after it is checked against the worker.
const PLAIN_KNOWN = [
  'claude-sonnet-5-5',
  'claude-opus-5-5',
  'claude-haiku-5-5',
  'claude-fable-5-2',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
]
const KNOWN: Record<string, string[]> = {
  anthropic: PLAIN_KNOWN,
  litellm: PLAIN_KNOWN,
  bedrock: [
    'us.anthropic.claude-sonnet-5-5',
    'us.anthropic.claude-opus-5-5',
    'us.anthropic.claude-haiku-5-5',
    'us.anthropic.claude-fable-5-2',
    'us.anthropic.claude-sonnet-4-6',
    'us.anthropic.claude-opus-4-6-v1',
  ],
}

// [region.]anthropic.claude-<name>[-vN[:M]] with a known cross-region prefix.
const BEDROCK_ID = /^(us|us-gov|eu|apac|jp|au|ca|in|global)\.anthropic\.claude-[a-z0-9-]+(-v\d+(:\d+)?)?$/
// Claude API form: claude-<name>, no provider prefix, no Bedrock version suffix.
const PLAIN_ID = /^claude-[a-z0-9-]+$/

const providers = Object.entries(bundle.providers) as [string, any][]

function base(id: string): string {
  return id.replace(/^([a-z-]+\.)?anthropic\./, '').replace(/-v\d+(:\d+)?$/, '')
}

describe('providers.json model IDs', () => {
  it('has the anthropic, bedrock and litellm providers', () => {
    expect(Object.keys(bundle.providers).sort()).toEqual(['anthropic', 'bedrock', 'litellm'])
  })

  for (const [name, p] of providers) {
    const ids: string[] = [...Object.values(p.models) as string[], p.defaultSmallModel]

    describe(name, () => {
      it('holds no retired or known-fake ID', () => {
        for (const id of ids) {
          expect(FAKE, id).not.toContain(id)
          expect(RETIRED, id).not.toContain(base(id))
          expect(base(id), id).not.toMatch(/^claude-(3|2|instant)/)
        }
      })

      it('holds only known-good IDs for its provider', () => {
        expect(KNOWN, name).toHaveProperty(name)
        for (const id of ids) expect(KNOWN[name], id).toContain(id)
      })

      it('uses the ID shape its provider takes', () => {
        const shape = name === 'bedrock' ? BEDROCK_ID : PLAIN_ID
        for (const id of ids) expect(id).toMatch(shape)
      })

      it('resolves every alias', () => {
        expect(p.models).toHaveProperty(p.defaultModel)
        expect(Object.values(p.models)).toContain(p.defaultSmallModel)
        for (const alias of Object.keys(p.pinVars ?? {})) expect(p.models).toHaveProperty(alias)
      })

      it('defaults to Sonnet 5.5 and Haiku 5.5', () => {
        expect(base(p.models[p.defaultModel])).toBe('claude-sonnet-5-5')
        expect(base(p.defaultSmallModel)).toBe('claude-haiku-5-5')
      })
    })
  }

  it('offers the same aliases on every provider', () => {
    const aliases = providers.map(([, p]) => Object.keys(p.models).sort())
    for (const a of aliases) expect(a).toEqual(aliases[0])
  })
})
