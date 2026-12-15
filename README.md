# RepoSwarm API Server

Standalone REST API server for RepoSwarm — the backend that the UI, CLI, and agents all talk to.

## Stack
- **Runtime:** Node.js 24+, TypeScript, Express 5
- **Auth:** Cognito JWT (UI) + Bearer token (CLI/M2M)
- **Storage:** DynamoDB (`reposwarm-cache`)
- **Workflows:** Temporal (gRPC + HTTP)
- **Deploy:** ECS Fargate (ARM64)

## Quick Start

```bash
npm install
npm run dev     # Development with hot reload
npm test        # Run tests
npm run build   # Compile TypeScript
npm start       # Production
```

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | No | Health check |
| GET/POST | `/repos` | Yes | List/create repos |
| GET/PUT/DELETE | `/repos/:name` | Yes | CRUD single repo |
| POST | `/repos/discover` | Yes | Auto-discover repos (GitHub, GitLab, CodeCommit, Azure DevOps, Bitbucket) |
| GET | `/workflows` | Yes | List workflows |
| GET | `/workflows/:id` | Yes | Workflow detail |
| GET | `/workflows/:id/history` | Yes | Event history |
| POST | `/workflows/:id/terminate` | Yes | Terminate workflow |
| POST | `/investigate/single` | Yes | Start investigation (`repo_name`, `repo_url?`, `model?`, `max_tokens?`, `force?`) |
| POST | `/investigate/daily` | Yes | Start daily batch (`sleep_hours?`, `chunk_size?`, `model?`, `max_tokens?`, `force?`), or one run per repo with `repos` |
| GET | `/wiki` | Yes | List documented repos |
| GET | `/wiki/:repo` | Yes | List sections |
| GET | `/wiki/:repo/:section` | Yes | Get content |
| GET/POST | `/prompts` | Yes | List/create prompts |
| GET/PUT/DELETE | `/prompts/:name` | Yes | CRUD prompt |
| PUT | `/prompts/:name/order` | Yes | Reorder |
| PUT | `/prompts/:name/toggle` | Yes | Enable/disable |
| PUT | `/prompts/:name/context` | Yes | Context deps |
| GET | `/prompts/:name/versions` | Yes | Version history |
| POST | `/prompts/:name/rollback` | Yes | Rollback version |
| GET/PUT | `/config` | Yes | Configuration |
| GET | `/providers` | Yes | Providers bundle (single source of truth) |
| GET | `/providers/validation` | Yes | Env var validation rules for current config |
| GET | `/workers` | Yes | List connected workers |
| GET | `/workers/:id` | Yes | Worker detail |
| GET | `/workers/:id/env` | Yes | Worker environment variables |
| POST | `/workers/:id/env/:key` | Yes | Set worker env var |
| DELETE | `/workers/:id/env/:key` | Yes | Delete worker env var |
| POST | `/workers/:id/inference-check` | Yes | Test LLM inference |
| GET | `/services` | Yes | List service statuses |
| GET | `/services/:name/logs` | Yes | Tail service logs |
| POST | `/services/:name/restart` | Yes | Restart a service |
| POST | `/services/:name/stop` | Yes | Stop a service |
| POST | `/services/:name/upgrade` | Yes | Upgrade service (git pull + build + restart) |

## Auth

Send `Authorization: Bearer <token>` with either:
- A valid Cognito JWT (from `us-east-1_XgaUUc0TG`)
- The API bearer token (from `API_BEARER_TOKEN` env var)
# Auto-trigger test 19:30

## Errors

A JSON error answer (any 4xx or 5xx) looks like this, whatever `NODE_ENV` is:

```json
{ "error": "Internal server error", "requestId": "6382dfd2-2b91-45bc-8eeb-d011182f7aff" }
```

- `requestId` is the same id as the `X-Request-Id` header, which every answer has. The server makes it; a caller-sent `X-Request-Id` is ignored. Quote it when you report a problem.
- Messages written by the routes (400, 401, 404, 409) are unchanged, e.g. `"name and url are required"`. Only `requestId` is added.
- A 5xx says `"Internal server error"`, unless the route names the failure itself, e.g. `"GitHub API error 401"` or `"Failed to restart ui"`. No answer carries a stack trace, a server file path, an upstream service's reply or a request header value.
- Request body errors get fixed text: `"Request body is not valid JSON"` (400), `"Request body is too large"` (413), `"Unsupported charset"` (415).
- An unknown route answers `404 { "error": "Not found", "requestId": … }`.
- Two answers keep their own shape: `/ask` and `/ask/arch` answer `{ "data": { "success": false, "error": … } }` (on askbox failures `data` also has `requestId`), and `GET /wiki/:repo/raw` answers a plain-text 404.
- The full detail is in the server log under the same `requestId`. There is no switch to put it in the answer; for local debugging read the log (`LOG_LEVEL=debug` for more).

