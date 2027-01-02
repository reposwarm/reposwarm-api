# RepoSwarm API Server

## What To Build

A standalone REST API server for RepoSwarm — the backend that the UI, CLI, and agents all talk to.

**Stack:** TypeScript, Express 5, Vitest for tests, ESLint 9 flat config
**Runtime:** Node.js 24+
**Auth:** Dual auth — Cognito JWT validation (for UI) + Bearer token (for CLI/M2M)
**Deploy target:** ECS Fargate (ARM64), Docker

## Architecture

```
src/
├── index.ts                 # Entry point, Express app setup
├── app.ts                   # Express app factory (for testing)
├── config.ts                # Environment config
├── middleware/
│   ├── auth.ts              # Dual auth (Cognito JWT + Bearer token)
│   ├── error-handler.ts     # Global error handler
│   └── logger.ts            # Request logging (pino-http)
├── routes/
│   ├── health.ts            # GET /health (no auth)
│   ├── repos.ts             # CRUD /repos + POST /repos/discover
│   ├── workflows.ts         # /workflows (list, get, history, terminate)
│   ├── investigate.ts       # POST /investigate/single + /investigate/daily
│   ├── wiki.ts              # /wiki (list repos, sections, content)
│   ├── prompts.ts           # /prompts full CRUD + versioning + ordering + types
│   └── config.ts            # GET/PUT /config
├── services/
│   ├── dynamodb.ts          # DynamoDB operations (repos, results, prompts, config)
│   ├── temporal.ts          # Temporal client (HTTP reads + gRPC writes)
│   └── codecommit.ts        # CodeCommit discovery (BatchGetRepositories)
├── types/
│   └── index.ts             # All TypeScript interfaces
└── utils/
    └── helpers.ts           # Shared utilities
```

## Environment Variables

```
PORT=3000
AWS_REGION=us-east-1
DYNAMODB_TABLE=reposwarm-cache
TEMPORAL_SERVER_URL=reposwarm-temporal-nlb-11f3aaedbbea9cf1.elb.us-east-1.amazonaws.com:7233
TEMPORAL_HTTP_URL=http://reposwarm-temporal-nlb-11f3aaedbbea9cf1.elb.us-east-1.amazonaws.com:8233
TEMPORAL_NAMESPACE=default
TEMPORAL_TASK_QUEUE=investigate-task-queue
COGNITO_USER_POOL_ID=us-east-1_XgaUUc0TG
COGNITO_REGION=us-east-1
COGNITO_CLIENT_ID=<app client id; required when COGNITO_USER_POOL_ID is set>
CORS_ORIGINS=<optional, comma-separated browser origins; default none>
API_BEARER_TOKEN=<from Secrets Manager>
LOG_LEVEL=info
```

## Dual Authentication Middleware

Accept EITHER of these in the `Authorization` header:

1. **Cognito JWT** — validate against JWKS for pool `us-east-1_XgaUUc0TG` using `aws-jwt-verify`
2. **Static Bearer Token** — constant-time compare (SHA-256 + `timingSafeEqual`) against `API_BEARER_TOKEN` env var (for CLI/M2M)

**Logic flow:**
```
Extract token from "Authorization: Bearer <token>"
→ Try Cognito JWT validation (aws-jwt-verify)
→ If valid JWT → authenticated (set req.user with JWT claims)
→ If not valid JWT → compare against API_BEARER_TOKEN
→ If matches → authenticated (set req.user = { sub: "api-token", type: "m2m" })
→ If neither → 401 Unauthorized
```

`GET /health` is the ONLY unauthenticated endpoint.

## API Endpoints

### Health (no auth)
`GET /health` → `{ status, temporal: { connected }, dynamodb: { connected }, version }`

### Repos
- `GET /repos` — List all repos. DynamoDB scan where `analysis_timestamp=0`. **MUST paginate** (ExclusiveStartKey loop — table has 174+ items, 1MB scan limit).
- `POST /repos` — Add repo `{ name, url, source?, enabled? }`
- `GET /repos/:name` — Get single repo (DynamoDB GetItem)
- `PUT /repos/:name` — Update repo fields
- `DELETE /repos/:name` — Delete repo
- `POST /repos/discover` — Auto-discover repos from one source. Body `{ source?, org?, group?, workspace? }`; `source` is `github`, `gitlab`, `azure` (or `azuredevops`), `bitbucket` or `codecommit`. Without `source` it is the first of `GITHUB_TOKEN`, `GITLAB_TOKEN`, `AZURE_DEVOPS_PAT`, `BITBUCKET_APP_PASSWORD` that is set, else CodeCommit (`BatchGetRepositories`, batches of 25)

