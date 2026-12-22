# Where Effect is used

Effect v4 (`effect`, pinned in `server/package.json`) replaces hand-written caches, locks, polls, retries and deadlines in the server, and nothing else. It is not the application's structure: Hono, Zod schemas, SQLite transactions and Pi Durable keep their own jobs.

**The rule for using it:** the code comes out shorter or simpler with the same behaviour. A plain `await` stays a plain `await`.

## Where it is

| Path                                                                                                                                                                                                                                                                  | What it does there                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`server/src/workspaces/index.ts`](../server/src/workspaces/index.ts), [`e2b.ts`](../server/src/workspaces/e2b.ts), [`errors.ts`](../server/src/workspaces/errors.ts)                                                                                                 | Every provider call returns a lazy `Effect` that fails with a `WorkspaceError` (`configuration`, `unavailable`, `invalid_response`, `uncertain`, `expired` or `refused`), with a deadline and an abort signal that reaches the SDK. `waitForWorkspace` repeats an inspection until the sandbox is ready |
| [`server/src/workspaces/lifecycle.ts`](../server/src/workspaces/lifecycle.ts)                                                                                                                                                                                         | Turns those failures into a state or an API error                                                                                                                                                                                                                                                       |
| [`server/src/credentials.ts`](../server/src/credentials.ts)                                                                                                                                                                                                           | `Effect.cachedWithTTL` for the GitHub App's installation list, and `Cache.makeWith` for its tokens, whose entries live as long as the token, or 30 seconds after a failure                                                                                                                              |
| [`server/src/concurrency.ts`](../server/src/concurrency.ts)                                                                                                                                                                                                           | `oneAtATime`: a `Semaphore` per owner, used for a session's admissions, sandbox syncs and secret answers                                                                                                                                                                                                |
| [`server/src/sandbox/command-records.ts`](../server/src/sandbox/command-records.ts), [`commands.ts`](../server/src/sandbox/commands.ts), [`command-lifecycle.ts`](../server/src/sandbox/command-lifecycle.ts), [`background.ts`](../server/src/sandbox/background.ts) | Following a remote command: retry a failed read with a backoff, repeat until it ends, stop at a deadline                                                                                                                                                                                                |
| [`server/src/sessions/events.ts`](../server/src/sessions/events.ts)                                                                                                                                                                                                   | The SSE stream: Pi's changes merged with a heartbeat, grouped into frames, with scoped cleanup when a client leaves                                                                                                                                                                                     |
| [`server/src/sessions/controller.ts`](../server/src/sessions/controller.ts)                                                                                                                                                                                           | The deadline on closing a session                                                                                                                                                                                                                                                                       |

[`server/test/workspace.test.ts`](../server/test/workspace.test.ts) drives retries, deadlines and cancellation with `TestClock`, so they need no real waiting.

## Where it is left out, on purpose

- **`Result` early returns** in `sessions/`: about 20 lines, and most of the work between them is synchronous SQLite.
- **`AbortSignal.any` with a timeout** in `tools/firecrawl.ts` and `tools/environment.ts`: `runPromise` rejects when its signal aborts, where both return a failure value.
- **`singleFlight`:** 14 lines, and its callers need a synchronous `has`.
- **`Job` (`scheduler.ts`):** a timer that can be asked for again while it runs. It was compared with a fiber and came out shorter by hand.
- **Transactions and Pi's model stream:** SQLite transactions are synchronous, and Pi needs its own stream type.
- **`protocol/`:** Zod schemas and pure functions, with no async code. Don't keep Effect schemas beside them.
- **Effect AI, Workflow and Cluster:** Pi Durable already is the model loop and the durable execution. A second one would overlap it.

## Limits to remember

- Fibers, queues, schedules and semaphores live in memory and end with the process. What must survive a restart is a row in `state.db` or a Pi record, and `Sessions.start()` picks it up.
- Aborting an HTTP call doesn't prove that the remote effect didn't happen. A timed-out create or command keeps its ID and is looked up by it.
- A session's sandbox is not a scoped resource: a client that disconnects must not delete it or cancel an accepted run.
- Modules marked `@stability unstable` (Workflow, Cluster, HttpApi, SQL drivers) can change in any release.

## Reading more

The installed source is `server/node_modules/effect/src/`. For examples, use the [release-pinned `LLMS.md`](https://github.com/Effect-TS/effect/blob/effect@4.2.1/LLMS.md) as the index, and the checkout at `~/.cache/checkouts/github.com/Effect-TS/effect/`, which follows upstream: read the tag that matches the installed version. Never import from it.

The trial of 2026-10-29 with its measurements, and the audit of 2026-12-21, are in Git history (`docs/effect.md` before the server left Cloudflare).
