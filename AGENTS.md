# AGENTS.md

A personal coding agent: a Bun server that runs one agent per chat, each in its own sandbox, and a web app to follow and steer them from.

## Where things are

| Path                                           | Holds                                                      | Read before you touch it                   |
| ---------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------ |
| `protocol/`                                    | What crosses the wire: schemas                             | [`protocol/AGENTS.md`](protocol/AGENTS.md) |
| `server/`, `specs/`                            | The server, and models of its risky parts                  | [`server/AGENTS.md`](server/AGENTS.md)     |
| `web/`                                         | The web app                                                | [`web/AGENTS.md`](web/AGENTS.md)           |
| `tunnels/`                                     | SSH tunnel daemon and guest redirector for cloud sandboxes | [`tunnels/AGENTS.md`](tunnels/AGENTS.md)   |
| `deploy/`                                      | Deploying, settings, backups, a lost device                | [`deploy/README.md`](deploy/README.md)     |
| [`docs/architecture.md`](docs/architecture.md) | How the server works                                       |                                            |
| [`docs/decisions.md`](docs/decisions.md)       | What was decided, and why                                  | Before you propose or change a design      |

Open a folder's rules yourself: not every tool loads them for you.

**Something went wrong in a chat?** Start with `deploy/logs.sh <app server> [<sandbox server>] <chat's ID>`: what happened to it, in order of time, from both servers. Without an ID it shows the last hour. [What each event means](docs/architecture.md#logs).

## Keeping the docs true

- **State a fact once,** in the file that owns it, and link to it from elsewhere.
- **Change the doc in the same commit as the code.** Rewrite the sentence that is no longer true. Don't add a note beside it, a "was" or a "since": Git keeps the old text.
- **A new decision replaces the old one.** Edit its entry in `docs/decisions.md`: what holds now, the new date and a short why. Never quote the owner, here or in any other doc. Delete an entry that no longer holds.
- **A rule or lesson** goes in the `AGENTS.md` of the folder it is about, even when you found it elsewhere. It goes here only if someone who never opens that folder can break it. Fix or remove a stale one instead of adding a second.
- **No plans, research or status in docs.** Open work lives in Linear.

## Working rules

- **Order:** protocol with its tests, then the server, then its routes, then the app. Each step works before the next starts.
- **The repo is public, so it names no machine or address of the owner's**. Write "the server", and take a host as an argument or a setting Git ignores. Commit messages, branches and pull requests count too.
- **Sandboxes here are Boat's and InstaBox's only** (2026-12-31). `sandbox-host` is a separate project for now: leave its code, its rules and its Linear issues out of plans, proposals and answers about this one.
- **No backward compatibility** until the owner turns it back on: no upgrades on read, version fields, aliases or fallbacks. The one exception is the database: a deployed migration is added to, never edited.
- **Open work is in the [Cloud SWE project](https://linear.app/anmol-hurkat/project/cloud-swe-50d5dc866033) on Linear** (team `ANM`, label `Feature`). **Todo** is wanted, **Backlog** is parked on purpose. Read both before proposing a feature. No issue is an instruction to build. Add one when work is deferred, and mark it Done when it ships.
- **Reviews run at `xhigh` effort**: that goes for every reviewer agent, not for other workers.
- **Commit atomically without asking,** docs included, and list the commits at the end. A pull request follows [its template](.github/pull_request_template.md).
- **After a merge to `main`, update the server if the merge changed what it runs**. `ssh <host> readlink /opt/cloud-swe/current` ends in the running commit. If `git diff --stat <it> origin/main -- protocol web server/src server/scripts server/package.json tunnels deploy package.json bun.lock bunfig.toml .bun-version` lists anything, run `deploy/deploy.sh <host> origin/main`. Deploy only `main`: a migration can't be undone. Run a backup first when it adds a migration. The host is in this clone's own Git settings, which are never pushed and which every worktree shares: `git config cloudswe.host`. Only when that is empty, ask the owner once and save it there.

**Before you delete code,** find what uses it and which test covers it. If it works and no test covers it, it is a feature, not dead code.

**Before you call a change done,** check each and say which applied: the protocol's tests, the way out of every new way in (pause and resume), the models that name a file you changed, and what a change to a prompt or a sandbox was tested on.

## Boundaries

Never cross these.

- **No platform credentials in a sandbox:** no Git or model credential enters its files, env vars, commands or image. Normal secrets from the session's chosen environment may. Sessions run on API keys or on a plan that the server is signed in to, so no Claude credential and no plan's token enters a sandbox.
- **Network-secret values never enter a sandbox:** the sandbox holds only placeholders, and a proxy of ours sets the real header outside it, from rules the server sends. A value never goes into a command, a file or a log.
- **No blind re-execution:** an unknown command outcome is not success. A replayed shell tool may reattach to its saved job by ID, which is why the `bash` wrapper is `replay: 'safe'`; it must never run the command again. Never rerun a command because a request failed.
- **One authority per engine session:** never let two runtimes drive the same conversation. Two servers must never share a data folder, so never point a local one at the data of one that is deployed.
- **Keys stay put:** no API returns a stored key, keys are encrypted in the database, and no platform credential or network secret reaches a log, a result or a transcript. Normal secrets are visible to the agent, so they may.
- **The server has no public address**: it listens on loopback, and only `tailscale serve` puts it on the tailnet. Never add a Funnel, a tunnel or a listener on another interface.
- **Sandboxes in the cloud use up a plan:** at Boat each start counts toward an hour's and a day's, and each hour awake toward the month's. At InstaBox each new one counts, and on a paid plan the time awake. Docker is enough for most changes. Run live tests only when the user asks, and list what's left afterwards. Suggest one when a change could pass in Docker and still break on a real sandbox: GitHub access, header rules, the image, the model path, other network hops or provider behavior. Never turn on Boat's paid extras.
- **Real test chats run on Sonnet** (now 5.6): pick Sonnet 5.6 in New chat, and never change the model inside a chat that has started. Settle each test chat afterwards and say which. Start it over the API with `CLOUD_SWE_TOKEN`, not in the web app, so that its traces go to `testing` and not among the owner's own ([traces](docs/architecture.md#traces)).
- **Never run `docker compose` directly for tests:** it reads the root `.env`, whose real keys send tests to a billed account. Use `bun run test`, with file names after it to run only those.

## Checks

| Command                                              | Does                                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run lint`                                       | `.oxlintrc.json`, gaps in lists (`scripts/lint-lists.mjs`), waits, clocks and skips in tests (`scripts/lint-tests.mjs`), folder order (`scripts/check-folders.mjs`) |
| `bun run typecheck`                                  | `protocol`, `server`, `web` and `scripts`                                                                                                                           |
| `bun run test [server/test/<folder>/<name>.test.ts]` | Every TypeScript test in Docker, with doubles for the sandboxes, GitHub and the model. `bun test` skips the server's                                                |
| `bun run e2e`, `bun run doctor`                      | Builds the web app within its size limits and runs it in two browsers; React Doctor                                                                                 |
| `bun run fmt`, `bun run knip`                        | Format; find unused files, exports and dependencies                                                                                                                 |
| `bun run random`                                     | The server's own code, a minute of random steps ([how](server/AGENTS.md#random-test))                                                                               |
| `bun run verify`                                     | The models in `specs/`                                                                                                                                              |
| `bun run leaks`                                      | gitleaks over all history (`brew install gitleaks`)                                                                                                                 |

Run the first three before you finish, and the browser checks after a change to `web/` or to what it is served by. CI runs all of them on `main`, and on a pull request those that its files can affect (`.github/scripts/ci-changes.mjs`: a file that no rule knows runs them all). Its `check` job passes only when no other failed. GitHub lets only commits that passed it into `main` (2027-01-01), so every change goes through a pull request. It runs the server's tests in parts (`bun run test --shard 1/3`), which `bun run test --update-timings` makes even again. It deploys nothing.

**Bun runs everything** (`.bun-version`); Node runs only the Docker sandbox double. `bunfig.toml` keeps Bun from loading `.env` by itself, holds new packages back 7 days (not Pi's), and `trustedDependencies` is empty, so no package runs an install script. `bun run dev` starts a local server with the root `.env`, and the web app.

## Lessons

- A subagent's isolated worktree starts at `main`: have it `git reset --hard <your tip>` first.
- Each checkout builds its own `cloud-swe-tests-<hash>-sandbox` image: delete it with the worktree.
- A server's login shell may not be bash: over SSH, `read` in fish prints what it reads, secrets too (2026-12-31). Hand a secret to a script file on its standard input, and try that with a dummy value first.
- Never list `.env` names with `cut -d= -f1`: the private key spans many lines, and `cut` prints them.
- Killing `scripts/test.mjs` leaves its containers running, and the next `bun run test` anywhere refuses to start: remove that project's containers and network.
- `git clean -fdx` deletes `.husky/_`, and commits then skip every hook without a word: run `bun x husky`.
- Run a package's command with `bun x --bun <tool>`. In a `package.json` script, `bun <name>` runs the script of that name.
