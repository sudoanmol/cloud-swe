# Server rules

For `server/` and its models in `specs/`. The root [`AGENTS.md`](../AGENTS.md) applies too, [Boundaries](../AGENTS.md#boundaries) above all. How the server works: [`docs/architecture.md`](../docs/architecture.md). Paths are from the repository root.

## Where things go

One folder per feature in `server/src/`, and a folder imports only from the ones above it in this list (`scripts/check-folders.mjs`, run by `bun run lint`). The loose files wire them together, and `telemetry.ts` traces what they do; any folder may import it.

| Folder          | Holds                                                                        |
| --------------- | ---------------------------------------------------------------------------- |
| `lib/`          | Small helpers with no feature of their own: errors, IDs, locks, timers, text |
| `db/`           | `state.db`: tables, access, sealing                                          |
| `account/`      | Sign-in, model keys, models, GitHub's App and account                        |
| `sandboxes/`    | Creating, waking, pausing and deleting sandboxes; one client per provider    |
| `harness/`      | The agent's loop, its transcript and queue, subagents, and tools in general  |
| `environments/` | Variables, network secrets, and putting both into a sandbox                  |
| `commands/`     | Running a command, reading it, stopping it, background commands              |
| `guidance/`     | `AGENTS.md` files and skills: what the agent is told as it goes              |
| `git/`          | Cloning, a chat's repositories                                               |
| `files/`        | The app's file and changes views                                             |
| `images/`       | Uploads, tool images, what the model gets                                    |
| `prompts/`      | Text the model reads                                                         |
| `mcp/`          | MCP servers: connections, sign-in, their two tools, the catalog              |
| `tools/`        | Files, `bash`, questions, todos, scripts, `web/`, and the list of all tools  |
| `sessions/`     | The chat itself: messages, cancel, rewind, stream, list, search, title       |

## Working rules

- **The product's agent uses `gh` for everything on GitHub, and nothing it does there needs approval.** Don't bring back pull request tools, approvals or a push policy without the owner's direction.
- **E2B, Boat and our own sandbox server (`vm`) are the sandbox providers; Docker is a test double.** Go by the row's own `provider`, never by `WORKSPACE_BACKEND`, which only says where new sandboxes go. Say when something was only checked in Docker.
- **A tool** is made with `defineTool` (`harness/tools.ts`). Set `replay: 'safe'` only if running a call twice does no more than running it once. The harness imports no tool, model or image code: it is given them.
- **API errors** are added only to `API_ERRORS` in `server/src/lib/errors.ts`, in plain words, with no internals or upstream text.
- **Storage:** never `await` inside `db.transaction`, and never write a value read before an `await`. A `record` column goes through its schema on every read and write. A deployed migration is never edited: add one at the end.
- **Stored records** are defined beside the code that writes them. A `z.object` drops a key it no longer knows. A `z.strictObject` refuses the whole row, so removing a field from one needs a migration.
- **Effect** is for waiting, stopping, work side by side and streams, where it is shorter or safer than plain code. Database code stays plain. What must survive a restart is a row in `state.db`, never a fiber. An aborted call may still have happened: look it up by its ID.
- **Log** through `logFault` and `logEvent`, one line of JSON each.
- **Text the model reads** isn't tested by `bun run test`, whose model is scripted. Say when a change there wasn't tried on a real one.

## Tests

`bun run test` builds one image, starts the sandbox double beside it and runs the real server in each test's own process, with a data folder of its own. Only calls to the internet are replaced. Name test files after it to run only those. `server/test/` has the folders of `server/src/`, with tests of the whole server at its top, the billed ones in `live/`, and everything tests share in `support/`.

- **No test waits on a production timer.** Each timer is a setting in `server/src/env.ts` with its real value as the default; a test passes a short one to its rig. Never set these in production.
- **Keep shortened limits apart,** so the wrong path can't pass too. Keep a silence limit at 2.5 s or more: a loaded machine stalls.
- **A rule about time gets a unit test with a made-up clock,** at the real values, as in `server/test/harness/retry.test.ts`. `support/runner-rig.ts` runs the loop with a scripted model and no server.
- **Order events with a gate** (`hold()` in `server/test/sandboxes/sandbox-cap.test.ts`) and wait with `waitFor`. A fixed sleep is only for checking that nothing happened.
- **Assert the effect, not the number of calls.** Timers send their own.
- **Tool calls in one answer run in parallel:** find a command by its text, not its place.
- **A test that expects to find nothing first proves it can find something.** `printed()` returns what the server logged; give it a line that must be there.
- **A test is deleted only after a mutation shows that another one catches its bug.**
- **A flake is a bug.** Fix the race, don't raise the timeout. Most come from disk load: run fsync writers beside the test to bring one out.
- **Take every rig with `await using`,** which closes it. Otherwise its processes stay until the shared sandbox runs out of memory (exit 137) and later tests fail.
- **Before a test restarts the server to see it go on by itself,** wait for `atRest` (`lifecycle-rig.ts`). A session stays awake for a moment after its run, and opens after a restart for that alone.
- **Give a spawned command an end of its own.** The `timeout` of `spawnSync` ends only the shell it started.
- **A refusal by `Content-Length`** is tested with the headers and no body, or the client fails with `EPIPE` on some runs.

### Test flags

Each swaps one double for the real service and needs its variables: `bun --env-file=.env scripts/test.mjs <flags>`. They combine.

| Flag                                  | Real                                                  | Cost        |
| ------------------------------------- | ----------------------------------------------------- | ----------- |
| `--e2b`                               | Sandboxes, which it deletes                           | Cents       |
| `--github`                            | GitHub, on `sudoanmol/cloud-swe-e2e`, cleaned up      | Free        |
| `--anthropic`, `--google`, `--openai` | That provider's models                                | Cents       |
| `--e2b --github --anthropic`          | Also a real model in a real sandbox, secrets included | About $0.05 |

Boat has no flag: its test must run beside the service that holds the tunnels, on Linux. In `server/`: `BOAT_API_KEY=… bun test --timeout 300000 ./test/live/boat-live.test.ts`. It takes four of the plan's starts.

Run the last after changing `prompts/environment.md` or the `request_network_secret` tool. To try a template change, build it under another name (`bun run --cwd server e2b:template <name>`), pass `E2B_TEMPLATE=<name>`, and delete it afterwards.

### Benchmark

`bun scripts/eval.ts` runs [Terminal-Bench 2.1](https://github.com/harbor-framework/terminal-bench-2-1) tasks through this checkout's server, one at a time, each in its own image with the sandbox double inside. Run it without arguments for its commands. Everything it keeps is in `.eval/`, which Git ignores. Most images are x86-64 only, so score on a Linux machine of that kind, as root or with `sudo` that asks nothing.

1. `isolation <host:port …>` once after each boot, with every address a task must not reach: the live server, SSH, another machine on the tailnet. `run` checks them again each time and refuses without it.
2. `oracle <task …>` before paying: each task's own solution must score 1.
3. `ANTHROPIC_API_KEY=… bun scripts/eval.ts run chosen --max-cost-usd <dollars> --repeat 3 --variant <name>`. `chosen` is the list in `scripts/eval/tasks.ts`. Add `--server-env NAME=VALUE` for the setting under test, and `OTEL_*` in the environment to trace. The budget is checked before each task, so the last one can pass it.
4. `report <results.jsonl …>` with the files of both variants. The score is the cost per solved task; the share solved must not drop.
5. `clean` after a run that was killed.

- **Never score on a Mac:** no firewall rule reaches Docker's virtual machine there, so `run` needs `--local-unprotected`.

## Models

`specs/` holds seven TLA+ models, where the wrong order of steps does real harm: `SandboxCap` (the cap), `Room` (a chat that waits for room gets one sandbox or an end), `Commands` (a command runs at most once), `Inputs` (no message or answer is lost), `Delegation` (what chats send each other arrives once), `Wakes` (a command that goes on after its call wakes the agent once) and `SandboxHost` (our own sandbox server loses no work and starts nothing twice). `bun run verify` tries every order. The `formal-verification` skill teaches how to read and write one.

- **Changed a file a model lists?** Re-read the model. If a step, its order or a guard changed, change the model too. If not, update its "Last confirmed" line and say why. `bun scripts/verify-drift.mjs main` reminds you; it can't tell whether you did the reading.
- **`Model.cfg` must pass.** Each `Model.Switch.cfg` brings back one bug or assumption and must fail, which shows the check works. A new fix gets its own, and a test that replays the steps against the real code.
- **A step** is the code between two calls that leave the process. Model such a call as two steps: the far side acting, and the answer arriving.
- **Fairness** goes only to steps the server or client must take, never to a person's choice.
- **Known limits, not bugs:** `SandboxCap.SandboxCallResumes.cfg`, `Inputs.ClientForgetsCancel.cfg`.
- **After a large change, and before upgrading everystate,** run TLC too. Keep models valid for both: write `[][(x \in S) => …]_vars`, with the brackets.

## Lessons

**The harness and pi-ai**

- Order of admission isn't order of runs. The run that ended last is the message with the highest `placed_entry_id` (`lastPlaced` in `harness/inputs.ts`).
- pi-ai decides what is retried by reading an error's text, so each text in `harness/failures.ts` must keep its class (`server/test/sessions/model-errors.test.ts`).
- With tools in a request to Anthropic, pi-ai adds one deferred `__pi_deferred_placeholder__`. The model never sees it, and it keeps the cache warm when tools change later.
- On Sonnet and Opus, an answer after a tool result arrives in one piece, so test live streaming on a message that needs no tool.
- A zod object keeps the schema's order of keys, not the input's: compare stored JSON only with JSON that went through the same schema.

**E2B**

- A new tool, or a change to `cswe-exec`, reaches sandboxes only after the template is rebuilt (`bun run --cwd server e2b:template`, which needs rustup). A sandbox made before keeps the old one.
- `setEnvs` reaches only the build. A variable for commands goes in a file under `/etc/profile.d/`, which also runs in the build steps.
- `updateNetwork` replaces every rule, and fails on a paused sandbox as if it were deleted. Git needs `Basic`.
- Its logs keep command text and `envs`, but not files. No value goes into a command.
- Wiping a data folder gives the server a new ID, so its old sandboxes are never swept: delete them by hand.

**Boat**

- Its API refuses a delete without the sandbox's ID in the header `X-Ascii-Confirm-Delete`.
- For two minutes after a create that came to nothing, its key counts as in use.
- It sees our server at an IPv6 address when there is one, but its sandboxes are reached over IPv4: ask for the own address over IPv4 (`askAddress`).
- A login may hang on a machine that is just starting. The next try works, so give up early (`connect` in `sandbox-host/host/tunnel.go`).
- `/opt`, `/var/lib` and the home folder survive a sleep. `/tmp`, `/var/tmp`, `/var/cache`, `~/.cache` and `/run` don't.
- A change to `sandbox-host/image/boat.sh` or `cswe-exec` reaches new sandboxes with the next deploy, which saves the snapshot again. A sandbox made before keeps the old one.
- Letting in one address alone (`boat-only`) needs Boat's $500 plan on a new account.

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
