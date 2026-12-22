# Session API

## Implemented now

- `POST /v1/sessions`: authenticated, strict request validation, configured workspace/model allowlist, durable creation intent and idempotent retries.
- `GET /v1/sessions`: cursor pagination over the personal account index.
- `GET /v1/sessions/search`: every session whose title, base repository or preview holds each word of `query`, from the Catalog's list rows alone, archived ones included, paged like the list.
- `GET /v1/sessions/:sessionId`: reads the persisted session and its active conversation's agent binding and native run state.
- `POST /v1/sessions/:sessionId/conversations/:conversationId/messages`: durable message admission to the active conversation, 202 receipt, same-ID retry recovery, and explicit reject/steer/followUp modes (reject by default).
- `GET /v1/sessions/:sessionId/operations/:operationId`: confirmed message/cancellation admission receipt lookup, for any conversation; the receipt names it.
- `POST /v1/sessions/:sessionId/conversations/:conversationId/cancel`: idempotent cancellation of a named pending input/run in the active conversation.
- `POST /v1/sessions/:sessionId/conversations/:conversationId/rewind`: cuts an entry and everything after it from the active conversation of an idle session, by forking above it and moving `runtime.conversationId` to the fork; idempotent by operation ID. The contract is in `protocol/README.md`.
- `POST /v1/sessions/:sessionId/secret-requests/:requestId`: `{ "value", "hosts" }` or `{ "decline": true }`, for `request_network_secret`. The value goes to `Credentials.setNetworkSecret` and nowhere else; the Thread stores `secretRequest:<id>` with the outcome only and delivers it through the same durable follow-up job as question answers.
- `POST /v1/sessions/:sessionId/questions/:questionId`: `{ "answers": [...] }` or `{ "decline": true }`. Delivers the answer to `ask_user_question` as one steering message; the first answer wins. A refused delivery is retried by the Thread's delivery job.
- `GET /v1/auth/login`: open in a browser to sign in with GitHub through the GitHub App. Only `GITHUB_ALLOWED_USER_ID` gets a session; it lands on `GET /v1/auth/token`, which shows the bearer token for API clients (`no-store`). Better Auth serves the rest of `/v1/auth/*`, including `POST /v1/auth/sign-out`.
- `/git/:sessionId/github.com/:owner/:repo.git/*`: the Git proxy, authenticated by a per-session capability token (not a signed-in session). Needs `PUBLIC_URL`.

Each app UUID addresses one Thread Durable Object and one real PiHarness in DO SQLite. Its conversations are addressed by Pi's own conversation ID (`src/sessions/pi.ts`); `runtime.conversationId` names the active one, the only one that takes messages, cancellations and compactions (409 `conversation_not_active` elsewhere; 404 `conversation_not_found` for an unknown ID). The current-message and current-cancellation pointers are kept per conversation. The account catalog is metadata only. PiHarness/Lifecycle manages startup and wake ownership. See [`../protocol/SOURCE-VERIFICATION.md`](../protocol/SOURCE-VERIFICATION.md) for source commits and mappings.

Client credentials: `PUT /v1/credentials/models/anthropic` with `{ "key": "…" }`, `GET` for metadata, and `DELETE` to disable access (including the Worker fallback). Authenticated, write-only, `no-store`; the private account Credentials DO retains keys across restart. Existing Threads resolve keys dynamically. Today the account is `personal`; future per-user routing must use verified server identity. No separate broker deployment.

