# Server

One Bun process that serves the session API over SQLite and local files. The design, the storage layout and what happens at a start or a stop are in [`architecture.md`](../docs/architecture.md#running-the-server); the route table and the rules clients rely on are in [`protocol/README.md`](../protocol/README.md). This file holds how the parts behave and how to run them.

## Sessions

`src/sessions/registry.ts` keeps one controller per session, and the controller (`src/sessions/controller.ts`) is the only thing that uses the session's Pi harness (`src/pi-harness.ts`). A session's conversations are addressed by Pi's own conversation ID; `runtime.conversationId` names the active one, the only one that takes messages, cancellations and compactions (409 `conversation_not_active` elsewhere; 404 `conversation_not_found` for an unknown ID). Requests that change a session go through one lock per session, so intents are written one at a time. Listing and searching read `state.db` and open no session.

- **Creation** saves its intent before anything is made, so a retry with the same operation ID finishes the same session. An intent outlives a deleted session, so a late retry can't make it again.
- **Rewind** cuts an entry and everything after it from the active conversation of an idle session, by forking above it and moving `runtime.conversationId` to the fork; idempotent by operation ID.
- **Answers** to `ask_user_question` and `request_network_secret` are saved first and then sent to the agent as a steering message. One that can't be admitted is tried again every 15 seconds, after a restart too. A secret's value goes to the environment and nowhere else.

**Messages, runs and tools:** a message is admitted when its provider has a key (503 `model_unavailable` otherwise, naming the provider) and Pi still knows the session's model (400 `unknown_model` otherwise); a chat on a model that has left `MODEL_IDS` keeps running. The session offers the tools in `src/tools/registry.ts`: Pi's `read`, `write`, `edit` and `bash`, run in the session's sandbox, plus `bash_background`, `bash_output`, `bash_stop`, `git_clone`, `git_set_base_repo`, `todo`, `ask_user_question`, `set_environment_variable`, `request_network_secret` and `codemode`, and `web_search` and `web_fetch` when a Firecrawl key is configured. `GET /v1/sessions/:sessionId/conversations/:conversationId/{snapshot,history,events}` project one conversation's native Pi state (any conversation; history cursors are bound to it); history is paginated oldest-to-newest within each backwards page. Entry IDs are opaque strings scoped to the session. SSE begins with a snapshot, or resumes after the entry `Last-Event-ID` or `?after=` names, then sends only what each 100 ms frame changed, with a heartbeat that reads the sandbox state; Effect scopes stop watches and heartbeats on disconnect. Historical entries have nullable app run attribution rather than an invented UUID. No model request is made during creation. Pi gets the three providers with a read-only credential store over `src/credentials.ts`; its own environment and file lookup is off. Missing keys remain unauthenticated; no credentials are persisted in session storage. Message intents reserve a stable app run ID before dispatch and pass the operation ID to Pi. A retry reconciles Pi admission before busy/auth checks. Unresolved admission returns 503 rather than an invented receipt, and blocks new work until the original operation is retried. `mode: "steer"` uses Pi's next boundary (not immediate model interruption); `mode: "followUp"` queues FIFO, with one follow-up consumed per final boundary. Pending steers can be consumed at that same boundary. If idle, either starts normally. At most 100 native inputs may be pending; `Session.pending` exposes their modes and native status.

Each input has its own receipt/app run ID, even when Pi handles several in one generation. Cancellation resolves that ID to the saved native operation, not whichever conversation happens to be active later. Queued cancellation only withdraws that input; active/placed cancellation captures the current pending-input scope and **also withdraws those queued inputs**. The frozen scope cannot grow on retry. Each placed input is resolved to its bound native task in a Pi transaction; task handovers are re-resolved, and settled inputs never cause a conversation-wide abort. The session's admission lock covers intent admission only, not waiting for model/tool interruption. Retries are checked before stale-run validation. No API key is needed to cancel already admitted work. The response and operation lookup include `restoredMessages` with queued text for the client editor, matching Pi's interactive Escape (clear/restore queues, then abort). A withdrawn question answer or secret request outcome is not restored; it is written into the conversation as a model-only notice instead. Provider stream errors/throws are replaced with generic messages before Pi checkpoints them. The transcript is Pi's own state; the only copy is each message's text, for lists and search.

## Account, keys and environments

- **Model keys:** `PUT /v1/credentials/models/:provider` with `{ "key": "…" }`, `GET` for metadata, `DELETE` to disable access, the fallback in the server's settings included. Open chats use a new key from their next model request.
- **Account:** `GET /v1/account` answers from the GitHub identity that sign-in stored, plus `GITHUB_ALLOWED_USER_ID`. `GET /v1/repositories` asks for one installation token per account the App is installed on, from the same cache and failure memory as a sandbox's, and reads `GET /installation/repositories` with each; no token reaches a response or log.
- **Environments** (`src/environments.ts`): each is one sealed record. Network secrets are write-only; a placeholder `cloudswe_ph_<NAME>_<32 hex>` is made on first set and kept on update. `PUT` takes only the key; `requestNetworkAccess` decides whether an agent's request needs the user, and applies a new header for allowed hosts at once. `sandboxView` (variables and placeholders) and `networkHeaders` (finished headers) are the only two functions that return values. `set_environment_variable` lets the agent set or remove a variable, safe to replay through receipts keyed by its tool call.

All of these are `no-store`.

## Workspaces

Workspace operations return lazy Effect values ([where Effect is used](../docs/effect.md)).

E2B has no idempotency key, so before creating without a recorded sandbox ID the server lists sandboxes by their `cloudSweWorkspace` metadata with a five-second deadline. E2B lists running and paused sandboxes, so a complete empty result means none exists. Only a unique match from a complete result is recoverable; ambiguous, truncated or unavailable lookups never trigger a create. Concurrent retries share one lookup and create.

A create is one attempt with a 30-second timeout and is not retried automatically. Inspections have a five-second timeout; readiness polls at most 30 times, two seconds apart, with a one-minute overall deadline. These bounds can return 503 while provisioning continues remotely: retry the original operation ID. Aborting transport does not undo a sandbox creation.

## Network secrets and GitHub access

Code in the sandbox uses a placeholder key unchanged, and E2B sets the real header outside it. Design and limits: [infra-decisions §9](../docs/infra-decisions.md#9-how-network-secrets-reach-the-outside); a walkthrough: [network-secrets.md](../docs/network-secrets.md).

**Sync** (`src/sandbox/sync.ts`): before each fresh command, `syncSandbox` compares the session's environment with the session's `sandbox_sync` column, which holds hashes and the GitHub account and expiry, never a value. A changed env file is written through the files API and moved into place, and the supervisor merges it into the command's environment. Changed headers, or a GitHub token that is due, go to the provider in one `setHeaders` call that replaces the sandbox's whole rule set. `resyncSandbox` does the same with no command starting, from each keep-alive tick and client read, so a deleted secret stops being sent within a tick while the agent works. A failure never blocks the command: it runs with an `environment_stale` or `github_unavailable` warning.

**Headers** (`networkHeaders`): one finished header per host and secret, from its `header` and `format` (`{key}` or `{base64}`, `Bearer {key}` by default for `Authorization` and `{key}` for any other header). GitHub's are `Authorization: Basic x-access-token:<installation token>` on `github.com` and `*.github.com`, and `GH_TOKEN` holds the fixed placeholder `cloudswe_ph_GH_TOKEN`. With a `GH_TOKEN` or `GITHUB_TOKEN` variable in the environment, only `github.com` gets one.

**Providers:** E2B takes them as `network.rules` (`src/workspaces/e2b.ts`), and the Docker double as `PUT /headers`, applied by its own HTTPS proxy (`test/sandbox-network.ts`).

## Tests

```sh
bun run test # from the repository root
```

It builds the Linux image, starts the sandbox double as its own non-root service and runs the protocol, lint-rule and server tests in a second container. Each server test starts the real server in the test's own process, with a data folder of its own, and replaces `fetch` for calls that would leave for the internet. Pi is not mocked: model requests are answered by a scripted provider, and tests read Pi's own tables before and after a restart.

The double stands in for E2B: `PUT /workspaces/:id` creates one isolated directory per workspace, idempotently, `GET /workspaces/:id` inspects it, and its pause freezes running commands until a resume continues them. It also stands in for E2B's header rules: an HTTPS proxy with a certificate of its own sets the headers on the way out, and hands a test's hosts to that test. It gets no host folder and no Docker socket.

What each live flag swaps in, needs and costs is in [Test flags](AGENTS.md#test-flags).

## GitHub App

Register one at <https://github.com/settings/apps/new>, then install it on the repositories agents may use. A clone of any other repo goes anonymously. Nothing in the app asks for approval (since 2026-11-28), so the App's permissions, the repositories you pick and GitHub's own branch protection and rulesets are the only limits on what agents do there. Put a ruleset on `main`: a prompt-injected agent can otherwise merge or force push.

- Callback URL: `$APP_URL/v1/auth/callback/github`. Leave "Request user authorization during installation" off.
- Webhook: off. Where it can be installed: only this account.
- Repository permissions: at least Contents read/write and Pull requests read/write, plus Metadata read (mandatory). Add whatever else agents should reach with `gh`, such as Issues, Actions or Checks: the App's permissions are the ceiling. Workflows read/write only if agents must edit `.github/workflows`.
- Account permissions: none. Commits, PRs and comments show as the app bot, and commits credit the signed-in account with a `Co-authored-by` line.

## Running it

`bun run dev` starts the server on `http://localhost:8787` with the root `.env`. Every setting is described in [`.env.example`](../.env.example) and read by `src/env.ts`, which stops the start when one is missing or malformed, naming it but not its value. Tests set their own.

```sh
curl "$APP_URL/v1/sessions" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"operationId":"e82d700b-576c-4d17-b2f5-ef33ca24c5e3"}'
```

The token is what the browser shows after signing in at `$APP_URL/v1/auth/login`. `template` and `model` are optional: without them the session gets the first entry of `WORKSPACE_TEMPLATES` and `MODEL_ID` at `high` effort. `PATCH /v1/sessions/:sessionId` with `{"model":{"provider":"anthropic","id":"claude-opus-5-6","effort":"max"}}` changes the model and effort from the next model request. Generate the operation ID once and keep it for retries: the first creation returns 201, and a retry with the same body returns 200 and the same session. Any other body under the same ID, including one that names a default the first left out, returns 409.

This is one person's server, not multi-user tenancy: every signed-in client sees the same sessions.
