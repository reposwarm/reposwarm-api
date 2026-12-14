// Runs before every test file (vitest.config.ts `setupFiles`).
// src/utils/inference.ts falls back to process.env for these keys, so a
// developer machine with Bedrock/Claude/AWS settings would change test results.
// Clear them so tests see the same empty environment as CI.
const HOST_ENV_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_MODEL',
  'MODEL_ID',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_ACCESS_KEY_ID',
  'AWS_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION'
]

for (const key of HOST_ENV_KEYS) delete process.env[key]
