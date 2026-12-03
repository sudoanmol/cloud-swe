# AGENTS.md

Rules for working in this repo. Read the docs below before starting; they hold everything else.

| Doc                                                  | Holds                                                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [`docs/architecture.md`](docs/architecture.md)       | Design, security boundaries, decisions and implementation status. The authority on them         |
| [`docs/mvp.md`](docs/mvp.md)                         | Delivery scope, priorities and the feature checklist                                            |
| [`docs/effect.md`](docs/effect.md)                   | Where Effect is used, and how                                                                   |
| [`docs/infra-decisions.md`](docs/infra-decisions.md) | Decisions and test results on credentials, secrets, port URLs, providers and the Git proxy      |
| [`docs/network-secrets.md`](docs/network-secrets.md) | A plain-language walkthrough of the network-secret swap. Explains the design; doesn't decide it |

**Keep them current, in the same change.** Record each decision in [Decisions](docs/architecture.md#decisions) with a date, and update status and scope rows when implementation lands. If a section goes stale, fix it rather than adding a contradicting note. Don't create other design docs. Package READMEs (`protocol/README.md`, `server/README.md`) describe their code's contracts only.

## Working rules

- **Build order:** write the protocol (`protocol/`) and its tests first, then the backend (`server/`), then its API routes. Each step ships working and tested before the next starts.
- **Stay within the release scope.** Follow the immediate priorities in [`docs/mvp.md`](docs/mvp.md). Backlog items are not instructions. Get explicit user direction before promoting V1 work into MVP, and update both documents when priorities change.
- **No backward compatibility (until turned back on):** never preserve backward compatibility in code — no read-time upgrades, record version fields, legacy decoders, fallbacks, aliases, or compatibility shims — because no client exists and no real threads exist yet. Remove old paths cleanly instead. Only preserve backward compatibility once the user explicitly marks it as needed again.
- **Open work lives in Linear,** not in GitHub issues or the README: the [Cloud SWE project](https://linear.app/anmol-hurkat/project/cloud-swe-50d5dc866033) in team `ANM`, one issue per item, labelled `Feature`. **Todo** is wanted but not started; **Backlog** is parked, left out on purpose. Read both columns (the Linear MCP's `list_issues` with `project: "Cloud SWE"`) before proposing a feature. When work is deferred or the user parks something, add an issue in the right column instead of writing a todo in a doc; mark it Done when it ships. No issue is an instruction to build: an item starts only on the user's direction.
- **GitHub:** the agent uses `gh` for everything on GitHub, and nothing needs approval (2026-11-28). Don't bring back native PR tools, approvals or a push policy without the user's direction.
- **Committing:** when assigned a feature request or spec that changes app functionality, commit atomically without asking, and list the commits at the end. Leave anything else, such as a standalone documentation change, uncommitted for review.
- **Pull requests:** the body follows [`.github/pull_request_template.md`](.github/pull_request_template.md), with **In short** written for a human skimming it.
- **E2B is the only provider:** features and live tests target E2B. Docker is a test double that mimics an E2B pause; Docker tests don't prove E2B, so say when something is verified only in Docker.
- **Pi tools:** reuse upstream tool constructors, types and durable codemode, with Pi's parallel default. Don't build a second scheduler or duplicate parameter schemas.
- **API errors:** add them only to `API_ERRORS` in `server/src/errors.ts`. Messages are plain and actionable, with no internals or upstream text.
- **Layout, enforced by lint:** one concern per file, at most 500 lines (tests exempt; fold small related files together). Server folders import one way: `workspaces`, `sandbox`, `git`, `tools`, `sessions`, each only from the ones before it; root modules (`env.ts`, `errors.ts`, `storage.ts`, `thread-store.ts`) are open to all. Every source, test and script file over 20 lines starts with a `Path:` / `Used by:` / `Purpose:` header and a blank line. `Used by:` lists the importers in the file's own tree, so tests aren't listed on the source they exercise; `{a,b}.ts` groups a folder. Root `tools/` is exempt.

## Hit every surface

The usual miss is a change that works where it was tested and is missing elsewhere. Before calling a change done, go through these and say which applied:

- **Protocol samples:** a new or changed response, event or union variant gets its sample in `protocol/fixtures/` (`pnpm --filter @cloud-swe/protocol fixtures`), which the iOS client decodes.
- **Stored records:** schemas live in `protocol/src/storage.ts`. Update them in place; do not add read-time upgrades or version fields while backward compatibility is off.
- **Model-facing text:** `server/src/prompts/` and tool descriptions reach the model, and the scripted model in `pnpm test` ignores them. Say when a change there is unverified on the real model.
- **Reverse paths:** every way in has a way out (pause and resume, approve and reject), or a recorded decision that it has none, as rewind does.
- **Docker and E2B:** say which one verified the change.
- **Models:** a change to a file a TLA+ model stands for means re-reading that model, in the same PR. See [Models](#models).

## Boundaries

Never cross these. The reasoning is in [`docs/architecture.md`](docs/architecture.md).

- **No platform credentials in a sandbox:** no Git or model credential enters its files, env vars, commands or template. Normal secrets from the session's chosen environment may. Sessions run Pi only, so no Claude credential enters a sandbox. See the credential tiers in [`docs/infra-decisions.md`](docs/infra-decisions.md).
- **Network-secret values never enter a sandbox:** the sandbox holds only placeholders, and the Worker's `/net` route swaps the value in. The daemon config's network token is a capability scoped to one sandbox, not a credential.
- **No blind re-execution:** an unknown command outcome is not success. A replayed shell tool may reattach to its saved job by ID, which is why the `bash` wrapper is `replay: 'safe'`; it must never run the command again. Never rerun a command because a request failed.
- **One authority per engine session:** never let two runtimes drive the same conversation.
- **Keys stay put:** no API returns a stored key, and no platform credential or network secret reaches a log, result or Pi record. Normal secrets are visible to the agent, so they may.
- **The attachments bucket is public:** an object's random key is its only protection, so no API, log, result or Pi record carries a key or bucket address, and nothing but attachment files goes in the bucket.
- **Real sandboxes cost money:** `pnpm test --e2b` is billed, at cents a run. Docker is enough for most changes, including small ones to what runs in a sandbox. Run live tests only when a change could pass in Docker and still break on a cloud sandbox, such as the Git proxy, the model path, other network hops or provider behavior, and list what's left afterwards. Never create snapshots automatically.
- **Never run `docker compose` directly for tests:** Compose reads the root `.env`, where `WORKSPACE_BACKEND` and the real provider keys send live tests to a real, billed account. Use `pnpm test`, which forces Docker. For a single test file, set `WORKSPACE_BACKEND=docker E2B_API_KEY=` in the same command and confirm with `docker compose config` first. If tests reached E2B, list the account's sandboxes and report what's left.

## Checks

- **Before you finish:** `pnpm lint`, `pnpm typecheck` and `pnpm test`.
- `pnpm test`: contract and integration tests inside Docker (it doesn't typecheck; run `pnpm typecheck` too), with doubles for E2B, GitHub and the model. Each flag below swaps one double for the real service, refuses to start without its variables and passes them to the tests only when on. Flags compose; run them as `node --env-file=.env scripts/test.mjs <flags>`.
  - `--e2b`: real sandboxes, billed; the suite deletes them. Needs `E2B_API_KEY` and the `cloud-swe` template (`pnpm --filter server e2b:template`). `server/test/sandbox-live.ts` holds the adapter checks E2B must pass.
  - `--github`: real GitHub on the public scratch repository `sudoanmol/cloud-swe-e2e`. Free, and it closes its PR and deletes its branches even when it fails. Needs `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_PRIVATE_KEY`. With `--e2b`, it makes the test Worker public through a quick tunnel; `server/test/github-live.test.ts` explains the limits.
  - `--anthropic`: the real model (`claude-sonnet-5-5`), billed, in `server/test/anthropic-live.test.ts` only; every other test keeps the scripted model. Needs `ANTHROPIC_API_KEY`.
- `pnpm lint`: type-aware oxlint with the vendored anti-slop plugins (`tools/oxlint/anti-slop/`, see its `UPSTREAM.md`) and this repo's own rules (`tools/oxlint/cloud-swe/`). Each rule's message says how to fix what it flags.
- `pnpm typecheck` covers `protocol`, `server` and the lint rules. `pnpm fmt` / `pnpm fmt:check` run oxfmt, `pnpm knip` finds unused files, exports and dependencies, and `pnpm leaks` runs gitleaks over all history (`brew install gitleaks`; reviewed false positives go in `.gitleaksignore`).
- `pnpm verify` checks the TLA+ models in `specs/`, and that every file a model lists still exists. See [Models](#models).
- Pre-commit runs gitleaks on staged changes, then oxfmt and `oxlint --fix` on staged files, then `pnpm lint` on everything, because a change to one file can make another file's `Used by:` stale.
- CI (`.github/workflows/ci.yml`) runs lint, typecheck, format, knip, the models, gitleaks and `pnpm test` on pull requests and `main`. On a pull request it also runs the drift check ([Models](#models)). The test job runs on two runners, each taking half the server test files (`TEST_SHARD`, Node's `--test-shard`), and reruns a failed test once ([Tests](#tests)). Every job reads the Docker layer cache, and only `main`'s first shard writes it (`compose.ci-cache-write.yaml`). A push to `main` deploys both Workers once they pass, using the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets. Pull requests only run the checks; nothing deploys them. Worker secrets stay in Cloudflare; a deploy doesn't change them.
- Local dev: `pnpm dev` loads the root `.env` (copy `.env.example`). Tests inject their own bindings and ignore `.env`.

## Models

The designs where the order of steps is the risk are written as TLA+ models in `specs/`. A model checker tries every order the steps can happen in. `pnpm verify` and CI run it. What each model found is in [Decisions](docs/architecture.md#decisions) (2026-11-29 and 2026-12-01), and the `formal-verification` skill (`.agents/skills/`) teaches how to write and read one.

- **What is modelled:** `SandboxCap.tla` is the `MAX_SANDBOXES` cap across create, resume, keep-alive and the delete sweep. `Commands.tla` is one remote command: its dispatch, its replays after a restart, interruption and the supervisor. `Inputs.tla` is how a message and a question's answer reach the agent, how a cancel takes them back, and how the next request finishes a message a crash left unresolved. Each file's header lists the code it stands for, what one step is and what it leaves out.
- **When to write one:** only where a missed ordering does real harm, such as a cap passed, a command run twice or an input lost. Everything else stays with tests. A model proves the design, not the code, so every bug a model finds also gets a test that replays its steps against the real code, as the last tests in `server/test/sandbox-cap.test.ts` do.
- **Two kinds of `.cfg`:** `Model.cfg` describes the code as it is, lists every invariant and property, and must pass. `Model.Switch.cfg` turns on one switch that brings back a fixed bug or a wrong assumption, lists only the properties that switch should break, and must fail. That shows the check can catch it. A new fix gets its own switch and `.cfg`.
- **When you change modelled code:** re-read the model against your change. If a step, its order or a guard changed, change the model in the same PR and run `pnpm verify`. If nothing it describes changed, update its "Last confirmed" line and say why in a few words.
- **The drift check is a reminder, not proof.** `scripts/verify-drift.mjs` fails a pull request that changes a file a model lists without changing the model file (`node scripts/verify-drift.mjs main` runs it locally). Any edit to the model file satisfies it, so a green check only says someone touched the file. Never change the date without the re-read.
- **The checker is everystate, pinned to an exact version** (`0.4.1`), because it is new. TLC, the reference checker, gave the same state counts on all three models (2026-12-01). Run TLC too after a large model change and before upgrading everystate: `java -cp tla2tools.jar tlc2.TLC -config Model.cfg Model.tla` in `specs/`, with the jar from the `tlaplus/tlaplus` releases. Keep every model valid for both: TLC reads `[][x \in S => …]_vars` as the start of a function, so write `[][(x \in S) => …]_vars`.
- **Some switches record a known limit, not a bug to fix on sight:** `SandboxCap.SandboxCallResumes.cfg` (on E2B a run's own file or command call resumes its paused sandbox without the Catalog, so the cap can be passed by one), and `Inputs.ClientForgetsMessage.cfg` and `Inputs.ClientForgetsCancel.cfg` (what the app must never do: drop a request it got no answer to).
- **One step** in a model of a Durable Object is the code between two calls that leave the object, such as a provider call or another object's RPC: nothing else is delivered while it waits on its own storage ([input gates](https://blog.cloudflare.com/durable-objects-easy-fast-correct-choose-three/)). Model each outside call as two steps, the far side acting and the answer arriving.
- **Fairness** (`WF_`/`SF_`) goes only to steps the server or a client following the protocol must take. A person's choice, such as pressing cancel again, gets none: the first `Inputs.tla` let every client retry forever and so passed over a lost answer.
- **Size:** keep each `.cfg` at the smallest size that shows its bugs. `SandboxCap` with two sandboxes is 3 million states and takes seconds, and one more sandbox multiplies that by hundreds. Run a bigger size by hand.

## Tests

How the server tests stay fast and free of races. A test that breaks one of these fails only on some runs, which is the hardest kind to find.

- **No test waits on a production timer.** Every server timer is an optional binding read through `timingSettings(env)` in `server/src/workspaces/settings.ts`: the command silence and stop limits, the reconcile and delivery intervals, the sandbox state cache, the Git retry delays, the sign-in code's life and the SSE heartbeat. Its default is the production value, pinned in `server/test/workspace.test.ts`. A test passes short values to its rig, as in `lifecycleRig({ COMMAND_SILENCE_MS: '2500' })`. A new timer goes there too, never a constant in its own module. The bindings exist for tests: never set them in production or add them to `.env.example`.
- **Keep shortened limits apart.** When an assertion tells two limits apart by how long something took, set them so the wrong path can't pass as well: the cancel test in `server/test/command-recovery.test.ts` uses a 1 s stop limit and a 6 s watch limit. Keep a silence limit at 2.5 s or more, because the supervisor beats every 200 ms and a loaded CI runner stalls.
- **A rule about time gets a unit test with a made-up clock,** at the production values. `judge()` takes the time as an argument, and `server/test/background-records.test.ts` tests it that way.
- **Order events with a gate, not a sleep.** `hold()` in `server/test/sandbox-cap.test.ts` holds one sandbox request, before or after the provider acts, until the test releases it. Wait for an effect with `waitFor`. A fixed sleep is only for checking that nothing happened.
- **Assert the effect, not the number of calls.** The keep-alive, reconcile and delivery jobs send their own requests, so an exact count of `POST /resume` races them. Assert the sandbox's state, and that no other sandbox was touched.
- **Tool calls in one model answer run in parallel,** so two background commands started in one step have no fixed order in `backgroundCommands` (newest `startedAt` first). Find each by its `command`, never by its place in the list.
- **An event-stream wait is bounded.** `stream.until()` fails after 10 s unless given a limit, which is less than one heartbeat, so a push the server forgot fails the test and does not arrive with the next heartbeat. Pass a longer limit only in a live test.
- **A test that expects to find nothing first proves it can find something,** as the model-key scan in `server/test/credentials.test.ts` does with a planted marker, and `PRINT_CONTROL` does for logs.
- **A crash between two writes is staged by making only the first one:** `/test/sessions/:sessionId/seed-prepared-message` in `server/test/runtime.ts` saves a message's intent without handing it to Pi.
- **CI reruns a failed test once, and a flake is still a bug.** `scripts/server-test.mjs` does it only when `CI_RETRY_FLAKES=1`, so local runs never retry. A test that passed on its second try is named in a warning and in the job summary. Fix its race. Don't raise its timeout or leave it to the retry.

## Lessons

- `cloud-swe/file-header` has no fixer: after moving a file or changing an import, rewrite the `Used by:` line by hand; `pnpm lint` prints the expected text.
- A subagent's isolated worktree starts at `main`, not at your branch: have it `git reset --hard <your tip>` before it reads or edits anything.
- Each checkout builds its own `cloud-swe-tests-<hash>-sandbox` image, which all four Compose services run, so delete it when you remove a worktree.
- Never look a cloudflared quick tunnel's hostname up before Cloudflare publishes it: whichever resolver was asked, a public DNS-over-HTTPS one included, keeps the "not found" answer for a minute or more. Wait for the record at the zone's own nameservers first, which cache nothing, as `routed` in `server/test/github-live.test.ts` does. That needs port 53 out to them.
- Never list `.env` names with `cut -d= -f1`: `GITHUB_APP_PRIVATE_KEY` spans many lines, and `cut` prints the lines without an `=` in full.
- Effect's default logger prints a formatted string, which Workers Logs can't split into fields: log a plain object with `console.error`, as `logFault` does.
- Each Catalog stamps its sandboxes with a random ID (`cloudSweCatalog`) kept in its storage, and its sweep deletes only those. Wiping a Catalog's storage (such as a reset local `.wrangler` state) gives it a new ID, so its old sandboxes are never swept: delete them by hand.
- `NetworkAccess` and `SandboxSync` are stored records defined in `server/src/sandbox/egress.ts`, not in `protocol/src/storage.ts`. `NetworkAccess` treats an unreadable row as no access (a regenerable capability).
- Workerd's console output reaches the test process's stdout, so `printed()` in `server/test/rig.ts` can assert that nothing secret, or nothing at all, was logged. Include a positive control line: `/test/sessions/:sessionId/print` makes that session's Thread print `PRINT_CONTROL`, as `server/test/sse-disconnect.test.ts` uses. Workerd prints a logged object over several lines, one field per line, so match fields with `\s+` between them.
- Killing `scripts/test.mjs` skips its `finally`, so its Compose containers keep running and the next `pnpm test` anywhere refuses to start. Let the tests container finish (`docker logs -f`), then `docker rm -f` that project's containers and `docker network rm` its network.
- A Thread RPC method that returns a `Snapshot` or `HistoryResponse` (or a `Result` of one) fails to typecheck at the stub with TS2589: return a `Response` from the Thread, built with `respond()`. The same error appears when a stub call is returned straight from a Hono handler expression: assign the stub to a variable or use an `if` first.
- Session routes run in the Worker and reach the Thread by RPC. A route that refuses a request for its body or query returns `thread.refuse(code)`, so an unknown session still answers 404 first and Pi is never started for it.
- Pi's `ConversationView.entries` puts a head marker (compaction or reset) first, with a newer ID than the entries after it: the newest entry is the highest ID, not the last element.
- Inside Workers, call an RPC stub's method through a Proxy with `Reflect.apply`; the stub sends `method.apply(...)` as a remote call named `apply`.
- Pi writes a streaming partial to `pi.live` only 100 ms after the message's first content (`partialIntervalMs`), so a model answer that finishes sooner never appears as a `live.message`. A test that needs one must make the answer stream longer than that.
- A test that expects a refusal by `Content-Length` (413 over a body limit) must send the headers and no body, as `declared` in `server/test/attachments.test.ts` does: the Worker answers without reading, and a client still writing megabytes into the closed connection fails with `EPIPE` on some runs.
- A Pi fork copies the agent configuration (`pi.agent`) but starts usage, the inbox and live state empty; `createConversation` copies nothing. Entry IDs are session-wide and only grow, so an entry ID orders events across conversations.
- Stored questions and secret requests carry `afterEntry`: spread the stored row (`{ ...stored, … }`) when rewriting one, and give a hand-built test row its `afterEntry`.
- The server tests wait on timers more than they use the CPU, so `server`'s `test` script runs at least six files at a time (a 4-CPU CI runner would otherwise run three). Re-measure before raising it: ten saved 14 s more and made CPU-heavy tests up to 6 times slower.
- Each message pushes the keep-alive job again, which replaces its pending tick, so back-to-back short runs share one final renewal. A test that waits for a renewal must wait for one after the run it cares about, not for a count across runs.
- A run's final keep-alive tick sets the same deadline as a running sandbox's (`idleTtlSeconds` is never longer than three intervals), so a test can't spot that tick by the deadline: in Docker it is the `POST /ttl` with that value (active ticks `POST /resume`), and on E2B it is the one background command check after the run ended.
- Pi's `ToolExecutionApi.conversationId` is a number: `String()` it before a schema that takes `ConversationId`.
- The Docker sandbox has no `pkill`, and a supervisor's command line holds its whole script, newlines included: match `/proc/*/cmdline` with `tr '\0\n' '  '`, as `server/test/background.test.ts` does.
- `waitFor` polls every 25 ms, which hides logic that depends on how far apart checks are. When a rule counts time between looks (silence, staleness), test it with one look after a long wait too, as the background silence tests do.
- All Docker tests share one sandbox container with a memory limit, and each background command's Node supervisor takes about 20 MB. `lifecycleRig().close()` deletes the rig's sandboxes, which kills what still runs there; a rig closed any other way leaks processes until the container runs out of memory and every later test fails.
- A test that runs `gh` or calls GitHub's API from a sandbox needs an egress double (`egress-sandbox` or `github-sandbox` in `compose.yaml`) and the binding `DOCKER_SANDBOX_ROOT: '1'`: the plain Docker double can't run the egress daemon, so without the binding the Worker sets none up. Give each test file its own double, because the daemon owns its machine's `/etc/hosts`, CA store and `:443`.
- A refusal the Worker's `/net` route writes itself (401, 403, 404) carries no end-of-body trailer, so the egress daemon drops the connection: in the sandbox it shows as `EOF` or curl's `000`, never as the message. Read `/var/log/cloud-swe-egress.log` (`trailer missing`) and call `/net` directly to see the answer.
- Never point Git at the proxy with `url.insteadOf`: `git remote -v` prints the rewritten URL, and `gh` then says no remote points to a known GitHub host. The session's Git config holds a remote helper alias instead (`remote.origin.vcs = cloud-swe`), and a test that passes Git a bare GitHub URL must write `cloud-swe::https://github.com/…`, or it reaches the real GitHub.
- The fake GitHub has no real GraphQL, so `gh pr create` and other `gh` commands that use GraphQL are proven only by `pnpm test --github`. Docker tests drive pull requests with `gh api` REST calls.
- Real sandboxes get a new tool such as `gh` only after the E2B template is rebuilt (`pnpm --filter server e2b:template`); the Docker test image has it as soon as the `Dockerfile` changes.
- `rig.r2Deletes('fail')` makes every R2 delete and list fail, in the Threads and the Catalog, until `'ok'`; a `rig.restart()` clears it, since it lives in the test entry's memory. `/test/deletions/<sessionId>` reads a session deletion's tombstone.
