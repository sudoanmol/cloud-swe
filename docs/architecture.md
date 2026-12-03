# Architecture

The code, its tests and the TLA+ models in `specs/` are the authority on what the system does. This file holds only what they can't show: why the design is shaped this way, and limits a test would not catch. The history of each decision is in `git log`.

## Ownership

- The Catalog Durable Object decides which sandbox a session uses and enforces `MAX_SANDBOXES`. The Thread owns the Pi transcript. The sandbox owns files and processes.
- One sandbox per session gives one writer per filesystem: concurrent agents in one checkout corrupt each other's Git index. A subagent is a session too, with its own sandbox (unbuilt, ANM-7).
- Pi's committed transcript is the only transcript store; keep Pi's raw payload (`native`) beside normalized events. Use Pi's compaction, never a second summarization loop. Pi coding-agent extensions don't run on Pi Durable.
- Running the session host inside the sandbox was rejected: transcript durability would then depend on the VM.
- A thread has no token, turn or wall-clock cap, and `bash` has no default timeout. Only `MAX_SANDBOXES` limits concurrency. Don't add per-thread limits.
- Domain code returns a `Result`; only the Thread's RPC methods turn it into a response. A throw inside the admission gate resets the Thread.
- Single personal principal. Anything per user must derive identity from the verified server identity, never from a client-supplied user ID.

## Sandboxes on E2B

- E2B has no create idempotency key. A create with no saved sandbox ID first looks up by `cloudSweWorkspace` metadata; zero or several matches, or a truncated list, is unconfirmed: never assume it didn't happen and never create a second. A create is never retried automatically.
- A timeout or 5xx on create may have made a sandbox, so it keeps its cap slot. A definite refusal frees it.
- Pause keeps processes. Any file or command call connects and wakes a paused sandbox, and every connect extends its deadline, so it stays awake and billed. Never poll a sandbox: background output, stop and file or changes reads run only when a person asks. A stop for a sleeping sandbox is recorded and sent at the next wake.
- On a paused sandbox `setTimeout` errors like a deleted one, so inspect before concluding it is gone. Hobby accounts cap a running sandbox at 1 h; connect or resume resets it, and keep-alive relies on that.
- E2B keeps a paused sandbox forever, so the Catalog's delete alarm is the only cleanup.
- E2B logs command text and per-command `envs`, but not files-API writes. Secrets reach the sandbox only as files (`.cloud-swe/env.json`), never in command text or `envs`.
- A killed command supervisor can leave its child running, so a rerun may overlap it; that run is reported `lost`.
- The sandbox-replaced notice is a Pi passive entry: never the user's text, never in a receipt.

## Git and GitHub

- The agent controls its sandbox's shell, so anything placed there is usable without the tool boundary. That is why no Git or model credential enters a sandbox.
- The Git proxy exists only to keep the token out of the sandbox. It reads no pushes: force pushes, deletes and tags all pass, and any valid proxy token reaches any `github.com/<owner>/<repo>` the App can. The owner's ruleset on `main` is the only guard; the App's permissions and installed repositories are the ceiling.
- No repository is required at creation. The base repository is working context, not authorization.
- A token covers every repository the App has on that account; "not installed" is an answer, not a failure. GraphQL `gh` calls use the base repo owner's installation; for another account use `gh api repos/<owner>/…`.
- Commits are authored by the App bot with the owner as co-author through a hook. The hook is also set in config, because repos that set `core.hooksPath` skip `.git/hooks`.
- GitHub rate-limits the Worker's IPs with 429s: the proxy retries for about 60 s, and a body over 32 MiB gets one try.

## Secrets and the network

- Threat order: accidents, agents working around blocks, malicious dependencies, then prompt injection. Keeping a value out of the sandbox stops theft, not misuse.
- Normal secrets are visible to the agent and the transcript. Anything sensitive that travels in a header must be a network secret.
- The user confirms a network secret's hosts; hosts the agent suggests are never trusted. A sandbox process can use the secret on approved hosts, and a host that echoes request headers returns the key, so approve only trusted hosts. The agent can read the network token and CA key (it has sudo); the token reaches only approved hosts, for at most 1 h, and dies with the sandbox.
- Only secret hosts resolve to the egress daemon, through a managed `/etc/hosts` block, never iptables, so a daemon fault breaks only those calls. A full `:443` redirect would need `SO_ORIGINAL_DST`, which Node can't read.
- `/net` never retries (the first try may have acted) and refuses redirects with a 502, so the key can't follow one. Every secret value is redacted from reply headers.
- Workers end a cut response cleanly, so only the trailer reveals truncation; its per-request nonce stops a reply body from faking a clean end. The daemon destroys, never ends, a failed response. Use the native `IdentityTransformStream` for `/net` bodies: a JS `TransformStream` burns Worker CPU.
- The Python CA variables point at the full system bundle, not only our CA, or Python loses all other HTTPS.

## Conversations

- `ask_user_question` saves the question and returns at once; answers arrive as steering messages. A blocking tool would keep the Thread and sandbox awake and spend the restart limit.
- Rewind forks the active conversation above the cut and never reverts files or Git; the fork gets a model-only notice saying so. No client can list or return to the cut part.
- A model-provider refusal stays in the conversation and can refuse later messages; a new session clears it.
- A reconnect resnapshots; the last second of streamed partial output can be lost on a crash.
- Changes have Git scopes only, with no per-turn scope, because the server keeps no working-tree snapshot at each turn.
- Attachment images reach Anthropic by a stable public R2 URL, because the prompt cache needs identical images. The random key is the only protection; the bucket must 404 its root and `/robots.txt`. One image Anthropic refuses breaks every later request.

## Effect

Effect orchestrates app-side async work only: Pi owns the run, Durable Object storage owns state, the provider owns the sandbox, and Effect fibers and queues are in memory. Never put one Durable Object's storage or context in an isolate-global Effect runtime, and never make a persistent sandbox a request-scoped `acquireRelease` resource. The Zod schemas in `protocol/` are the boundary authority; don't duplicate them as Effect schemas.

## Designed, not built

- Subagents are sessions with their own sandboxes and never push (ANM-7). PR tracking by webhook (ANM-11).
- Port previews (ANM-5): one canonical URL per repo and port on the owner's domain, a Worker proxy that pins each browser to a session by signed cookie, and the E2B access token added on the way in. Known limits: two tabs share a pin, app cookies are shared, webhooks are refused.