Account: `GET /v1/account` and `GET /v1/repositories` (`src/account.ts`), authenticated and `no-store`. The account is the GitHub identity sign-in stores in the Credentials DO, plus `GITHUB_ALLOWED_USER_ID`. The repository list asks the Credentials DO for one installation token per account the App is installed on (`everyInstallationToken`, from the same cache and failure memory as the Git proxy's) and reads `GET /installation/repositories` with each in the Worker; no token reaches a response or log.

Environments: `GET /v1/environments`, `PUT`/`DELETE /v1/environments/:name`, and `PUT`/`DELETE` on `/variables/:key` and `/network-secrets/:key` under it. Authenticated and `no-store`. They live in the Credentials DO (`src/environments.ts`), keyed `env:<name>`. Network secrets are write-only; a placeholder `cloudswe_ph_<NAME>_<32 hex>` is minted on first set and kept on update. Only the `sandboxView` and `networkSwaps` RPCs leave the DO with values. Before each fresh `bash` dispatch, `syncSandbox` (`src/sandbox/egress.ts`) writes the session environment's variables and placeholders to `.cloud-swe/env.json` when their hash changed, and the supervisor merges that file into the command's environment. `set_environment_variable` lets the agent set or remove a variable, replay-safe through receipts keyed by its tool call.

**Messages, runs and tools:** a message is admitted only when the session's model is present in the registered catalog and its account credential or testing fallback is configured; otherwise it gets 503 `model_unavailable`. Reads never ask the Credentials DO. The session offers the tools in `src/tools/registry.ts`: Pi's `read`, `write`, `edit` and `bash`, run in the session's sandbox, plus `bash_background`, `bash_output`, `bash_stop`, `git_clone`, `git_set_base_repo`, `todo`, `ask_user_question`, `set_environment_variable`, `request_network_secret` and `codemode`, and `web_search` and `web_fetch` when a Firecrawl key is configured. `GET /v1/sessions/:sessionId/conversations/:conversationId/{snapshot,history,events}` project one conversation's native Pi state (any conversation; history cursors are bound to it); history is paginated oldest-to-newest within each backwards page. Entry IDs are opaque strings scoped to the session. SSE begins with a snapshot, or resumes after the entry `Last-Event-ID` or `?after=` names, then sends only what each 100 ms frame changed, with a heartbeat that reads the sandbox state; Effect scopes stop watches and heartbeats on disconnect. Historical entries have nullable app run attribution rather than an invented UUID. No model request is made during creation. Pi explicitly registers Anthropic and resolves its API key through a read-only adapter to the private Credentials DO, with ambient environment/file credentials disabled. Missing keys remain unauthenticated; no credentials are persisted in session storage. Message intents reserve a stable app run ID before dispatch and pass the operation ID to Pi. A retry reconciles Pi admission before busy/auth checks. Unresolved admission returns 503 rather than an invented receipt, and blocks new work until the original operation is retried. `mode: "steer"` uses Pi's next boundary (not immediate model interruption); `mode: "followUp"` queues FIFO, with one follow-up consumed per final boundary. Pending steers can be consumed at that same boundary. If idle, either starts normally. At most 100 native inputs may be pending; `Session.pending` exposes their modes and native status.

Each input has its own receipt/app run ID, even when Pi handles several in one generation. Cancellation resolves that ID to the saved native operation, not whichever conversation happens to be active later. Queued cancellation only withdraws that input; active/placed cancellation captures the current pending-input scope and **also withdraws those queued inputs**. The frozen scope cannot grow on retry. Each placed input is resolved to its bound native task in a Pi transaction; task handovers are re-resolved, and settled inputs never cause a conversation-wide abort. The short DO gate covers intent admission only, not waiting for model/tool interruption. Retries are checked before stale-run validation. No API key is needed to cancel already admitted work. The response and operation lookup include `restoredMessages` with queued text for the client editor, matching Pi's interactive Escape (clear/restore queues, then abort). A withdrawn question answer or secret request outcome is not restored; it is written into the conversation as a model-only notice instead. Provider stream errors/throws are replaced with generic messages before Pi checkpoints them. The transcript remains native Pi state, not a parallel application transcript. Other protocol schemas remain proposals for later routes, not native Pi decoders.

## Workspace orchestration

Workspace operations return lazy Effect values, executed at the session-creation boundary. Effect owns in-memory retries, polling, timeouts and abort propagation, not session durability. Hono, Zod contracts, PiHarness and DO persistence are unchanged.

E2B has no idempotency key, so before creating without a recorded sandbox ID the server lists sandboxes by their `cloudSweWorkspace` metadata with a five-second abort-aware deadline. E2B lists running and paused sandboxes, so a complete empty result means none exists. Only a unique match from a complete result is recoverable; ambiguous, truncated or unavailable lookups never trigger a create. Concurrent retries in the catalog share one lookup and create.

A create is one attempt with a 30-second timeout and is not retried automatically. Inspections have a five-second timeout; readiness polls at most 30 times, two seconds apart, with a one-minute overall deadline. These bounds can return 503 while provisioning continues remotely: retry the original operation ID. Aborting transport does not undo a sandbox creation.

Expected workspace failures are typed and sanitized before becoming HTTP 503 responses. `TestClock` covers retry exhaustion, deadlines and interruption without wall-clock sleeps; Docker/Miniflare tests still prove storage/restart behavior. See [`../docs/effect.md`](../docs/effect.md) for the evaluation, measured trade-offs and source examples.

## Network secrets

Transparent: code in the sandbox uses a placeholder key unchanged, and the Worker swaps in the value. Design and limits: [infra-decisions §9](../docs/infra-decisions.md#9-how-network-secrets-reach-the-outside).

**Sandbox side** (`src/sandbox/egress.ts`, `src/sandbox/egress-daemon.ts`). When `PUBLIC_URL` is set and the environment has a host, or the GitHub App is configured (which adds `api.github.com` and `uploads.github.com`), or the Worker has a `REVYL_API_KEY` (which adds `backend.revyl.ai`), the sync before a fresh command also writes `/etc/cloud-swe/egress.json` (`workerUrl`, `sessionId`, `token`, `hosts`, `hash`) as root. If `/etc/cloud-swe/setup-version` differs from `SETUP_VERSION`, one root command installs the daemon (`egress.mjs`), a per-sandbox CA (kept once made), system trust and `/etc/profile.d/cloud-swe.sh`, and restarts a respawn loop. The daemon polls its config, rewrites the `/etc/hosts` block between `# BEGIN cloud-swe network secrets` and `# END cloud-swe network secrets`, and writes the hash to `/run/cloud-swe/applied`; the command waits up to 5 s for it. The env file then also sets `NODE_EXTRA_CA_CERTS` and `DENO_CERT` (the CA), and `REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE` and `HTTPLIB2_CA_CERTS` (the combined bundle). With the GitHub App configured it also sets `GH_TOKEN=cloudswe_ph_GH_TOKEN`, and with a Revyl key `REVYL_API_KEY=cloudswe_ph_REVYL_API_KEY`: fixed placeholders, unless the environment has its own of that name. Its log, `/var/log/cloud-swe-egress.log`, holds reasons only.

**Daemon to Worker:** `${PUBLIC_URL}/net/${sessionId}/${host}${pathAndQuery}` with `X-Cloud-Swe-Network-Token` (64 hex, `netAccess` in Thread storage, bound to the workspace), `X-Cloud-Swe-Nonce` (32 hex, new per request, required except for WebSockets), `accept-encoding: identity`, and the client's headers minus hop-by-hop ones.

**Worker** (`src/sandbox/network-proxy.ts`, mounted before the body limit and sign-in): 404 for a malformed path or host, 400 without a valid nonce, 401 for a bad token or a replaced or deleted sandbox, 503 if authorization can't be checked, 403 if no network secret allows the host. On `api.github.com` and `uploads.github.com` it instead swaps `cloudswe_ph_GH_TOKEN` in `Authorization` (plain or inside Basic) for an installation token from `Credentials.githubApiToken`: the installation of the owner in a `/repos/`, `/orgs/` or `/users/<owner>` path, else of the base repo's owner, else of the signed-in account, else any. A request without the placeholder goes through untouched, and with the App installed nowhere the answer is 403. On `backend.revyl.ai` it swaps the Worker's `REVYL_API_KEY` in, after the environment's own secrets for that host. It drops `cf-*`, `x-forwarded-*`, `x-real-ip`, `true-client-ip`, `cdn-loop`, `host`, both `X-Cloud-Swe-*` headers and hop-by-hop headers, and replaces each placeholder in its secret's header only. It fetches `https://<host>` with `redirect: 'manual'` and never retries or follows a redirect: unreachable is a 502, and a 3xx (301, 302, 304 and the rest) is relayed like any other answer, so the client in the sandbox follows `Location` itself, holding only the placeholder. A reply keeps its status, drops hop-by-hop, `content-encoding` and `content-length`, and has each value replaced by `[redacted]` in its headers. A body is followed by `nonce (16 bytes) ‖ status (0 clean, 1 broken)`; HEAD, 204, 205 and 304 have none. The refusals the Worker writes itself (401, 403, 404, 503) carry that trailer with a clean status whenever the request sent a valid nonce, so the sandbox reads their reason; only a request without one (the 400) gets no trailer, and the daemon drops its connection. WebSocket upgrades are passed through with the swapped headers, also with `redirect: 'manual'` (anything but a 101 is a 502), and the 101 carries the upstream's `Sec-WebSocket-Protocol`, redacted.

## Tests (Docker by default)

From the repository root:

```sh
bun run test
```

The command builds Linux images, starts a separate non-root Docker workspace service, and runs all contract tests, TypeScript checks, Worker bundling, and HTTP integration tests inside Docker. Actual workerd/Miniflare executes the Hono Worker and SQLite Durable Objects. PiHarness is not mocked; integration tests inspect `pi_conversations` directly before and after restart. E2B mapping tests replace only the SDK's entry points (not live E2B); Docker adapter tests hit the separate running sandbox. No host workspace mount or Docker socket is given to the sandbox. It stands in for E2B: `PUT /workspaces/:id` creates one isolated directory per app workspace, idempotently, `GET /workspaces/:id` inspects it, and its pause freezes running commands until a resume continues them. A second service, `egress-sandbox`, runs the same double as root with user work as uid 1000, so `egress.test.ts` can run the egress daemon end to end against a fake provider.

Model tests intercept Anthropic transport in Miniflare (no paid calls) and exercise real Pi generation, concurrent/lost-receipt retries, busy rejection, successful/failed run projection, restart persistence, missing-credential rejection without reservation, and secret-free native entries/tasks/submissions/documents. Native control tests cover steering delivery, FIFO follow-ups, queue bounds, queued/active cancellation, cross-action conflicts, stale cancellation and restart-safe cancellation receipts.

Integration tests cover unauthorized and malformed requests, body limits, model/template allowlists, one sandbox per session, actual session creation, lost-receipt/concurrent retries, conflicting intents, pagination, unknown IDs, unavailable workspace, and full workerd restart with the same SQLite storage. Temporary test state and Compose containers are cleaned up.

### Opt in to E2B

```bash
bun run --cwd server e2b:template # once per account, and after changing the recipe
bun run --cwd server e2b:template:check # one billed sandbox: uses every tool the recipe installs
bun run test --e2b
```

All tests still execute inside Docker, and those written for E2B provision real sandboxes: `server/test/e2b-live.test.ts`, and the creation paths in `server/test/sessions.test.ts`. **This bills sandbox time**, at cents a run. They delete every sandbox they created, found by its `cloudSweWorkspace` metadata. The flag fails before starting if `E2B_API_KEY` is absent. The model is scripted, so there are no paid model calls.

### Opt in to real GitHub

```bash
bun --env-file=.env scripts/test.mjs --github # from the repository root
```

`server/test/github-live.test.ts` runs the Worker with the Docker sandbox and a scripted model, but its GitHub requests reach github.com with the real GitHub App: a session clones the public scratch repository `sudoanmol/cloud-swe-e2e` through the Git proxy and the agent pushes a branch. Then, with `gh`, it opens a pull request into a branch of the run's own, comments on it and merges it, and deletes a branch with `git push --delete`; `main` never moves. In Docker mode the sandbox is the second egress double, `github-sandbox` (`GITHUB_SANDBOX_URL`), because `gh` needs the egress daemon and must not share one with `egress.test.ts`. The test reads each outcome back through the GitHub API with an installation token from `appInstallations` and `mintInstallationToken`, then deletes its branches, even on failure, which also closes a PR left open. It is free and writes only to that repository. The flag fails before starting if `GITHUB_APP_CLIENT_ID` or `GITHUB_APP_PRIVATE_KEY` is absent; without it neither reaches the tests. Flags compose. With `--e2b --github` the sandbox is a real E2B one, which is billed: the test starts a cloudflared quick tunnel (pinned in the test image) inside the test container, uses its `trycloudflare.com` hostname as the Worker's `PUBLIC_URL`, and kills it when the test ends. It also checks the co-author trailer, which the Docker double's `noexec` workspace skips. While the tunnel is up the Worker is reachable from the internet, so the test account's bearer token is random for each test process, and a request without it gets 401. Quick tunnels get a new hostname each run, allow 200 requests in flight, carry no server-sent events and have no uptime guarantee. Every other Git test keeps the fake GitHub in every mode.

## GitHub App

Register one at <https://github.com/settings/apps/new>, then install it on the repositories agents may use. A clone of any other repo goes anonymously. Nothing in the app asks for approval (since 2026-11-28), so the App's permissions, the repositories you pick and GitHub's own branch protection and rulesets are the only limits on what agents do there. Put a ruleset on `main`: a prompt-injected agent can otherwise merge or force push.

- Callback URL: `$PUBLIC_URL/v1/auth/callback/github`. Leave "Request user authorization during installation" off.
- Webhook: off. Where it can be installed: only this account.
- Repository permissions: at least Contents read/write and Pull requests read/write, plus Metadata read (mandatory). Add whatever else agents should reach with `gh`, such as Issues, Actions or Checks: the App's permissions are the ceiling. Workflows read/write only if agents must edit `.github/workflows`.
- Account permissions: none. Commits, PRs and comments show as the app bot, and commits credit the signed-in account with a `Co-authored-by` line.

## Running/deploying the API

Use `bun run dev` for Wrangler or `bun run --cwd server deploy` for deployment. Configure the following bindings in the root `.env` locally (copy `.env.example`; `bun run dev` loads it with `--env-file`) and Wrangler secrets/configuration in production (nothing defaults to a development secret):

| Binding                                            | Meaning                                                                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`                               | Signs sign-in sessions                                                                                                            |
| `GITHUB_ALLOWED_USER_ID`                           | Numeric ID of the only GitHub account allowed in                                                                                  |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | The GitHub App's OAuth credentials, for sign-in                                                                                   |
| `GITHUB_APP_PRIVATE_KEY`                           | The GitHub App's private key as PKCS#8 PEM, for installation tokens                                                               |
| `GITHUB_TOKEN_RELAY_URL`, `GITHUB_TOKEN_RELAY_KEY` | The sign-in token relay's https base URL and key (`relay/github-token.ts`); sign-in's code exchange with GitHub goes through it   |
| `PUBLIC_URL`                                       | This Worker's base URL, for the sign-in callback, the Git proxy and `/net`                                                        |
| `WORKSPACE_TEMPLATES`                              | Comma-separated E2B template names sessions may request                                                                           |
| `WORKSPACE_BACKEND`                                | `e2b`; `docker` only inside `bun run test` (explicit, no silent fallback)                                                         |
| `MODEL_ID`                                         | The default model; must be one of `MODEL_IDS` (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`)                        |
| `ATTACHMENTS`, `ATTACHMENTS_PUBLIC_URL`            | The public image bucket and its base URL, both set in `wrangler.jsonc`                                                            |
| `DOCKER_SANDBOX_URL`, `DOCKER_SANDBOX_TOKEN`       | Docker provisioning test double, reachable from the Worker                                                                        |
| `DOCKER_SANDBOX_ROOT`                              | `1` only when the Docker double runs as root (the egress doubles); without it no egress daemon, so no network secrets and no `gh` |
| `ANTHROPIC_API_KEY`                                | Optional test fallback; overridden by client keys or an explicit disabled marker                                                  |
| `E2B_API_KEY`                                      | E2B account key; the server creates one sandbox per session                                                                       |

Tests inject these bindings directly; they do not read `.env`. A deployed Worker cannot reach your laptop's Docker Compose DNS. Use E2B for cloud deployment. Do not expose the local Docker service publicly or point the deployed Worker at localhost.

Example request (once configured, with the token from `/v1/auth/token`):

```sh
curl "$API_URL/v1/sessions" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"operationId":"e82d700b-576c-4d17-b2f5-ef33ca24c5e3"}'
```

`template` and `model` are optional: without them the session gets the first entry of `WORKSPACE_TEMPLATES` and `MODEL_ID` at `high` effort. `PATCH /v1/sessions/:sessionId` with `{"model":{"provider":"anthropic","id":"claude-opus-5-5","effort":"max"}}` changes the model and effort from the next model request. Generate the operation ID once and keep it for retries. First creation returns 201; a retry with the same body as first sent returns 200 and the same application/native session. Any other body under the same ID, including one that names a default the first left out, returns 409. No credentials appear in request bodies, session records, or responses.

This is deliberately a single personal principal, not multi-user tenancy. Signing in again keeps the same personal catalog. Creation intents persist before opening Pi; a crash after Pi opens but before indexing is repaired by retrying the original operation ID, targeting the same Thread/root.