### Workflows
- `GET /workflows?limit=50` — List from Temporal UI HTTP API (port 8233): `GET /api/v1/namespaces/default/workflows`
- `GET /workflows/:id` — Get workflow detail from Temporal UI
- `GET /workflows/:id/history` — Get event history from Temporal UI
- `POST /workflows/:id/terminate` — Terminate via `@temporalio/client` gRPC (port 7233). Body: `{ reason?, runId? }` (`runId` also as a query value): with `runId` only that run; without it, the ID's latest run; a closed run is 409 either way; unknown is 404

### Investigate
- `POST /investigate/single` — `{ repo_name, repo_url?, model?, max_tokens? (100-21000), force? }` (camelCase also taken). Lookup repo_url from DynamoDB if not provided; 400 if none is found or it is not http(s), or if `repo_name` is blank, not a string or over 500 characters. Starts `InvestigateSingleRepoWorkflow` with `{ repo_name, repo_url, force, config_overrides?: { claude_model?, max_tokens? } }`. `chunk_size` is accepted but not forwarded (a single-repo run has no use for it) and is named in the response as `ignored`. One run per repository. Each run has its own ID, `investigate-single-<name>-<unix seconds>` (a URL start uses its URL key; `/`, `\\`, `%` and control characters become `_`). Before a start the API lists open `InvestigateSingleRepoWorkflow` runs (visibility query `WorkflowType='…' AND ExecutionStatus='Running'`), reads each one's start input for `repo_url` (history, 20 reads at a time, cached per run), and compares URL keys (host + path, lower case, NFC; no scheme, user, port, query, repeated or trailing `/`, `.git`, or leading `www.` on known git hosts; `<org>.visualstudio.com[/DefaultCollection]/p` keys as `dev.azure.com/<org>/p`). An open run of the same key answers 409 `{ error, workflowId, runId }` naming the oldest. Two starts of one name in one second collide on the ID (409). After a start the API looks again; if an older open run of the key is there, it terminates its own new run and answers 409 naming the older one. Starts of one key run one at a time: an in-process lock, then a shared lease in the DynamoDB table (item `_lease_<key>`, sort key -1; conditional UpdateItem; ends after the start, or by itself after 60 s), so this holds across several API copies; a wait over 30 s answers 503 `StartBusy`. The run each start made is kept (in the process, max 10,000 keys, and in the lease item) until Temporal (describe) says it is closed or gone, never by age, so list lag cannot let a second run through. Before a 409 or a self-terminate the matched list row is described too, so a just-closed run still in the list does not count. The gRPC start carries a deadline of `TEMPORAL_TIMEOUT_MS`. A Temporal HTTP 401/403 answers 502 naming the setup problem. A run whose lease record fails twice leaves the lease to run out (not ended). Table errors in a start: hang, throttling, 5xx or network 503 `TableUnavailable`; a setup refusal of the lease (a key-schema ValidationException, AccessDenied, ResourceNotFound) falls back to the per-process guard (one warning per 10 min, `GET /health` `dynamodb.startLease`); other setup refusals 502 `TableRefused`; any other ValidationException 502 `TableRejected` for that request only (no fallback); a setup error is confirmed by a take on `_lease_#probe` before the fallback (probe works: 502 for that request only); CredentialsProviderError 503. A URL over 1000 bytes answers 400 naming where it came from (`repo_url`, `repo_name`, or `the URL registered for '<name>'`): before any table call when it was sent in the request, after the read of its row when it was found by name. A duplicate that could not be ended answers 500 `DuplicateLeft` naming the run. A start call that fails (not already-started, not a timeout) is followed by a describe of its id: open run → 202; none → the error; unknown → 503 StartUnknown. Daily-list entries whose run may exist carry `mayExist: true` (top level 503 `data.status: "unknown"` when none started). gRPC 8 (RESOURCE_EXHAUSTED) on start, describe or terminate is tried again by Temporal's client, by default until `TEMPORAL_TIMEOUT_MS`, and then answers 503 as a timeout (a start: "may have started"), without `Retry-After`. Temporal HTTP 429 answers 503 with `Retry-After`. Any failure of the second look after a start answers 202 naming the run. The paused list is skipped 10 min after a 400 and in the second look. Lists send `pageSize`. `START_WAIT_MS` (default 30000) bounds a start's wait. Limits: runs started outside this API, a lease outlived by a ~50 s stall or clock skew, list lag over 60 s after a failed record, installs whose table cannot hold the lease (per copy, 10 min once triggered; an old aws-eks stack can still have a table keyed on `pk`). Temporal down, hung (`TEMPORAL_TIMEOUT_MS`, default 10000, on every HTTP and gRPC call but the `handle.result()` that reads why a run failed, and on the start's DynamoDB reads) or 5xx answers 503 with a plain message and starts nothing; a start call that fails with a deadline or dropped connection answers 503 saying it may have started, and any failed start call (but "already started") is remembered by id and checked on the next start. A token in `repo_name` is scrubbed before it becomes part of the id. `force` only means re-run even if cached.
- `POST /investigate/daily` — (without `repos`, an open `InvestigateReposWorkflow` answers 409 naming it, with the same second look after the start) `{ sleep_hours? (0.1-168, default 24), chunk_size? (1-20, default 10), model?, max_tokens? (100-21000), force?, repos? }`. Without `repos` (or with `null` / `[]`) starts one `InvestigateReposWorkflow` over every enabled repo with `{ force, sleep_hours, chunk_size, iteration_count: 0, claude_model?, max_tokens? }`. With a `repos` list (at most 50) it starts one `InvestigateSingleRepoWorkflow` per listed repo instead (the batch run cannot take a list), with the same checks and payload as `/investigate/single`; the reply lists each repo's `status` (`started`, `already_running`, `rejected` or `failed`, with `error`) and any `duplicates_removed`. 202 when at least one run started; when none did, 503 if the workflow service failed, else 409 if any was already running, else 400.
- `model` (`src/utils/model-choice.ts`): released CLIs and UIs send stale or Bedrock-shaped defaults, which the worker refuses. The API sends a model from the agreed table (`src/providers.json`) as the override, maps the same model to the shape the worker's provider takes (e.g. `us.anthropic.claude-sonnet-4-6` -> `claude-sonnet-4-6` on the Claude API), and sends no override for anything else (retired, unknown, wrong shape), with a `warnings` entry in the reply and a log line (the model value is cut to 100 characters there). Callers' built-in defaults are not a choice: `us.anthropic.claude-sonnet-4-6` (CLI up to v1.3.186, UI) is never sent, and `claude-sonnet-5-5` (CLI v1.3.187) is not sent when the provider is `unknown` or a proxy. The worker's provider is read from the worker `.env` the same way the worker reads it; without that file it is `unknown`, and only plain table IDs are sent (they work on the Claude API, and on Bedrock, where the worker picks the inference profile of its region). The guess can be wrong when that file is stale: the worker reads only its process env. On Bedrock, other region prefixes (`global.`, `eu.`) of a table model and Bedrock ARNs are sent as given; on a LiteLLM proxy, names without `claude`/`anthropic` are sent as given.
- `force` takes the values pydantic takes: `true`/`false`, `1`/`0`, and strings such as `"true"`, `"false"`, `"yes"`, `"no"`.
- Payload shapes must match the worker's pydantic models (`src/models/workflows.py` in reposwarm/reposwarm): pydantic drops unknown keys silently. `tests/contract/` checks them against `worker-request-fields.json`; refresh it with `tests/contract/refresh_worker_fields.py` when the worker changes. Bad values get a 400 with the worker's limits.

