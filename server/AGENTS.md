# Server rules

For `server/` and its models in `specs/`. The root [`AGENTS.md`](../AGENTS.md) applies too, [Boundaries](../AGENTS.md#boundaries) above all. How the server works: [`docs/architecture.md`](../docs/architecture.md). Paths are from the repository root.

## Where things go

One folder per feature in `server/src/`, and a folder imports only from the ones above it in this list (`scripts/check-folders.mjs`, run by `bun run lint`). The loose files wire them together, `web-app.ts` serves what `web/` built, and `telemetry.ts` traces what they do; any folder may import it.

| Folder          | Holds                                                                        |
| --------------- | ---------------------------------------------------------------------------- |
| `lib/`          | Small helpers with no feature of their own: errors, IDs, locks, timers, text |
| `db/`           | `state.db`: tables, access, sealing                                          |
| `account/`      | Sign-in, what pays for models, models, GitHub's App and account              |
| `sandboxes/`    | Creating, waking, pausing and deleting sandboxes; one client per provider    |
| `harness/`      | The agent's loop, its transcript and queue, subagents, and tools in general  |
| `environments/` | Variables, network secrets, and putting both into a sandbox                  |
| `commands/`     | Running a command, reading it, stopping it, background commands              |
| `guidance/`     | `AGENTS.md` files and skills: what the agent is told as it goes              |
| `git/`          | Cloning, a chat's repositories                                               |
| `files/`        | The app's file and changes views                                             |
| `attachments/`  | Uploads of any file, tool images, what the model and the sandbox get         |
| `prompts/`      | Text the model reads                                                         |
| `mcp/`          | MCP servers: connections, sign-in, their tools' calls, the catalog           |
| `tools/`        | Files, `bash`, questions, `web/`, and the list of all tools                  |
| `sessions/`     | The chat itself: messages, cancel, rewind, live socket, list, search, title  |

## Working rules

- **The product's agent uses `gh` for everything on GitHub, and nothing it does there needs approval.** Don't bring back pull request tools, approvals or a push policy without the owner's direction.
- **Boat and InstaBox are the sandbox providers; Docker is a test double.** What they share is in `sandboxes/cloud.ts`, and a provider's own file holds only what its API does differently. Go by the row's own `provider`, never by `WORKSPACE_BACKEND`, which only says where new sandboxes go. Say when something was only checked in Docker.
- **A tool** is made with `defineTool` (`harness/tools.ts`). Set `replay: 'safe'` only if running a call twice does no more than running it once. The harness imports no tool, model or image code: it is given them.
- **API errors** are added only to `API_ERRORS` in `server/src/lib/errors.ts`, in plain words, with no internals or upstream text.
- **Storage:** never `await` inside `db.transaction`, and never write a value read before an `await`. A `record` column goes through its schema on every read and write. A deployed migration is never edited: add one at the end.
- **Stored records** are defined beside the code that writes them. A `z.object` drops a key it no longer knows. A `z.strictObject` refuses the whole row, so removing a field from one needs a migration.
- **Effect is the only tool for concurrency primitives:** use Effect (or the helpers in `lib/concurrency.ts` and `lib/job.ts`) for all timers, sleeps, polling, retries, timeouts, races, streams, TTL caches, keyed locks, and single-flight coordination — never `setTimeout`, `setInterval`, `Bun.sleep`, or hand-rolled promise chains. A timeout signal comes from `timeoutSignal` in `lib/concurrency.ts`; `.oxlintrc.json` bans the raw timer and timeout APIs outside `server/src/lib/`. Keep routes and single-shot `async`/`await` calls (with `AbortSignal`) plain, and keep database code plain and synchronous. What must survive a restart is a row in `state.db`, never a fiber. An aborted call may still have happened: look it up by its ID.
- **Log** through `logFault` and `logEvent`, one line of JSON each.
- **Text the model reads** isn't tested by `bun run test`, whose model is scripted. Say when a change there wasn't tried on a real one.

## Tests

`bun run test` builds one image, starts the sandbox double beside it and runs the real server in each test's own process, with a data folder of its own. Only calls to the internet are replaced. Name test files after it to run only those. `server/test/` has the folders of `server/src/`, with tests of the whole server at its top, the billed ones in `live/`, and everything tests share in `support/`.

- **No test waits on a production timer.** Each timer is a setting in `server/src/env.ts` with its real value as the default; a test passes a short one to its rig. Never set these in production.
- **Keep shortened limits apart,** so the wrong path can't pass too. Keep a silence limit at 2.5 s or more: a loaded machine stalls.
- **A rule about time gets a unit test with a made-up clock,** at the real values, as in `server/test/harness/retry.test.ts`. `support/runner-rig.ts` runs the loop with a scripted model and no server.
- **Order events with a gate** (`hold()` in `server/test/support/lifecycle-rig.ts`) and wait with `waitFor`. A fixed sleep is only for checking that nothing happened.
- **Assert the effect, not the number of calls.** Timers send their own.
- **Tool calls in one answer run in parallel:** find a command by its text, not its place.
- **A test that expects to find nothing first proves it can find something.** `printed()` returns what the server logged; give it a line that must be there.
- **A test is deleted only after a mutation shows that another one catches its bug.**
- **Prove that a fix's test catches the bug:** once both are committed, `bun scripts/prove-fix.ts --base HEAD~1 <test file>` sees it fail on the code before the fix and pass on `HEAD`. Name helpers that are new with `--with`.
- **A flake is a bug.** Fix the race, don't raise the timeout. Most come from disk load: run fsync writers beside the test to bring one out.
- **Take every rig with `await using`,** which closes it. Otherwise its processes stay until the shared sandbox runs out of memory (exit 137) and later tests fail.
- **Before a test restarts the server to see it go on by itself,** wait for `atRest` (`lifecycle-rig.ts`). A session stays awake for a moment after its run, and opens after a restart for that alone.
- **Give a spawned command an end of its own.** The `timeout` of `spawnSync` ends only the shell it started.
- **A refusal by `Content-Length`** is tested with the headers and no body, or the client fails with `EPIPE` on some runs.

### Random test

`bun run random` (`server/test/random/`) runs the server's own code on a made-up clock, against a scripted model and sandboxes in memory. A person, the sandboxes, the models and the server's process do random things in a random order: messages, stops, crashes at the nth write, lost answers, lost sandboxes, missing keys. After each step, and once all is quiet, it checks what must always hold: no message or answer is lost, no command runs twice, no chat hangs. It says nothing of variables, keys and a sandbox's set-up: its sandboxes take them and don't look. The number of a run says whose models its chats use. CI runs it for a minute, with new steps each time. `MINUTES=30 bun run random` looks for longer.

- **A failure is a bug in the server or in the test, never a flake.** It prints the shortest steps it found, all that happened in them, and a number. `RUN=<number> bun run random` plays the same again, as long as neither the server nor the test has changed.
- **A bug it finds** is fixed with a small test of its own.
- **Something new that can happen in a chat** gets a step in `steps.ts`, and what must hold of it a check in `world.ts`.
- **After you change its steps or checks,** put an old bug back and see that it is found within a few minutes: a test that finds nothing looks the same as one that can't.

### Test flags

Each swaps one double for the real service and needs its variables: `bun --env-file=.env scripts/test.mjs <flags>`. They combine.

| Flag                                                                 | Real                                                              | Cost        |
| -------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------- |
| `--github`                                                           | GitHub, on `sudoanmol/cloud-swe-e2e`, cleaned up                  | Free        |
| `--anthropic`, `--google`, `--openai`, `--opencode`, `--opencode-go` | That provider's models                                            | Cents       |
| `--github --anthropic`                                               | Also a real model in a sandbox with real GitHub, secrets included | About $0.05 |

The cloud providers have no flag: their test must run beside the service that holds the tunnels: a deployed one, or `scripts/dev-boat.sh` with its `TUNNELS_SOCKET` and snapshot name. In `server/`: `BOAT_API_KEY=… bun test --timeout 300000 ./test/live/cloud-live.test.ts`, or with `INSTABOX_API_KEY`. It takes six of Boat's starts. On InstaBox's free plan it is free, and skips what needs two sandboxes at once.

Keys for a live run come from the root `.env`, not from 1Password (2026-12-30). Give a command only the key it needs, by name (`docker exec -e BOAT_API_KEY`), and never print the file. Save a test image under a name of its own (`BOAT_SNAPSHOT`, `INSTABOX_SNAPSHOT`): the default is the one that new chats on the deployed server start from.

Run the last after changing `prompts/environment.md` or the `request_network_secret` tool.

**Before a deploy that changes the harness, the prompts, the tools or pi-ai,** see that every provider still reads a chat from its cache: `bun --env-file=.env scripts/test.mjs --anthropic --google --openai server/test/live/cache-live.test.ts`, and with `--opencode` or `--opencode-go` for an account there. It prints what each request read and cost. ChatGPT has no flag, because only a person signs in to it: run a chat on it and see that the server logs no `Prompt cache lost`. Google promises no cache, so run a failure at Gemini once more before you look for a bug. It also adds about 420 tokens of its own to some requests, and the next one without them can miss: a request that was billed for that many more than Google's free `countTokens` finds in its body is such a one.

### Benchmark

`bun scripts/eval.ts` runs [Terminal-Bench 2.1](https://github.com/harbor-framework/terminal-bench-2-1) tasks through this checkout's server, one at a time, each in its own image with the sandbox double inside. Run it without arguments for its commands. Everything it keeps is in `.eval/`, which Git ignores. Most images are x86-64 only, so score on a Linux machine of that kind, as root or with `sudo` that asks nothing.

1. `isolation <host:port …>` once after each boot, with every address a task must not reach: the live server, SSH, another machine on the tailnet. `run` checks them again each time and refuses without it.
2. `oracle <task …>` before paying: each task's own solution must score 1.
3. `ANTHROPIC_API_KEY=… bun scripts/eval.ts run chosen --max-cost-usd <dollars> --repeat 3 --variant <name>`. `chosen` is the list in `scripts/eval/tasks.ts`. Add `--server-env NAME=VALUE` for the setting under test, and `OTEL_*` in the environment to trace. The budget is checked before each task, so the last one can pass it.
4. `report <results.jsonl …>` with the files of both variants. The score is the cost per solved task; the share solved must not drop.
5. `clean` after a run that was killed.

- **Never score on a Mac:** no firewall rule reaches Docker's virtual machine there, so `run` needs `--local-unprotected`.

## Models

`specs/` holds seven TLA+ models, where the wrong order of steps does real harm: `Room` (a chat that waits for room gets one sandbox or an end), `Commands` (a command runs at most once), `Inputs` (no message or answer is lost), `Delegation` (what chats send each other arrives once), `Wakes` (a command that goes on after its call wakes the agent once), `Sandboxes` (a chat has one sandbox, set up before it is used, and none is left over), and `Variables` (a command gets its variables, and a deleted key is gone). `bun run verify` tries every order. The `formal-verification` skill teaches how to read and write one.

- **Changed a file a model lists?** Re-read the model. If a step, its order or a guard changed, change the model too. If not, update its "Last confirmed" line and say why. `bun scripts/verify-drift.mjs main` reminds you; it can't tell whether you did the reading.
- **`Model.cfg` must pass.** Each `Model.Switch.cfg` brings back one bug or assumption and must fail, which shows the check works. A new fix gets its own, and a test that replays the steps against the real code.
- **A step** is the code between two calls that leave the process. Model such a call as two steps: the far side acting, and the answer arriving.
- **Fairness** goes only to steps the server or client must take, never to a person's choice.
- **A known limit, not a bug:** `Inputs.ClientForgetsCancel.cfg`.
- **After a large change, and before upgrading everystate,** run TLC too. Keep models valid for both: write `[][(x \in S) => …]_vars`, with the brackets.

## Lessons

**The harness and pi-ai**

- Order of admission isn't order of runs. The run that ended last is the message with the highest `placed_entry_id` (`lastPlaced` in `harness/inputs.ts`).
- pi-ai decides what is retried by reading an error's text, so each text in `harness/failures.ts` must keep its class (`server/test/sessions/model-errors.test.ts`).
- pi-ai writes the causes of an error it is given into the answer, which is stored: throw it none that holds a provider's words.
- With tools in a request to Anthropic, pi-ai adds one deferred `__pi_deferred_placeholder__`. The model never sees it, and it keeps the cache warm when tools change later.
- On Sonnet and Opus, an answer after a tool result arrives in one piece, so test live streaming on a message that needs no tool.
- A zod object keeps the schema's order of keys, not the input's: compare stored JSON only with JSON that went through the same schema.

**Boat**

- Wiping a data folder gives the server a new ID, so its old sandboxes are never swept: delete them by hand.
- Its API refuses a delete without the sandbox's ID in the header `X-Ascii-Confirm-Delete`.
- For two minutes after a create that came to nothing, its key counts as in use.
- It sees our server at an IPv6 address when there is one, but its sandboxes are reached over IPv4: ask for the own address over IPv4 (`askAddress`).
- A login may hang on a machine that is just starting. The next try works, so give up early (`connect` in `tunnels/host/tunnel.go`).
- `/opt`, `/var/lib` and the home folder survive a sleep. `/tmp`, `/var/tmp`, `/var/cache`, `~/.cache` and `/run` don't.
- A change to `tunnels/image`, `tunnels/guest`, or `deploy/sandbox-exec.sh` reaches new sandboxes with the next deploy, which saves the snapshot again. A sandbox made before keeps the old one.
- Letting in one address alone (`boat-only`) needs Boat's $500 plan on a new account.

**InstaBox**

- `state` is what a machine was before the change that goes on (`operationId`): a new one says `stopped`, and one that is about to pause `running`. Go by `desiredState` then.
- A second change is refused with `operation_conflict` while one goes on, also for a second or two after a machine is ready. The answer belongs to its `Idempotency-Key` for 7 days, so ask again with a new key.
- A pause keeps the programs and `/tmp`, and a wake takes about 3 seconds. A copy boots anew from the files, without `/tmp`.
- The first sandbox from a new image took half a minute to boot, and later ones 4 to 14 seconds.
- Its profile sets lists of certificates of its own, so our file in `/etc/profile.d` must sort last (`zzz-sandbox.sh`).

**Docker double**

- It has no `pkill`: match `/proc/*/cmdline`, as `server/test/commands/background.test.ts` does.
- It reaches the internet only through its own proxy. The fake GitHub answers for `github.com`, but has no GraphQL, so `gh pr create` is proven only by `--github`.
- `knip.json` must list a test file that only Compose or a script runs.

**MCP SDK**

- Its requests to an OAuth provider carry the transport's `requestInit` headers too, so a connection has a key or a sign-in, never both.
- An SDK error's text can hold a server's answer: say what went wrong through `mcp/failures.ts`. Its own logs do too, so `Client` and the OAuth provider get an empty logger.
- `callTool` without `toolDefinition` may list the tools and send the call a second time.
- An MCP server in a test listens on `127.0.0.1`, which the replaced `fetch` lets through.

**Bun**

- It loads an imported `.md` as HTML: import a prompt `with { type: 'text' }`.
