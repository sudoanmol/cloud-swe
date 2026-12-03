# AGENTS.md

Rules for working in this repo that no check can catch. Lint, typecheck, the tests and the TLA+ models enforce the rest, and their messages say how to fix what they flag.

[`docs/architecture.md`](docs/architecture.md) holds why the design is shaped as it is and the limits tests don't catch; [`protocol/README.md`](protocol/README.md) holds the rules every client follows. Change them in the same commit as the code they describe, and fix a stale line rather than adding a contradicting one.

## Working rules

- **Build order:** protocol (`protocol/`) and its tests first, then the server (`server/`), then its routes. Each step ships working and tested.
- **Scope lives in Linear,** in the [Cloud SWE project](https://linear.app/anmol-hurkat/project/cloud-swe-50d5dc866033) (team `ANM`, label `Feature`): **Todo** is wanted, **Backlog** is parked on purpose. No issue is an instruction; build only on the user's direction. When work is deferred or parked, file it there instead of writing a todo in a doc, and mark it Done when it ships.
- **No backward compatibility** until the user turns it back on: no client and no real threads exist yet. Change stored records (`protocol/src/storage.ts`) in place; no read-time upgrades, legacy decoders, fallbacks, aliases or shims.
- **Commits:** for a change to app behavior, commit atomically without asking and list the commits at the end; put the why of a decision in the commit body. Leave a standalone documentation change uncommitted for review.
- **Pull requests:** the body follows `.github/pull_request_template.md`, with **In short** written for a human skimming it. The agent uses `gh` for everything on GitHub; nothing there needs approval.
- **E2B is the only provider.** Docker is a test double that mimics an E2B pause, and passing in Docker doesn't prove E2B: say which one verified a change.
- **Pi tools:** reuse upstream tool constructors, types and durable code mode, with Pi's parallel default. Don't build a second scheduler or duplicate parameter schemas.
- **API errors** are added only to `API_ERRORS` in `server/src/errors.ts`, in plain, actionable words with no internals or upstream text.
- **Model-facing text** (`server/src/prompts/`, tool descriptions) is ignored by the scripted model in `pnpm test`: say when a change there is unverified on the real model.
- **Reverse paths:** every way in has a way out (pause and resume, approve and reject), or a recorded reason it has none, as rewind does.

## Boundaries

Never cross these; tests rarely catch a broken one.

- **No platform credentials in a sandbox:** no Git or model credential enters its files, env vars, commands or template. Normal secrets from the session's environment may. Sessions run Pi only, so no Claude credential enters one.
- **Network-secret values never enter a sandbox:** it holds placeholders, and the Worker's `/net` route swaps the value in. The daemon's network token is a capability scoped to one sandbox, not a credential.
- **No blind re-execution:** an unknown command outcome is not success. A replayed `bash` call may reattach to its saved job by ID (why it is `replay: 'safe'`); it must never run the command again. Never rerun a command because a request failed.
- **One authority per engine session:** never let two runtimes drive the same conversation.
- **Keys stay put:** no API returns a stored key, and no platform credential or network secret reaches a log, result or Pi record. Normal secrets are visible to the agent.
- **The attachments bucket is public:** an object's random key is its only protection, so no API, log, result or Pi record carries a key or the bucket's address, and only attachment files go in it.
- **Real sandboxes cost money:** `--e2b` is billed. Docker is enough for most changes; run live tests only when a change could pass in Docker and still break on a cloud sandbox (the Git proxy, the model path, network hops, provider behavior), then list the sandboxes left. Never create snapshots automatically.
- List `.env` names with `grep -oE '^[A-Z][A-Z0-9_]*=' .env`, never `cut -d= -f1`: `GITHUB_APP_PRIVATE_KEY` spans many lines.

## Checks

- **Before you finish:** `pnpm lint`, `pnpm typecheck` and `pnpm test` (Docker; it doesn't typecheck). `pnpm test server/test/x.test.ts` runs only the files named. `pnpm lint:fix` rewrites stale file headers.
- Live flags swap one double for the real service and refuse to start without their variables: `node --env-file=.env scripts/test.mjs --e2b` (billed; needs the `cloud-swe` template), `--github` (free; the public scratch repo `sudoanmol/cloud-swe-e2e`), `--anthropic` (billed; only `server/test/anthropic-live.test.ts`). Flags compose.

## Models

The designs where the order of steps is the risk are TLA+ models in `specs/`, checked by `pnpm verify`; each model's header lists the code it stands for and what one step is. The `formal-verification` skill teaches how to write and read one.

- Write a model only where a missed ordering does real harm: a cap passed, a command run twice, an input lost. A model proves the design, not the code, so every bug it finds also gets a test that replays its steps against the real code.
- `Model.cfg` describes the code as it is and must pass. Each `Model.Switch.cfg` brings back one fixed bug or wrong assumption, lists only the properties it should break, and must fail. A new fix gets its own switch.
- When you change a file a model lists, re-read the model. If a step, its order or a guard changed, change the model; otherwise update its "Last confirmed" line with the reason. The CI drift check only sees that the model file was touched, so never bump the date without the re-read.
- One step of a Durable Object is the code between two calls that leave the object; model each outside call as two steps, the far side acting and the answer arriving. Fairness goes only to steps the server, or a client following the protocol, must take; never to a person's choice.
- `SandboxCap.SandboxCallResumes.cfg`, `Inputs.ClientForgetsMessage.cfg` and `Inputs.ClientForgetsCancel.cfg` record known limits, not bugs to fix on sight.
- everystate is pinned at `0.4.1`. After a large model change, also run TLC (`java -cp tla2tools.jar tlc2.TLC -config Model.cfg Model.tla` in `specs/`), and keep models valid for both: write `[][(x \in S) => …]_vars`, not `[][x \in S => …]_vars`. Keep each `.cfg` at the smallest size that shows its bugs.

## Tests

A test that breaks one of these fails only on some runs.

- **No test waits on a production timer.** Every server timer is an optional binding read through `timingSettings(env)` in `server/src/workspaces/settings.ts`, defaulting to the production value; a test passes short values to its rig, as in `lifecycleRig({ COMMAND_SILENCE_MS: '2500' })`. A new timer goes there too, never into `.env.example`.
- Keep shortened limits apart so the wrong path can't pass too, and keep a silence limit at 2.5 s or more (the supervisor beats every 200 ms). A rule about time gets a unit test with a made-up clock at the production values, as `judge()` has.
- Order events with a gate (`hold()` in `server/test/sandbox-cap.test.ts`) and wait with `waitFor`; a fixed sleep only checks that nothing happened. `waitFor` polls every 25 ms, so a rule that counts time between looks also needs a test with one look after a long wait.
- Assert the effect, not the number of calls: keep-alive, reconcile and delivery jobs send their own requests. Each message replaces the pending keep-alive tick, so wait for a renewal after the run you care about. A run's final tick sets the same deadline as a running sandbox's: in Docker spot it as the `POST /ttl`, on E2B as the one background check after the run ended.
- Tool calls in one model answer run in parallel: find background commands by `command`, never by list position.
- A test that expects to find nothing first proves it can find something (a planted marker; `PRINT_CONTROL` through `/test/sessions/:sessionId/print` for logs). Workerd prints a logged object one field per line, so match fields with `\s+` between them.
- A crash between two writes is staged by making only the first: `/test/sessions/:sessionId/seed-prepared-message`.
- CI reruns a failed test once, and a test that passed on its second try is still a bug: fix its race, don't raise its timeout.

## Lessons

- A subagent's isolated worktree starts at `main`: have it `git reset --hard <your tip>` first. Each checkout builds its own `cloud-swe-tests-<hash>-sandbox` image; delete it when you remove a worktree.
- Each Catalog stamps its sandboxes with a random `cloudSweCatalog` ID kept in its storage, and its sweep deletes only those; wiping its storage (a reset local `.wrangler`) orphans the old ones, so delete them by hand.
- `NetworkAccess` and `SandboxSync` are stored records defined in `server/src/sandbox/egress.ts`, not `protocol/src/storage.ts`; an unreadable `NetworkAccess` row means no access.
- A Thread RPC method returning a `Snapshot` or `HistoryResponse` (or a `Result` of one) hits TS2589 at the stub: return a `Response` built with `respond()`. Returning a stub call straight from a Hono handler expression does too: assign it first.
- A session route that refuses a request for its body or query returns `thread.refuse(code)`, so an unknown session still answers 404 first and Pi never starts for it.
- Inside Workers, call an RPC stub's method through a Proxy with `Reflect.apply`; the stub sends `method.apply(...)` as a remote call named `apply`.
- Pi: `ConversationView.entries` puts a head marker first with a newer ID, so the newest entry is the highest ID, not the last element. A fork copies `pi.agent` but starts usage, inbox and live state empty; `createConversation` copies nothing. Entry IDs are session-wide and only grow. `ToolExecutionApi.conversationId` is a number: `String()` it before a `ConversationId` schema. Pi writes a partial to `pi.live` only 100 ms after the first content, so a test needing a `live.message` must stream longer.
- Stored questions and secret requests carry `afterEntry`: spread the stored row when rewriting one, and give a hand-built test row its `afterEntry`.
- Code mode saves a script's result in its own Pi record before `afterTool` runs: change what a script outputs in the wrapped sandbox (`server/src/tools/images.ts`), never by rewriting the record.
- A test expecting a 413 by `Content-Length` sends the headers and no body, as `declared` in `server/test/attachments.test.ts` does; writing megabytes into the closed connection fails with `EPIPE` on some runs. Catch a stream rejection the test left open and assert on it at the end, as `server/test/tool-images.test.ts` does.
- The Docker sandbox has no `pkill`, and a supervisor's command line holds its whole script: match `/proc/*/cmdline` with `tr '\0\n' '  '`. All Docker tests share one sandbox container with a memory limit, so close every rig with `lifecycleRig().close()`, which kills what still runs there.
- A test that runs `gh` or calls GitHub from a sandbox needs its own egress double (`egress-sandbox` or `github-sandbox` in `compose.yaml`) and the binding `DOCKER_SANDBOX_ROOT: '1'`. The fake GitHub has no GraphQL, so `gh pr create` is proven only by `--github`; Docker tests use `gh api` REST calls.
- Never point Git at the proxy with `url.insteadOf`: `gh` then finds no GitHub remote. The session's Git config uses a remote helper (`remote.origin.vcs = cloud-swe`), so a test passing a bare GitHub URL writes `cloud-swe::https://github.com/…`, or it reaches the real GitHub.
- `rig.r2Deletes('fail')` fails every R2 delete and list until `'ok'` or `rig.restart()`. `/test/deletions/<sessionId>` reads a deletion's tombstone.
- To drive the iPhone app on a real device, use Appium's `xcuitest` driver over USB: `appium --port 4723`, then `POST /session` with `appium:udid`, `appium:bundleId`, `appium:xcodeOrgId` `U7H4L8SF49` and `appium:updatedWDABundleId` `com.anmolhurkat.WebDriverAgentRunner`. Read `GET /source` before every tap.