### Wiki
- `GET /wiki` — Aggregate `_result_*` entries, group by repo, return `[{ name, sectionCount, lastUpdated, highlights }]` sorted by lastUpdated desc. **MUST paginate scans.**
- `GET /wiki/:repo` — List sections for a repo (scan `_result_{repo}_*` entries)
- `GET /wiki/:repo/:section` — Get section markdown content

### Prompts
- `GET /prompts?type=<type>` — List prompts in execution order (base + type-specific if type given)
- `POST /prompts` — Create prompt `{ name, content, description, order?, type?, context? }`. Stores as `_prompt_{name}` with SK=0. Creates version 1.
- `GET /prompts/:name` — Get prompt with content + context deps + current version
- `PUT /prompts/:name` — Update content `{ content, message? }`. Creates new version (SK=version_number).
- `DELETE /prompts/:name` — Delete prompt entry
- `PUT /prompts/:name/order` — `{ position: number }`
- `PUT /prompts/:name/toggle` — `{ enabled: boolean }`
- `PUT /prompts/:name/context` — `{ context: [{ type: "step", val: "step_name" }] }`
- `GET /prompts/:name/versions` — List all versions (query SK > 0, sorted desc)
- `GET /prompts/:name/versions/:version` — Get specific version
- `POST /prompts/:name/rollback` — `{ toVersion: number }`. Copies old version content as new version.
- `GET /prompts/types` — List repo types
- `GET /prompts/types/:type` — Get type config (detection patterns + additional prompts)
- `POST /prompts/export` — Returns full JSON export of all prompts + types
- `POST /prompts/import` — Import from JSON

