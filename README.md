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
| GET | `/health` | No | Health check. Top-level `status` (and `api`) is `healthy` when DynamoDB and Temporal answer, else `degraded`; it does not look at workers. For workers read `worker.status`: `healthy` (at least one worker polled Temporal in the last 90 s; `worker.count` says how many), `stopped` (Temporal lists no worker), `unknown` (workers listed but none polled lately, or Temporal could not be read). A monitor that must see a dead worker fleet should alert on `worker.status` other than `healthy` |
| GET/POST | `/repos` | Yes | List/create repos. `url` must be a string (`400` otherwise, also from PUT and PATCH). Answers show URLs without userinfo (`user:password@`); the stored URL is kept as given, without the spaces, tabs and line breaks around an `http(s)` URL (a start drops them too; a URL with another kind of blank, such as a no-break space, is left as it is). A `url` with a raw `/`, `?` or `#` in its user or password part can read as another host with the secret in its path (`https://token/part@host/o/r` reads as host `token`); in an `http(s)` URL a `\` there counts as a `/`. POST, and PUT and PATCH when they change the URL, refuse it with `400` when, after the userinfo cut, the text read as the host has no dot (and is no IPv6 host in brackets) and an `@` is left in the path behind it (anywhere behind it when a `?` or `#` ends the host; in the query or fragment too when text with a dot follows the `@` before any `/`, `?` or `#`, as in `https://token/part?x=@host.com/o/r`; the query and fragment are read as sent too), or when the path holds `//...@`, or when the URL does not parse and that cut leaves an earlier part of the text before its last `@` (`https://u:pw/a@b.c?x//y@host/o/r`); blanks before the URL, and tabs and line breaks in it, are skipped, as the URL parser does: percent-encode the password (`%2F`, `%5C`, `%3F`, `%23`), or write an `@` that belongs to the path as `%40`. A URL that does not parse and shows none of these signs (`https://u:pw/x@host/o/r`) is not refused: its userinfo is cut whole. A `url` (or a name) in which the URL parser reads a password, or a user other than `git`, that this cut does not take out, or takes out leaving text that is no URL, is refused with `400` too: `http:`, `https:`, `ftp:`, `ws:` or `wss:` with no `//` behind it (`https:/user:password@host/o/r`, `https:user:password@host/o/r`, `https:user:password@host:8080/o/r`), or any scheme with a tab or line break between its slashes. So is text that reads `user:password@host/path` with no `//` (`user:password@github.com/o/r`, `ssh:user:password@host/o/r`; also `host:~jo@corp.com/r`, which looks the same); `git@host:path` and `ssh:git@host/path` are kept. A password with a raw `/` and no `//` before it is not recognized. Write it as `scheme://user:password@host/path`. Rows stored before keep their URL; for an `http(s)` URL, `/repos` answers and starts by name leave out those spaces, tabs and line breaks, and a `PATCH` stores it without them (a daily run with no `repos` list reads the table itself and skips a row that still has them). `source` names the URL's host: `GitHub` (github.com), `GitLab` (gitlab.com), `Bitbucket` (bitbucket.org), `AzureDevOps` (dev.azure.com, visualstudio.com), `CodeCommit`; any other host is the label sent with the repo (a sent `GitHub` is replaced), or `Git` |
| GET/PUT/DELETE | `/repos/:name` | Yes | CRUD single repo. `GET` carries `hasDocs` with the same value as that row in `GET /repos` (left out when the doc scan fails) |
| PATCH | `/repos/:name` | Yes | Change the fields sent. The row is written again with `url`, `source`, `enabled`, `status` and `lastAnalyzed` only. `url`, `enabled`, `status` and `lastAnalyzed` stay when not sent; `source` is set again from the URL's host, as for `/repos` above. Any other stored field (`lastCommit`, a field added with `PUT`) is dropped (the answer to the `PATCH` still shows `lastCommit`). A sent `name` writes the row under that name, over a row already there, and leaves the old row in place |
| POST | `/repos/discover` | Yes | Auto-discover repos (GitHub, GitLab, CodeCommit, Azure DevOps, Bitbucket) |
| GET | `/workflows` | Yes | List workflows. Paging: when there are more rows the answer has `nextPageToken`; send it back unchanged as `nextPageToken` or `pageToken` (both at once is `400`; a token that is not valid is `400`) |
| GET | `/workflows/status` | Yes | Workflow detail with the id in the query: `?id=<workflow id>` (needed, else `400`), `runId?` |
| GET | `/workflows/:id` | Yes | Workflow detail. `runId?` asks for one run (`404` when there is no such run); without it, the newest run of the id |
| GET | `/workflows/:id/history` | Yes | Event history, oldest first. `runId?` as above. A very long one ends early, and the answer then has `"truncated": true` next to `events`: after 20 of Temporal's pages (about 550 repos in one daily run), or at the first page that ends after `TEMPORAL_TIMEOUT_MS`. A page that fails, or by itself takes longer than that, is a `503`. Long texts inside events can be shortened to `[truncated]`; that does not set the field |
| POST | `/workflows/:id/terminate` | Yes | Terminate workflow. Optional `runId` (body or query) ends only that run; a closed run is 409 |
| POST | `/investigate/single` | Yes | Start investigation (`repo_name`, `repo_url?`, `model?`, `max_tokens?` 100–21000, `force?`). `chunk_size` is accepted but not used here; the answer then names it in `ignored`. `warnings` in the answer says when the `model` asked for was changed or not sent to the worker |
| POST | `/investigate/daily` | Yes | Start daily batch (`sleep_hours?` 0.1–168, default 24; `chunk_size?` 1–20, default 10; `model?`; `max_tokens?` 100–21000; `force?`), or one run per repo with `repos` (at most 50 names). With `repos`, `sleep_hours` and `chunk_size` are accepted but not used, and the answer names them in `ignored`. `warnings` as for `/investigate/single` |
| GET | `/wiki` | Yes | List documented repos |
| GET | `/wiki/:repo` | Yes | List sections. `:repo` is a registered repo name, a `host~owner~repo` name (`github.com~chalk~strip-ansi`) or the repo's URL (`https://…`, `git@host:owner/repo`, `ssh://…`). Rows registered with the same URL share their docs |
| GET | `/wiki/:repo/raw` | Yes | All sections of the repo as one markdown text (`text/markdown`) |
| GET | `/wiki/:repo/:section` | Yes | Get content |
| GET/POST | `/prompts` | Yes | List/create prompts |
| GET | `/prompts/types` | Yes | List repo types |
| GET | `/prompts/types/:type` | Yes | One repo type |
| POST | `/prompts/export` | Yes | All prompts, types and prompt versions as one JSON answer |
| POST | `/prompts/import` | Yes | Save each prompt in `prompts` (body `{ prompts: [...] }`) |
| GET/PUT/DELETE | `/prompts/:name` | Yes | CRUD prompt |
| PUT | `/prompts/:name/order` | Yes | Reorder |
| PUT | `/prompts/:name/toggle` | Yes | Enable/disable |
| PUT | `/prompts/:name/context` | Yes | Context deps |
| GET | `/prompts/:name/versions` | Yes | Version history |
| GET | `/prompts/:name/versions/:version` | Yes | One version |
| POST/PUT | `/prompts/:name/rollback` | Yes | Rollback version |
| GET/PUT | `/config` | Yes | Configuration: always the six settings (`defaultModel`, `chunkSize`, `sleepDuration`, `parallelLimit`, `tokenLimit`, `scheduleExpression`), each stored value or its default |
| GET/POST | `/tokens` | Yes | List API tokens (no token values) / create one (`label?`). The answer to `POST` shows the new token once; it is not shown again |
| DELETE | `/tokens/:id` | Yes | Revoke an API token |
| GET | `/providers` | Yes | Providers bundle (single source of truth) |
| GET | `/providers/validation` | Yes | Env var validation rules for current config |
| GET | `/workers` | Yes | List connected workers. When the API runs on ECS or Kubernetes with no worker .env, the worker is `remote: true`: status from Temporal's pollers, env not visible. A worker is `healthy` only with a poll in the last 90 s; one Temporal still lists without that is `unknown` |
| GET | `/workers/:id` | Yes | Worker detail |
| GET | `/workers/:id/env` | Yes | Worker environment variables, masked; `?reveal=true` shows credentials only when host control is on. For a remote worker every entry is `set: false`, `source: "remote worker"` (the API's own env is not shown) |
| PUT | `/workers/:id/env/:key` | Yes | Set worker env var (RepoSwarm worker settings only, one-line value) |
| DELETE | `/workers/:id/env/:key` | Yes | Delete worker env var |
| POST | `/workers/:id/inference-check` | Yes | Test LLM inference |
| POST | `/workers/:id/restart` | Yes | Restart the worker (host control) |
| GET | `/services` | Yes | List service statuses |
| GET | `/services/:name/logs` | Yes | Tail service logs |
| POST | `/services/:name/restart` | Yes | Restart a service (host control) |
| POST | `/services/:name/start` | Yes | Start a service (host control) |
| POST | `/services/:name/stop` | Yes | Stop a service (host control) |
| POST | `/services/:name/upgrade` | Yes | Upgrade service (git pull + build + restart) (host control) |
| GET | `/infrastructure` | Yes | ECS services of the cluster named in `ECS_CLUSTER_NAME`. Without that env var: `{ services: [], source: "unavailable" }` |

## One run per repository

`POST /investigate/single` (and `/investigate/daily` with `repos`) starts at most one open run per repository, also with several API processes (see **Limits** below). Every run keeps its own workflow id, `investigate-single-<name>-<unix seconds>`, as before.

- The repository is keyed by its URL: lower-case host and path, with no scheme, user, port, query, `.git`, or repeated or trailing `/`, and no leading `www.` on known git hosts. `<org>.visualstudio.com[/DefaultCollection]/<project>` keys as `dev.azure.com/<org>/<project>`. So `is-odd`, `https://github.com/o/is-odd.git` and `https://www.github.com/O/Is-Odd/` are one repository.
- If an open run of the repository exists (started by any name, by an older API, or as a daily batch child), the answer is `409 { error, workflowId, runId }`, naming the oldest open run. `workflowId` is the field the CLI reads.
- `/investigate/daily` without `repos` allows one open batch loop; a second answers 409 the same way.
- `force` only means re-run even if cached. It does not skip this check.
- A token pasted into `repo_name` is scrubbed before the name becomes part of the workflow id, and from the 409 text.
- A start whose URL (sent, or registered for the name) or `repo_name` is refused by that same rule (see `/repos`), or whose `repo_name` has the form `user:password@host:path`, is refused and starts nothing: `400` from `/investigate/single`, a `rejected` entry from `/investigate/daily`. So is a `repo_name` that `/repos` refuses for its user or password (`user:password@host/path`, `ftp://user:password@host/path`), except an `http(s)` or ssh URL: that one goes on without its user part. Such a refusal of a `repo_name` names the repo by the text behind its last `@`.
- A repository URL over 1000 bytes (UTF-8), or whose repository key is, answers `400`. The text names where the URL came from: "repo_url must be at most 1000 bytes" (sent as `repo_url`), "repo_name must be at most 1000 bytes" (no `repo_url`, and `repo_name` is the URL) or "the URL registered for '<name>' must be at most 1000 bytes" (found by name). A URL sent in the request is refused before any table call; a URL found by name is refused after the read of its row. Its key is part of a table key, which DynamoDB caps at 2048 bytes.

How it holds, with one API process or several (tasks or pods sharing one table and one Temporal):

- **One start of a repository at a time.** In each process, starts of one repository wait behind a lock. Across processes they wait behind a short **lease**: one item per repository in the DynamoDB table the API already uses (`repository_name = _lease_<repo key>`, `analysis_timestamp = -1`, so repo, wiki and prompt reads never see it), taken with a conditional write. A lease ends when its start is done, or by itself after 60 s if its holder died. A start that waits more than `START_WAIT_MS` (default 30000) answers `503` ("Another start of this repository is still in progress; nothing was started").
- **The last run is remembered until it closes.** The process, and the lease item, keep the run each start made. The next start asks Temporal (describe, no lag) whether it is still open. It is dropped only when Temporal says the run is closed or gone, never by age, so any list lag is covered. The process keeps at most 10,000 repositories (oldest dropped first).
- **The look.** The API lists open runs (visibility query `WorkflowType='…' AND ExecutionStatus='Running'`, plus `'Paused'` where the server has it) and reads each run's start input from its history, 20 at a time, cached per run. Before a 409 it asks Temporal about the matched run, so a run that just closed but is still in the list does not block the start.
- **The second look.** After a start it looks again (running runs only). If an older run of the repository is open (one the worker or another client started), it ends its own new run and answers 409 naming the older one. Runs are ordered by Temporal's start time, not a copy's clock. If the second look fails (Temporal down or rate limited, the table), the run has started: the answer is `202` naming it.
- **A run that could not be recorded.** If the lease write that records the run fails twice (hung, throttled, failing), the lease is not ended early. It runs out by itself after 60 s, and meanwhile another copy waits (then 503) instead of starting.
- **A start that outlived its lease.** If another copy took the lease while this start was in flight, the start reads the run that copy recorded and the second look keeps the older run. If that read fails, the start ends its own run and answers `503` ("…this run was stopped to avoid a duplicate. Try again.").
- **A lease take that timed out** but lands later is ended at once, so it does not hold the repository for 60 s.
- **The table is slow, busy or down.** Each table call in a start is bounded by `TEMPORAL_TIMEOUT_MS`. A hang, throttling, a 5xx, a network error, expired short-lived credentials or credentials that could not be loaded (`CredentialsProviderError`, STS `Throttling`) answer `503` "The repository table (DynamoDB) is not available right now (slow, busy or unreachable); nothing was started. Try again." A lease taken by a call that timed out ends by itself after 60 s.
- **A table that cannot hold the lease.** If the table refuses the lease for a setup reason (a `ValidationException` about the key schema, "The provided key element does not match the schema" or "…required keys … not given a value", e.g. a table keyed on `pk`; `AccessDeniedException`, a role without `dynamodb:UpdateItem`; `ResourceNotFoundException`), starts fall back to this process's guard only (the lock and the memory), so they keep working. One run per repository then holds per API copy only. The API logs one warning (at most once per 10 minutes), shows `"startLease": { "usable": false, "reason": "…" }` under `dynamodb` on `GET /health`, and tries the lease again after 10 minutes. Before it falls back, the API confirms the refusal with a take on a fixed key of its own (`_lease_#probe`): if that works, only this request fails (`502`) and the lease stays on. A server-side fault (HTTP 5xx) is transient whatever its name. A transient error never falls back, and neither does any other `ValidationException` (a key or item too large, a bad value): that one request answers `502` "The repository table (DynamoDB) rejected this request; nothing was started." and the lease stays on. Credentials the table does not accept at all (`UnrecognizedClientException`), and other table reads in a start that are refused (e.g. the repo lookup by name), answer `502` "The repository table (DynamoDB) refused the API's request; nothing was started. Check DYNAMODB_TABLE and the API role."

Which deploy templates allow the lease (reposwarm-deploy-templates main): `terraform/aws-ecs`, `terraform/aws-eks` and `terraform/docker-compose-prod` (a table keyed on `repository_name` + `analysis_timestamp`, and `dynamodb:UpdateItem` for the API role). An `aws-eks` stack built before the templates got these keys can still have a table keyed on `pk`, and then uses the fallback. The `cloudformation` and `sam` templates deploy no API. With helm alone, it depends on the table and credentials you give it. The local table the API creates itself (`DYNAMODB_ENDPOINT`) has the right keys.

**Limits.** One run per repository is not guaranteed in these cases:

- A run started outside this API (the worker's batch children, an old API, the Temporal CLI) is seen only through Temporal's visibility list, so it can race a start within the list lag.
- A start that outlives its 60 s lease (a stall of about 50 s or more, or API copies whose clocks differ by more than that) can race another copy's start. One order of that race is caught; the other can leave two runs. Keep copies' clocks in sync (NTP).
- After a run could not be recorded in its lease, another copy is held off for up to 60 s. If Temporal's list lags longer than that, a later start can miss the run.
- An install whose table cannot hold the lease (see above) is guarded per API copy only. The fallback is per copy and lasts 10 minutes once triggered: while one copy is on its fallback and another still uses the lease, the two do not see each other's starts in flight, so they can start two runs of one repository.

### When Temporal is slow or down

Every Temporal call (HTTP and gRPC), and every repository-table read a start makes, is given up after `TEMPORAL_TIMEOUT_MS` (default 10000). A start therefore always answers. One read has no such limit: the gRPC call that asks why a run failed (for `failure` in the workflow detail and in a list with `enrichFailed=true`). A refused, hung, timed-out or 5xx Temporal before the start answers `503` with a plain message and starts nothing (a hung, throttled or failing table read answers 503 "The repository table (DynamoDB) is not available right now…; nothing was started"):

```json
{ "error": "The workflow service (Temporal) did not answer; nothing was started. Try again.", "requestId": "…" }
```

If the start call itself fails with a deadline or a dropped connection, the run may still have landed, and the answer says so: `503` "…did not answer in time; the run may have started. Check the workflow list before you try again." After any failed start call (except "already started") the process remembers the id, so its next start of the repository asks Temporal about it, finds the run if it landed, and forgets it if not.

If Temporal fails after a start went through (in the second look), the answer is still `202` naming the run: it did start, and the process remembers it. Only the second look is skipped.

Temporal's rate limit on an HTTP call (`429`, e.g. `namespace rate limit exceeded`) answers `503` with `Retry-After: 2` (no `Retry-After` from `/investigate/daily` with `repos`, which names the error per repo): "The workflow service (Temporal) is busy (rate limit); nothing was started. Try again in a few seconds." On read routes the 503 texts say only that Temporal did not answer or is busy.

On a gRPC call (a start, describe or terminate) Temporal's own client tries again after a rate limit (`RESOURCE_EXHAUSTED`), with the default `TEMPORAL_TIMEOUT_MS` until the time is up. If the limit lasts that long, the answer is the `503` of a call that timed out, without `Retry-After`: a start says "the run may have started" after about 11 seconds, a terminate says after about 10 that Temporal did not answer.

A start call that fails with an answer (an internal error, any error but "already started" or a timeout) may still have created the run, so the API asks Temporal (describe by id). If the run is open, the answer is `202` naming it; if Temporal has no such run, the error's own answer; if Temporal cannot say, `503` "…the run may have started…". On `/investigate/daily` with `repos`, an entry whose run may exist has `"mayExist": true`, and if no entry started the answer is `503` "a run may have started: the workflow service failed (see runs)" with `data.status: "unknown"`, never "no run started".

A start that made a run which may be a duplicate (an older run showed up, or another copy took over its lease) ends its own run. If that terminate keeps failing (3 tries, any error), the answer is `500` naming the run, never "nothing was started": "This start made a run that may be a duplicate, and it could not be stopped: a duplicate run may be open (workflowId …, runId …)[, next to … (run …)]. Terminate one of them." 

A start makes 3 list calls: running and paused runs before the start, running runs only after it. A server without workflow pause (Temporal 1.29.7) answers `400` to the paused list; after that the API skips it for 10 minutes. Lists send `pageSize` (the name Temporal's HTTP API takes), so `GET /workflows?pageSize=N` asks Temporal for N rows.

`POST /workflows/:id/terminate` of a closed workflow answers `409` with or without `runId`.

The gRPC start carries a deadline of `TEMPORAL_TIMEOUT_MS`, so Temporal drops a start it has not taken in by then, rather than letting it land after the next start looked.

If Temporal's HTTP API refuses the API itself (`401` or `403`, e.g. an access rule in front of the Temporal UI server), starts and workflow reads answer `502`:

```json
{ "error": "The workflow service (Temporal) refused the API's request (HTTP 403); nothing was started. Check TEMPORAL_HTTP_URL and any access rule in front of it.", "requestId": "…" }
```

## Host control (`ENABLE_HOST_CONTROL`)

The routes marked "host control" start, stop, restart, upgrade or signal
processes and containers on the machine the API runs on. They are **off by
default**: they answer `403` and run nothing until you start the API with
`ENABLE_HOST_CONTROL=true` or `ENABLE_HOST_CONTROL=1`, exactly (no other
spelling, case or spaces). The read-only routes (`GET /services`,
`GET /services/:name/logs`, `GET /workers`, `GET /workers/:id`) work either way.
While it is off they run no command, except `lsof` on macOS to read a
process's directory; while it is on, `GET /services` also asks `systemctl` and
`docker ps` which manager runs each service.

**CLI local install:** until `ENABLE_HOST_CONTROL=true` is in the API's env,
`reposwarm config worker-env set --restart` (and the restart after `config git`)
only warns, so run `reposwarm restart worker` yourself; `reposwarm start`,
`stop` and `restart` still work because the CLI falls back to managing the
processes itself.

**Risk.** With it on, anyone holding an API token can stop your services,
start them again, and run `git pull`, `npm install`, `npm run build` and
`pip3 install` in the install directory (`REPOSWARM_INSTALL_DIR`, default
`~/reposwarm`). Turn it on only on a single-user machine where the API is
reachable from `localhost` alone, such as the `reposwarm` CLI local install.

What it can act on, when on:
- Only the services `api`, `worker`, `temporal`, `ui` and the workers
  `worker-1` / `investigate-worker-1`. Any other name answers `404`.
- A process only when its pid is in `<install dir>/<service>/<service>.pid`
  (the file the CLI and this API write when they start it) **and** that process
  runs in `<install dir>/<service>` **and** its command looks like that service
  (`python` for the worker, `npm` / `node` / `next` for the UI). It never
  searches the process list. Linux and macOS only.
- Containers only through `docker compose -f <install dir>/temporal/docker-compose.yml`,
  on the `temporal` service (`up -d temporal`, `stop temporal`, `up -d --force-recreate temporal`;
  a worker restart there recreates the `worker` service).
- Commands run as fixed argument lists, never through a shell, and no value
  from the request is passed to them.
- `start` answers `409` when the service already runs, so the pid file always
  names the running copy.
- The worker `.env` takes RepoSwarm worker settings only: the keys in
  `GET /providers` (known, common, provider, auth-method, pin and git-provider
  variables) plus the worker's documented settings (`WORKER_SETTINGS` in
  `src/routes/workers.ts`). `PUT /workers/:id/env/:key` answers `400` for any
  other key, and other keys already in the file are not passed to a worker the
  API starts. A worker that loads `.env` by itself still reads the whole file.
  For the UI the API drops `PATH`, `LD_*`, `DYLD_*`, `PYTHON*`, `NODE_OPTIONS`,
  `NODE_PATH`, `NPM_CONFIG_*`, `BASH_ENV`, `ENV`, `SHELL` and `IFS` from `ui/.env`.
  Each start logs the names (never the values) of the keys it left out.
- `GET /workers/:id/env` masks every value (`abcd...wxyz` or `***`).
  `?reveal=true` shows every value in full only to an authenticated caller
  while host control is on (`revealed: true`). Otherwise `?reveal=true` shows
  only known worker settings whose name is not secret-looking (model IDs,
  `CLAUDE_CODE_USE_BEDROCK`, `AWS_REGION`, `AWS_PROFILE`, ...) in full, and only
  when the value holds no `//…@` and nothing the log scrubber would hide
  (`?api_key=…`, `ghp_…`, `sk-…`). Credentials, such values, and unknown keys
  stay masked (`revealed: false`).
- A `stop` that does not end the process answers `409` and keeps the pid file.
- The API does not stop, start or restart itself (`409`); use
  `reposwarm restart api`. `upgrade api` still exits after the upgrade so a
  process manager can start the new build.

## Auth

Send `Authorization: Bearer <token>` with either:
- A valid Cognito JWT (from the user pool named in `COGNITO_USER_POOL_ID`)
- The API bearer token (from `API_BEARER_TOKEN` env var)

- The bearer token is compared as two SHA-256 digests with `crypto.timingSafeEqual`, so the compare takes the same time for any wrong token. With `API_BEARER_TOKEN` empty or unset, no bearer value matches it.
- Cognito needs both `COGNITO_USER_POOL_ID` and `COGNITO_CLIENT_ID`. With the pool set and the client unset the server does not start, so tokens issued to other app clients of the pool are not accepted.
- The `reposwarm-ui-auth` cookie is used only when there is no `Authorization` header. A `POST`, `PUT`, `PATCH` or `DELETE` signed in by the cookie alone answers `403 Cross-origin request refused` when it has an `Origin` header that is not this host (`Host` header) and not in `CORS_ORIGINS`. A request with no `Origin` header (curl, the CLI, the UI's server-side `/v1` proxy) is not checked.

### CORS

`CORS_ORIGINS` is a comma-separated list of browser origins that may call the API from another origin, e.g. `CORS_ORIGINS=https://ui.example.com,http://localhost:3001`. Each entry must be a bare origin: no path, no trailing slash; `*` and `null` are refused at start. Unset (the default), the API sends no CORS headers, so browsers can call it only from its own origin. The shipped UI does not need it: its browser code calls `/v1` on the UI's own host.

## Errors

A JSON error answer (any 4xx or 5xx) looks like this, whatever `NODE_ENV` is:

```json
{ "error": "Internal server error", "requestId": "6382dfd2-2b91-45bc-8eeb-d011182f7aff" }
```

- `requestId` is the same id as the `X-Request-Id` header, which every answer has. The server makes it; a caller-sent `X-Request-Id` is ignored. Quote it when you report a problem.
- Messages written by the routes (400, 401, 404, 409) are unchanged, e.g. `"name and url are required"`. Only `requestId` is added.
- A 5xx says `"Internal server error"`, unless the route names the failure itself, e.g. `"GitHub API error 401"` or `"Failed to restart ui"`. No answer carries a stack trace, a server file path, an upstream service's reply or a request header value.
- Request body errors get fixed text: `"Request body is not valid JSON"` (400), `"Request body is too large"` (413), `"Unsupported charset"` (415).
- The API reads a body only as JSON. A body sent with no `Content-Type: application/json` (plain `curl -d` sends a form) answers `415 "The request body was not read: send it as JSON, …"` and nothing is done. With `curl`, add `-H 'Content-Type: application/json'`. A request with no body needs no such header. `GET /health` ignores a body that is not JSON.
- An unknown route answers `404 { "error": "Not found", "requestId": … }`.
- Two answers keep their own shape: `/ask` and `/ask/arch` answer `{ "data": { "success": false, "error": … } }` (on askbox failures `data` also has `requestId`), and `GET /wiki/:repo/raw` answers a plain-text 404.
- The full detail is in the server log under the same `requestId`. There is no switch to put it in the answer; for local debugging read the log (`LOG_LEVEL=debug` for more).

Tokens are kept out of the log, best-effort: the scrubber catches only the shapes listed here, and a secret in any other shape can still reach the log.

The scrubber has fixed limits, so a caller cannot make it slow: it looks at the first 8192 characters of each string (the rest is cut, marked `…[truncated N chars]`), keeps at most 4 levels and 50 keys or items per level of a logged error, and each pattern runs in time linear in the text it looks at. A secret past those limits is cut off, not scrubbed; a token-like run cut in half at the limit is dropped whole (up to 256 chars). Per logged error, at most 500 strings and 64 KB of text are scrubbed (the rest is `[truncated]`), and at most 64 exact secret values are matched, longest first. The raw request body of a bad-JSON error is never logged.

- The logger scrubs every `err`, `error` and `detail` field of every log line: URL userinfo (`//user:pw@` and `//token@`), `Bearer`/`Basic` values, `key`/`token`/`secret`/`password`-style `name: value` or `name=value` pairs (also as `\"name\":\"value\"` inside an escaped JSON string, and also when the pair sits inside another value, e.g. `"message":"token=…"` or `url=…?api_key=…`; a secret value is hidden to the end of its run; values may be in double or single quotes), `sk-…`, `ghp_…`, `glpat-…`, `AKIA…`/`ASIA…` shapes, and the exact values of env vars whose names contain `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` or `ACCESS_KEY` or end in `_PAT` (values of 8+ chars).
- Errors logged for a request are also scrubbed of that request's bearer token and cookie values; inference errors also of the worker `.env` secrets.
- The request log holds a fixed set of fields per request: `req.id` (the requestId), `req.method`, `req.url` (path only, no query string), `res.statusCode` and `responseTime` (ms), plus pino's level, time, pid, hostname and message. No request or response headers are logged at all, so `Authorization`, `Cookie`, `Set-Cookie`, `x-api-key` and the like never reach it, and neither does a token in a query string. (`GET /health` at the root is not logged.)

Known gaps of the `name: value` scan (not claimed): a value is hidden only up to the first space, quote, backslash, comma, `;`, `&` or `}`; a value needs at least 4 characters before the first of those (`password=;x`, `"password":"my x"`, `"\\u0053…"` are missed); the separator allows at most 8 spaces and 8 backslashes on each side and no newline; a name is read as its last 64 `[A-Za-z0-9_-]` characters, so `db.password.value=x` is read as `value`; `pwd` and other names without `key`, `token`, `secret`, `password`, `passwd`, `pat` or `credential` are not secret names. A name is split into parts at `_`, `-` and camelCase; a part that is exactly one of `monkey`, `donkey`, `turkey`, `jockey`, `hockey`, `whiskey`, `keyboard`, `keyword`, `keystroke`, `path`, `pathname`, `patch`, `pattern` is dropped and the rest is tested as before, so `monkey: x` and `pathname: x` stay readable while `monkey_api_key`, `daemonKey`, `githubPatHash` and `passWord` are secret. A whole name that is a token count (`max_tokens`, `input_tokens`, `output_tokens`, `total_tokens`, `prompt_tokens`, `completion_tokens`, `used_tokens`, `tokens_used`, `tokens_in`, `tokens_out`, `tokens_count`, `tokens_total`, in any case, with or without `_`/`-`) is not secret; longer names such as `tokens_internal` or `max_tokens_secret` are. A name that is just `key` is still secret.

Workflow data is not an error answer: `GET /workflows/:id` and its history still return a failed workflow's `failure` (with the worker's `stackTrace`), which the UI shows. `failure.message` is the text of the error that ended the run. When the API cannot read it from Temporal, `failure` is left out (`LOG_LEVEL=debug` logs why).

## Docker

The image runs with `NODE_ENV=production` and holds only the runtime dependencies (`npm ci --omit=dev --ignore-scripts`) plus the built `dist/`.

Pre-built images are published on every push to `main` that changes code (a change to docs alone publishes nothing):

```bash
docker pull ghcr.io/reposwarm/api:latest
```

Or build locally:

```bash
docker build -t reposwarm-api .
docker run -p 3000:3000 \
  -e API_BEARER_TOKEN=your-token \
  -e TEMPORAL_SERVER_URL=temporal:7233 \
  -e TEMPORAL_HTTP_URL=http://temporal-ui:8080 \
  ghcr.io/reposwarm/api:latest
```

Multi-arch images available: `linux/amd64` and `linux/arm64`.

## Askbox (Architecture Queries)

The API serves as the gateway for architecture queries powered by the [askbox](https://github.com/reposwarm/reposwarm-askbox) agent:

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/ask` | Yes | Quick Q&A about RepoSwarm usage |
| POST | `/ask/arch` | Yes | Submit architecture question to askbox. Optional `model` (a model alias or ID, at most 200 characters, one line) is passed to askbox unchanged; a model askbox does not run answers `400` |
| GET | `/ask/arch` | Yes | List the questions askbox holds |
| GET | `/ask/arch/:id` | Yes | Poll askbox result; `model` is the model asked for, then the one that answered |

The `/ask/arch` endpoints do not start askbox: the API passes each request on to an askbox server that is already running at `ASKBOX_URL` (default `http://localhost:8082`). Askbox reads your arch-hub and uses the Claude Agent SDK to reason across `.arch.md` files.

## Ecosystem

| Project | Docker Image |
|---------|-------------|
| [reposwarm](https://github.com/reposwarm/reposwarm) (worker) | `ghcr.io/reposwarm/worker:latest` |
| **reposwarm-api** (this repo) | `ghcr.io/reposwarm/api:latest` |
| [reposwarm-ui](https://github.com/reposwarm/reposwarm-ui) | `ghcr.io/reposwarm/ui:latest` |
| [reposwarm-cli](https://github.com/reposwarm/reposwarm-cli) | — (binary install) |
| [reposwarm-askbox](https://github.com/reposwarm/reposwarm-askbox) | `ghcr.io/reposwarm/askbox:latest` |

All images are multi-arch (`linux/amd64` + `linux/arm64`), published automatically on every push to `main` that changes code (a change to docs alone publishes nothing).

## License

MIT