Tokens are kept out of the log, best-effort: the scrubber catches only the shapes listed here, and a secret in any other shape can still reach the log.

The scrubber has fixed limits, so a caller cannot make it slow: it looks at the first 8192 characters of each string (the rest is cut, marked `…[truncated N chars]`), keeps at most 4 levels and 50 keys or items per level of a logged error, and each pattern runs in time linear in the text it looks at. A secret past those limits is cut off, not scrubbed; a token-like run cut in half at the limit is dropped whole (up to 256 chars). Per logged error, at most 500 strings and 64 KB of text are scrubbed (the rest is `[truncated]`), and at most 64 exact secret values are matched, longest first. The raw request body of a bad-JSON error is never logged.

- The logger scrubs every `err`, `error` and `detail` field of every log line: URL userinfo (`//user:pw@` and `//token@`), `Bearer`/`Basic` values, `key`/`token`/`secret`/`password`-style `name: value` or `name=value` pairs (also as `\"name\":\"value\"` inside an escaped JSON string, and also when the pair sits inside another value, e.g. `"message":"token=…"` or `url=…?api_key=…`; a secret value is hidden to the end of its run; values may be in double or single quotes), `sk-…`, `ghp_…`, `glpat-…`, `AKIA…`/`ASIA…` shapes, and the exact values of env vars whose names contain `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` or `ACCESS_KEY` or end in `_PAT` (values of 8+ chars).
- Errors logged for a request are also scrubbed of that request's bearer token and cookie values; inference errors also of the worker `.env` secrets.
- The request log holds a fixed set of fields per request: `req.id` (the requestId), `req.method`, `req.url` (path only, no query string), `res.statusCode` and `responseTime` (ms), plus pino's level, time, pid, hostname and message. No request or response headers are logged at all, so `Authorization`, `Cookie`, `Set-Cookie`, `x-api-key` and the like never reach it, and neither does a token in a query string. (`GET /health` at the root is not logged.)

Known gaps of the `name: value` scan (not claimed): a value is hidden only up to the first space, quote, backslash, comma, `;`, `&` or `}`; a value needs at least 4 characters before the first of those (`password=;x`, `"password":"my x"`, `"\\u0053…"` are missed); the separator allows at most 8 spaces and 8 backslashes on each side and no newline; a name is read as its last 64 `[A-Za-z0-9_-]` characters, so `db.password.value=x` is read as `value`; `pwd` and other names without `key`, `token`, `secret`, `password`, `passwd`, `pat` or `credential` are not secret names.

Workflow data is not an error answer: `GET /workflows/:id` and its history still return a failed workflow's `failure` (with the worker's `stackTrace`), which the UI shows.

## Docker

The image runs with `NODE_ENV=production` and holds only the runtime dependencies (`npm ci --omit=dev --ignore-scripts`) plus the built `dist/`.

Pre-built images are published on every push to `main`:

```bash
docker pull ghcr.io/reposwarm/api:latest
```

Or build locally:

```bash
docker build -t reposwarm-api .
docker run -p 4000:4000 \
  -e API_BEARER_TOKEN=your-token \
  -e TEMPORAL_ADDRESS=temporal:7233 \
  ghcr.io/reposwarm/api:latest
```

Multi-arch images available: `linux/amd64` and `linux/arm64`.

## Askbox (Architecture Queries)

The API serves as the gateway for architecture queries powered by the [askbox](https://github.com/reposwarm/reposwarm-askbox) agent:

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/ask` | Yes | Quick Q&A about RepoSwarm usage |
| POST | `/ask/arch` | Yes | Submit architecture question to askbox |
| GET | `/ask/arch/:id` | Yes | Poll askbox result |

The `/ask/arch` endpoint runs the askbox Docker container against your arch-hub, using the Claude Agent SDK to reason across `.arch.md` files.

## Ecosystem

| Project | Docker Image |
|---------|-------------|
| [reposwarm](https://github.com/reposwarm/reposwarm) (worker) | `ghcr.io/reposwarm/worker:latest` |
| **reposwarm-api** (this repo) | `ghcr.io/reposwarm/api:latest` |
| [reposwarm-ui](https://github.com/reposwarm/reposwarm-ui) | `ghcr.io/reposwarm/ui:latest` |
| [reposwarm-cli](https://github.com/reposwarm/reposwarm-cli) | — (binary install) |
| [reposwarm-askbox](https://github.com/reposwarm/reposwarm-askbox) | `ghcr.io/reposwarm/askbox:latest` |

All images are multi-arch (`linux/amd64` + `linux/arm64`), published automatically on every push to `main`.

## License

MIT