### Config
- `GET /config` — Current config
- `PUT /config` — Update config fields; only `defaultModel`, `chunkSize`, `sleepDuration`, `parallelLimit`, `tokenLimit`, `scheduleExpression` (any other key, or a body that is not an object, is 400 and nothing is saved)

## DynamoDB Schema (table: reposwarm-cache)

Keys: `repository_name` (S, HASH) + `analysis_timestamp` (N, RANGE)

| Item | PK | SK | Fields |
|------|----|----|--------|
| Repo | `{name}` | `0` | url, source, enabled, status, lastAnalyzed |
| Result | `_result_{repo}_{step}_{commit}_{ver}` | `{ts}` | step_name, result_content, created_at |
| Prompt | `_prompt_{name}` | `0` | content, order, description, type, context, version, enabled |
| Prompt Version | `_prompt_{name}` | `{ver}` | content, message, createdBy, createdAt |
| Prompt Type | `_prompt_type_{type}` | `0` | extends, additional_prompts, detection_patterns |

## Tests (Vitest + supertest)

Every route needs:
- Happy path
- Auth rejection (no token → 401)
- Auth with Cognito JWT (mock aws-jwt-verify)
- Auth with bearer token
- Validation errors (400)
- Service errors (500)
- For prompts: ordering, versioning, rollback, context dependencies

Mock all AWS SDK calls and Temporal client. Use supertest for HTTP assertions.

**Target: 100+ tests minimum.**

## Docker & Build

Dockerfile: multi-stage, node:24-alpine, non-root user, HEALTHCHECK.

buildspec.yml for CodeBuild:
```yaml
version: 0.2
env:
  variables:
    ECR_REPO: 194908539076.dkr.ecr.us-east-1.amazonaws.com/reposwarm-api
phases:
  install:
    runtime-versions:
      nodejs: 24
  pre_build:
    commands:
      - cd $CODEBUILD_SRC_DIR
      - npm ci
      - npm run lint
      - npm test
      - aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin $ECR_REPO
  build:
    commands:
      - cd $CODEBUILD_SRC_DIR
      - docker build -t $ECR_REPO:$CODEBUILD_RESOLVED_SOURCE_VERSION -t $ECR_REPO:latest .
      - docker push $ECR_REPO:$CODEBUILD_RESOLVED_SOURCE_VERSION
      - docker push $ECR_REPO:latest
  post_build:
    commands:
      - cd $CODEBUILD_SRC_DIR
      - printf '{"ImageURI":"%s"}' $ECR_REPO:$CODEBUILD_RESOLVED_SOURCE_VERSION > imageDetail.json
artifacts:
  files:
    - imageDetail.json
```

## RULES
- Express 5 (not 4)
- ESLint 9 flat config
- All handlers async with try/catch + next(error)
- Response: `{ data }` success, `{ error, details? }` failure
- pino for structured JSON logging
- pino-http for request logging
- Health must be <100ms and unauthenticated
- ALL DynamoDB scans MUST paginate
- Temporal: HTTP GET for reads, gRPC SDK for writes
- Snake_case for Temporal workflow inputs
- No hardcoded secrets
- node:24-alpine Docker, non-root
