# AGENTS.md

Rules for the whole repo. Read the docs below before starting; they hold everything else.

| Doc                                                  | Holds                                                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [`docs/architecture.md`](docs/architecture.md)       | Design, security boundaries, decisions and implementation status. The authority on them         |
| [`docs/mvp.md`](docs/mvp.md)                         | Delivery scope, priorities and the feature checklist                                            |
| [`docs/effect.md`](docs/effect.md)                   | Where Effect is used, and how                                                                   |
| [`docs/infra-decisions.md`](docs/infra-decisions.md) | Decisions and test results on credentials, secrets, port URLs, providers and GitHub access      |
| [`docs/network-secrets.md`](docs/network-secrets.md) | A plain-language walkthrough of the network-secret swap. Explains the design; doesn't decide it |

**Keep them current, in the same change.** Record each decision in [Decisions](docs/architecture.md#decisions) with a date, and update status and scope rows when implementation lands. If a section goes stale, fix it rather than adding a contradicting note. Don't create other design docs. Package READMEs (`protocol/README.md`, `server/README.md`) describe their code's contracts only.

## Where rules live

This file holds only what applies everywhere. Each folder below has its own rules. **Before you read, change, run or review anything in one, open its file yourself:** not every tool loads it for you.

| File                                       | Read it for                                           | Holds                                                                              |
| ------------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [`protocol/AGENTS.md`](protocol/AGENTS.md) | `protocol/`                                           | Samples and stored records                                                         |
| [`server/AGENTS.md`](server/AGENTS.md)     | `server/`, the TLA+ models in `specs/`, any test flag | Server code, the real-service test flags, writing tests and models, server lessons |
| [`ios/AGENTS.md`](ios/AGENTS.md)           | `ios/`, and right after merging a change to it        | Design system, building, the Simulator, the owner's iPhone, iOS lessons            |

**Pictures of the app's screens** are in `ios/screens/` of the main checkout, `~/Developer/cloud-swe-rewrite` (git-ignored, so a worktree has none). Look there before you photograph the app, and retake a sheet when you change a screen on it: [Pictures of the screens](ios/AGENTS.md#pictures-of-the-screens).

**When you add a rule or a lesson** (21 Dec, the owner's words: "global AGENTS.md only has global rules"), pick its file first:

- **About one folder:** that folder's `AGENTS.md`, even when you found it while working somewhere else.
- **Here** only if someone who never opens that folder can still break it, as with every rule in [Boundaries](#boundaries), or if it's about the tools the whole repo shares.
- **One place only.** If another file needs it, link to it. A folder without an `AGENTS.md` gets one when it has rules of its own; add it to the table.

## Working rules

- **Build order:** write the protocol (`protocol/`) and its tests first, then the backend (`server/`), then its API routes. Each step ships working and tested before the next starts.
- **The repo is public, so it names no machine or address of the owner's** (21 Dec, the owner's words, about the name of their server: "dont mention [it] anywhere in the code... generalize it", "this is OSS and other ppl dont know what [it] is"). Write "the server", and pass a host name or address in as an argument or a setting Git ignores. Commit messages, branch names and pull requests count too.
- **Stay within the release scope.** Follow the immediate priorities in [`docs/mvp.md`](docs/mvp.md). Backlog items are not instructions. Get explicit user direction before promoting V1 work into MVP, and update both documents when priorities change.
- **No backward compatibility (until turned back on):** never preserve backward compatibility in code — no read-time upgrades, record version fields, legacy decoders, fallbacks, aliases, or compatibility shims. This holds even though the owner uses the iPhone app against the live server. The one exception is the database: a migration that has been deployed is added to, never edited ([server rules](server/AGENTS.md#working-rules)). Remove old paths cleanly instead. Only preserve backward compatibility once the user explicitly marks it as needed again.
- **Open work lives in Linear,** not in GitHub issues or the README: the [Cloud SWE project](https://linear.app/anmol-hurkat/project/cloud-swe-50d5dc866033) in team `ANM`, one issue per item, labelled `Feature`. **Todo** is wanted but not started; **Backlog** is parked, left out on purpose. Read both columns (the Linear MCP's `list_issues` with `project: "Cloud SWE"`) before proposing a feature. When work is deferred or the user parks something, add an issue in the right column instead of writing a todo in a doc; mark it Done when it ships. No issue is an instruction to build: an item starts only on the user's direction.
- **Committing:** commit atomically without asking, documentation changes included, and list the commits at the end.
- **Pull requests:** the body follows [`.github/pull_request_template.md`](.github/pull_request_template.md), with **In short** written for a human skimming it.
- **After a merge to `main`, update the server if the merge changed what it runs** (22 Dec, the owner's words: "after every push or something or merge or something you have to update the server if not already done"). Nothing deploys by itself. `ssh <host> readlink /opt/cloud-swe/current` ends in the running commit; when `git diff --stat <that commit> origin/main -- protocol server/src server/package.json deploy package.json bun.lock bunfig.toml .bun-version` lists anything, run `deploy/deploy.sh <host> origin/main`. Deploy `main`, never an unmerged branch, because a database migration can't be undone. Before a deploy that adds a migration or upgrades Pi, run a backup ([Running the server](deploy/README.md#deploy)). If the protocol changed, the phone needs the matching app too ([`ios/AGENTS.md`](ios/AGENTS.md)). The host's SSH name isn't in this repository: ask the owner if you don't have it.
- **Layout, enforced by lint:** one concern per file, at most 500 lines (tests exempt; fold small related files together). Every source, test and script file over 20 lines starts with a `Path:` / `Used by:` / `Purpose:` header and a blank line. `Used by:` lists the importers in the file's own tree, so tests aren't listed on the source they exercise; `{a,b}.ts` groups a folder. Root `tools/` is exempt.

## Hit every surface

The usual miss is a change that works where it was tested and is missing elsewhere. Before calling a change done, go through these and say which applied:

- **Protocol:** a changed response, event, union variant or stored record follows [`protocol/AGENTS.md`](protocol/AGENTS.md). The iOS client decodes its samples.
- **Server:** a changed prompt, tool description or anything that runs in a sandbox: say what verified it, as [`server/AGENTS.md`](server/AGENTS.md) asks.
- **Reverse paths:** every way in has a way out (pause and resume, approve and reject), or a recorded decision that it has none, as rewind does.
- **Models:** a change to a file a TLA+ model stands for means re-reading that model, in the same PR. See [Models](server/AGENTS.md#models).

## Boundaries

Never cross these. The reasoning is in [`docs/architecture.md`](docs/architecture.md).

- **No platform credentials in a sandbox:** no Git or model credential enters its files, env vars, commands or template. Normal secrets from the session's chosen environment may. Sessions run Pi only, so no Claude credential enters a sandbox. See the credential tiers in [`docs/infra-decisions.md`](docs/infra-decisions.md).
- **Network-secret values never enter a sandbox:** the sandbox holds only placeholders, and E2B sets the real header outside it, from rules the server sends. A value never goes into a command, a file or a log.
- **No blind re-execution:** an unknown command outcome is not success. A replayed shell tool may reattach to its saved job by ID, which is why the `bash` wrapper is `replay: 'safe'`; it must never run the command again. Never rerun a command because a request failed.
- **One authority per engine session:** never let two runtimes drive the same conversation. Two servers must never share a data folder, so never point a local one at the data of one that is deployed.
- **Keys stay put:** no API returns a stored key, keys are encrypted in the database, and no platform credential or network secret reaches a log, result or Pi record. Normal secrets are visible to the agent, so they may.
- **The server has no public address** (21 Dec, the owner chose "Leave it out"): it listens on loopback, and only `tailscale serve` puts it on the tailnet. Never add a Funnel, a tunnel or a listener on another interface.
- **Real sandboxes cost money:** `bun run test --e2b` is billed, at cents a run. Docker is enough for most changes, including small ones to what runs in a sandbox. Run live tests only when the user asks, and list what's left afterwards. Suggest one when a change could pass in Docker and still break on a cloud sandbox, such as GitHub access, header rules, the template, the model path, other network hops or provider behavior. Never create snapshots automatically.
- **Real test chats run on Sonnet** (now 5.6; 12 Dec, the owner's words: "Use sonnet from now on for your testing. Its the best cost efficient intelligent model for testing purposes. Opus will get a bit expensive for throwaway tests in the long run", and "Dont switch models mid chat btw", "TO not break prompt cache"): when testing the app against a real server, pick Sonnet 5.6 in New chat, and never change the model inside a chat that has started. The app has no delete for a chat, so archive each test chat afterwards (the server deletes it when its retention ends) and say which.
- **Never run `docker compose` directly for tests:** Compose reads the root `.env`, where `WORKSPACE_BACKEND` and the real provider keys send live tests to a real, billed account. Use `bun run test`, which forces Docker. For a single test file, set `WORKSPACE_BACKEND=docker E2B_API_KEY=` in the same command and confirm with `docker compose config` first. If tests reached E2B, list the account's sandboxes and report what's left.

## Checks

- **Before you finish:** `bun run lint`, `bun run typecheck` and `bun run test`.
- `bun run test`: contract and integration tests inside Docker (it doesn't typecheck; run `bun run typecheck` too), with doubles for E2B, GitHub and the model. Its flags swap in the real services, most of them billed: read [Test flags](server/AGENTS.md#test-flags) before using one.
- **Bun 1.5 or later runs everything** (`.bun-version` holds the version CI, the test image and the deployed server use; `bun upgrade`): the server, installs, scripts, lint, typecheck, format, knip, the models and all tests. `bunfig.toml` turns off Bun's automatic `.env` loading, so a command sees the root `.env`'s real keys only with `--env-file`, as under Node. `bun install` reads it too (pnpm's isolated layout and a 7-day minimum release age, which Pi skips since 21 Dec, the owner's words: "I think we can lapse the seven day rule for all of the major high trust dependencies like Pi"), and no package runs an install script (`trustedDependencies` is empty). Node runs only the Docker sandbox double, as E2B does.
- **`bun test` is not `bun run test`:** `bun test` alone runs only the protocol and lint-rule tests (`bunfig.toml`), because the server's need the sandbox double beside them; `bun run test` is the Docker suite above, with all of them.
- `bun run lint`: `bun lint --type-aware`, which reads `.oxlintrc.json`, with the vendored anti-slop plugins (`tools/oxlint/anti-slop/`, see its `UPSTREAM.md`) and this repo's own rules (`tools/oxlint/cloud-swe/`). Each rule's message says how to fix what it flags.
- `bun run typecheck` runs `bun check` on `protocol`, `server`, the lint rules and `ios/web`. `bun check` follows TypeScript 7.1 whatever `typescript` is installed; that package stays for editors. `bun run fmt` / `bun run fmt:check` run `bun fmt`, which reads `.oxfmtrc.json`, `bun run knip` finds unused files, exports and dependencies, and `bun run leaks` runs gitleaks over all history (`brew install gitleaks`; reviewed false positives go in `.gitleaksignore`).
- `bun run verify` checks the TLA+ models in `specs/`, and that every file a model lists still exists. See [Models](server/AGENTS.md#models).
- Pre-commit runs gitleaks on staged changes, then `bun fmt --staged` and `bun lint --staged --fix` (both re-stage what they fix; `--no-script` because outside a `package.json` script `bun fmt` and `bun lint` would run the scripts of those names), then `bun run lint` on everything, because a change to one file can make another file's `Used by:` stale.
- CI (`.github/workflows/ci.yml`) runs lint, typecheck, format, knip, the models, gitleaks and `bun run test` on pull requests and `main`. On a pull request it also runs the drift check ([Models](server/AGENTS.md#models)). The test job reads the Docker layer cache, and only `main` writes it (`compose.ci-cache-write.yaml`). CI deploys nothing: see [Working rules](#working-rules).
- Local dev: `bun run dev` loads the root `.env` (copy `.env.example`). Tests inject their own bindings and ignore `.env`.

## Lessons

- `cloud-swe/file-header` has no fixer: after moving a file or changing an import, rewrite the `Used by:` line by hand; `bun run lint` prints the expected text.
- A subagent's isolated worktree starts at `main`, not at your branch: have it `git reset --hard <your tip>` before it reads or edits anything.
- Each checkout builds its own `cloud-swe-tests-<hash>-sandbox` image, which every Compose service runs, so delete it when you remove a worktree.
- Never list `.env` names with `cut -d= -f1`: `GITHUB_APP_PRIVATE_KEY` spans many lines, and `cut` prints the lines without an `=` in full.
- Killing `scripts/test.mjs` skips its `finally`, so its Compose containers keep running and the next `bun run test` anywhere refuses to start. Let the tests container finish (`docker logs -f`), then `docker rm -f` that project's containers and `docker network rm` its network.
- `git clean -fdx` deletes `.husky/_`, and commits then skip every hook without a word: run `bun x husky` to bring it back.
- A new worktree has no `ios/web/node_modules` (it is its own project, with its own `bun.lock` and `bunfig.toml`), so the pre-commit `bun run lint` fails on `ios/web/src/diff-list.ts` with an unresolved `FileDiffMetadata`, and `bun run typecheck` fails too: run `bun install --frozen-lockfile --cwd ios/web` once before the first commit, as CI's checks job does.
- Run a package's command on Bun with `bun x --bun <tool>` (it takes the version in `node_modules`). Inside a `package.json` script, `bun <name>` runs the script of that name, so `"knip": "bun knip"` would call itself; only Bun's own commands (`lint`, `fmt`, `check`) are exempt.
- Bun's `readdirSync` lists a folder in a different order from Node's: sort a listing whose order shows in output, as `scripts/verify.mjs` does.
