import { describe, it, expect, vi } from 'vitest'

// Never read this host's real worker .env.
vi.mock('../../../src/utils/inference.js', () => ({ readWorkerEnv: vi.fn(() => ({})) }))

import { chooseModel, workerProvider } from '../../../src/utils/model-choice.js'

describe('workerProvider (read like the worker reads its env)', () => {
  it.each([
    [{}, 'unknown'],
    [{ CLAUDE_PROVIDER: 'bedrock' }, 'bedrock'],
    [{ CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'http://p' }, 'bedrock'],
    [{ ANTHROPIC_BASE_URL: 'http://proxy:4000' }, 'litellm'],
    [{ ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'claude-sonnet-5-5' }, 'anthropic'],
  ])('%j -> %s', (env, provider) => {
    expect(workerProvider(env as Record<string, string>)).toBe(provider)
  })
})

// sent: the override sent to the worker (undefined = none, the worker's own model).
// warned: whether the reply carries a warning.
type Row = [string, string, 'anthropic' | 'bedrock' | 'litellm' | 'unknown', string | undefined, boolean]

// The tester's M1 table: what released callers send today, per worker provider.
const released: Row[] = [
  // CLI up to v1.3.186 and UI Triggers default: a built-in default, never sent
  ['old caller default', 'us.anthropic.claude-sonnet-4-6', 'anthropic', undefined, true],
  ['old caller default', 'us.anthropic.claude-sonnet-4-6', 'bedrock', undefined, true],
  ['old caller default', 'us.anthropic.claude-sonnet-4-6', 'litellm', undefined, true],
  ['old caller default', 'us.anthropic.claude-sonnet-4-6', 'unknown', undefined, true],
  // CLI v1.3.187 default: not a choice where the provider is unknown or a proxy
  ['CLI v1.3.187 default', 'claude-sonnet-5-5', 'unknown', undefined, true],
  ['CLI v1.3.187 default', 'claude-sonnet-5-5', 'litellm', undefined, true],
  ['CLI v1.3.187 default', 'claude-sonnet-5-5', 'anthropic', 'claude-sonnet-5-5', false],
  ['CLI v1.3.187 default', 'claude-sonnet-5-5', 'bedrock', 'claude-sonnet-5-5', false],
  // UI "Opus 4.6": a real choice
  ['UI Opus 4.6', 'us.anthropic.claude-opus-4-6-v1', 'bedrock', 'us.anthropic.claude-opus-4-6-v1', false],
  ['UI Opus 4.6', 'us.anthropic.claude-opus-4-6-v1', 'anthropic', 'claude-opus-4-6', true],
  // CLI embedded bundle after provider setup (retired)
  ['CLI embedded bundle', 'claude-sonnet-4-20250514', 'anthropic', undefined, true],
  ['CLI embedded bundle', 'claude-sonnet-4-20250514', 'bedrock', undefined, true],
  ['CLI embedded bundle', 'claude-sonnet-4-20250514', 'litellm', undefined, true],
  ['CLI embedded bundle', 'claude-sonnet-4-20250514', 'unknown', undefined, true],
  // CLI embedded bundle on Bedrock; UI dropdown "Claude Sonnet 4" (retired)
  ['UI Sonnet 4', 'us.anthropic.claude-sonnet-4-20250514-v1:0', 'anthropic', undefined, true],
  ['UI Sonnet 4', 'us.anthropic.claude-sonnet-4-20250514-v1:0', 'bedrock', undefined, true],
  ['UI Sonnet 4', 'us.anthropic.claude-sonnet-4-20250514-v1:0', 'unknown', undefined, true],
  // UI dropdown "Claude Haiku 3.5" (never existed in this form)
  ['UI Haiku 3.5', 'us.anthropic.claude-haiku-3-5-20241022-v1:0', 'anthropic', undefined, true],
  ['UI Haiku 3.5', 'us.anthropic.claude-haiku-3-5-20241022-v1:0', 'bedrock', undefined, true],
  ['UI Haiku 3.5', 'us.anthropic.claude-haiku-3-5-20241022-v1:0', 'unknown', undefined, true],
]

// A model the user clearly chose and that is valid goes through.
const chosen: Row[] = [
  ['current plain ID', 'claude-opus-5-5', 'anthropic', 'claude-opus-5-5', false],
  ['current plain ID', 'claude-opus-5-5', 'bedrock', 'claude-opus-5-5', false],
  ['current plain ID', 'claude-opus-5-5', 'litellm', 'claude-opus-5-5', false],
  ['current plain ID', 'claude-opus-5-5', 'unknown', 'claude-opus-5-5', false],
  ['padded', '  claude-opus-5-5 ', 'anthropic', 'claude-opus-5-5', false],
  ['alias', 'sonnet', 'anthropic', 'claude-sonnet-5-5', true],
  ['alias', 'sonnet', 'bedrock', 'claude-sonnet-5-5', true],
  ['current Bedrock ID', 'us.anthropic.claude-opus-5-5', 'bedrock', 'us.anthropic.claude-opus-5-5', false],
  ['current Bedrock ID', 'us.anthropic.claude-opus-5-5', 'anthropic', 'claude-opus-5-5', true],
  ['global. profile', 'global.anthropic.claude-sonnet-5-5', 'bedrock', 'global.anthropic.claude-sonnet-5-5', false],
  ['global. profile', 'global.anthropic.claude-sonnet-5-5', 'unknown', undefined, true],
  ['Bedrock ARN', 'arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc', 'bedrock',
    'arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc', false],
  ['Bedrock ARN', 'arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc', 'anthropic', undefined, true],
  ['proxy name', 'my-team-model', 'litellm', 'my-team-model', false],
  ['proxy name', 'my-team-model', 'anthropic', undefined, true],
  ['typo', 'claude-sonnet-5-6', 'anthropic', undefined, true],
]

describe('chooseModel', () => {
  for (const [what, asked, provider, sent, warned] of [...released, ...chosen]) {
    it(`${what}: '${asked}' on ${provider} -> ${sent ?? 'no override'}`, () => {
      const c = chooseModel(asked, provider)
      expect(c.model).toBe(sent)
      expect(Boolean(c.warning)).toBe(warned)
    })
  }

  it('never sends another model family', () => {
    for (const [, asked, provider] of [...released, ...chosen]) {
      const sent = chooseModel(asked, provider).model
      if (!sent || sent === asked.trim()) continue
      const family = (id: string) => /fable|opus|sonnet|haiku/.exec(id)?.[0]
      expect(family(sent), `${asked} -> ${sent}`).toBe(family(asked) ?? family(sent))
    }
  })

  it('an empty model means no override and no warning', () => {
    expect(chooseModel('  ', 'anthropic')).toEqual({})
  })
})
