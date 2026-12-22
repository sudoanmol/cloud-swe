# Infrastructure decisions

Draft started 2026-10-31; your answers recorded the same day. The decisions here are final unless marked otherwise.

This covers what surrounds the agent: credentials, secrets, env vars and port URLs. Edit it freely. When a decision is accepted, move it to the decisions table in [`architecture.md`](architecture.md) and update [`mvp.md`](mvp.md). Until then, a proposal here is not a rule, and `architecture.md` still describes the current system.

## How to read this

| Status       | Meaning                                                           |
| ------------ | ----------------------------------------------------------------- |
| **Decided**  | You decided it, or it's built and nobody has proposed changing it |
| **Proposed** | My recommendation; you haven't accepted it                        |
| **Open**     | Needs an answer or a check before it can be decided               |

## At a glance

| #   | Topic                                 | Status  | Position                                                                                         |
| --- | ------------------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| 1   | What we're defending against          | Decided | Accidents and bad dependencies first, not only prompt injection                                  |
| 2   | The "no credentials in sandbox" rule  | Decided | Four tiers of credential replace the absolute rule                                               |
| 3   | Model API keys for Pi                 | Decided | Stay on the server, sealed in `state.db`                                                         |
| 4   | Git access                            | Built   | E2B adds the GitHub App's token outside the sandbox: the token stays out, GitHub sets the limits |
| 5   | GitHub's 429s                         | Settled | Git goes from the sandbox straight to GitHub, so Cloudflare's addresses no longer matter to it   |
| 6   | Which agents run where                | Decided | Pi only, on the server, with tools in the sandbox                                                |
| 7   | Why Claude Code isn't in the cloud    | Decided | Anthropic's terms, and no token we'd be happy to place there                                     |
| 8   | Environments and secrets              | Decided | Named environments with two types: normal secrets and network secrets                            |
| 9   | How network secrets reach the outside | Built   | E2B adds the header outside the sandbox; replaced our own proxy 2026-12-21                       |
| 10  | Port URLs across sessions             | Decided | One canonical URL per repo and port; a Worker proxy pins each browser, on your domain            |
| 11  | User snapshots, restore and fork      | Decided | Low priority, not scheduled                                                                      |
| 12  | Which work continues during the hold  | Decided | Proxy and infrastructure work counts as fixes                                                    |
| 13  | Sandbox provider                      | Decided | E2B only, tested 2026-11-01; Boat removed 2026-11-02                                             |

## 1. What we're defending against

**Status: Decided 2026-10-31.** You accepted this ranking.

Local agents can already reach your whole machine, so why bother in the cloud? Local isn't a safe baseline; it's a risk you've accepted while you're usually present. Cloud runs differ because they're unattended, run in parallel, and read untrusted web pages for hours.

Prompt injection alone wouldn't justify this work. These risks, in the order I'd rank them, do:

| Risk                          | Example                                                                                        | Does model resistance help?  |
| ----------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------- |
| Accidents                     | On 2026-10-31 I printed most of the GitHub App private key while trying to list variable names | No                           |
| Agents working around a block | A stuck agent that has a token in reach uses it with `curl`, or force pushes                   | Partly                       |
| Malicious dependencies        | A `postinstall` script reads the environment and sends it out                                  | No                           |
| Prompt injection              | A web page, issue or README tells the agent to send out a secret                               | Yes, by an unmeasured amount |
| Custody                       | A secret ends up in a transcript, log, record or snapshot                                      | No                           |

Separate two harms, as the original repo's research does:

- **Theft:** the value leaves the sandbox and works after the session ends.
- **Misuse:** something uses the credential's powers during the session.

Keeping a value out of the sandbox stops theft, not misuse. Scoped, restricted keys help with both.

## 2. The "no credentials in sandbox" rule

**Status: Decided 2026-10-31.**

The absolute rule would be false for any secret a program must read directly. These tiers replace it:

| Tier                 | Examples                                | Rule                                            |
| -------------------- | --------------------------------------- | ----------------------------------------------- |
| Platform credentials | Model API key, GitHub token             | Stay out of the sandbox                         |
| Network secrets      | Stripe, OpenAI, or any header-based key | Never enter the sandbox (see 8 and 9)           |
| Normal secrets       | Database URL                            | Enter only when the chosen environment has them |

Keeping the GitHub token out doesn't limit what the agent can do on GitHub: `git` and `gh` in the sandbox act as the GitHub App, so the agent has the App's powers (see 4).

## 3. Model API keys for Pi

**Status: Decided, built.** The key stays on the server, sealed in `state.db`, because Pi runs there. Keeping it out of the sandbox costs nothing. Google and OpenAI keys follow the same rule since 2026-12-21.

## 4. Git access

**Status: Decided and built 2026-12-21.** Two of E2B's header rules, for `github.com` and `*.github.com`, add the GitHub App's token to every request after it has left the sandbox (9). Replaces our own Git proxy, the `/net` route for `gh`, and the per-session capability token.

Its value is keeping the token out of the sandbox, so a token-stealing worm finds no GitHub credential there. It enforces no limits. Those are the GitHub App's permissions, the repositories picked at install, and GitHub's own branch protection and rulesets ([Decisions](architecture.md#decisions), 2026-11-28). The App needs at least contents and pull requests write, plus whatever else `gh` should reach (issues, actions, checks). Put a ruleset on `main`: a prompt-injected agent can otherwise merge or force push with nothing checking it.

**What got better:** a plain `git clone`, `git push`, private submodules, package managers that install from GitHub, Docker builds and containers all work with no setup, as on a Mac. Before, only a checkout made by `git_clone` could reach a private repository.

**The catch, accepted by the owner:** a sandbox acts for one account at a time, because a rule can't choose a token per repository. Public repositories always work. A private repository of a second account that also has the App doesn't, and `git_clone` tells the agent why. The owner's words on how likely that is (2026-12-21): "i would say its probably super rare". If it becomes necessary, the fix is the user's own GitHub token (`ghu_`), kept by the server and renewed there: it covers every account the user can reach.

## 5. GitHub's 429s

**Status: settled 2026-12-21.** GitHub refused a share of the requests to `github.com` that came from the Worker, even with a real token: 7 of 16 Git rounds on 2026-10-31, and 35 of 90 sign-in tries on 2026-12-03, against none from an EC2 instance, a Mac, a VPS or an E2B sandbox. Cloudflare's shared outbound addresses are the likely cause. The server left Cloudflare the same day, so none of its calls come from them anymore.

- **Git and `gh`** no longer pass through the server, so they come from E2B's addresses. The retry in the Git proxy went with the proxy.
- **Sign-in** exchanges its code from the server itself. The relay that did it for the Worker (2026-12-03) is gone.
- **The server's own calls** go to `api.github.com`, which gave no 429s in the probe.

## 6. Which agents run where

**Status: Decided 2026-11-01.**

Sessions run Pi. Its loop runs in the server's process, with model access through an API key held there; only tools execute in the sandbox.

There's no Claude runner on a sandbox, no `claude setup-token` stored by the app, and no Claude credential in the cloud. This replaces the 2026-10-31 decision to store a `setup-token` and inject it per run.

## 7. Why Claude Code isn't in the cloud

**Status: Decided 2026-11-01.** Claude Code doesn't run in sandboxes, and none of the options below is used: a subscription there forces a choice between a terms risk and an exposed token.

Anthropic's [legal page](https://code.claude.com/docs/en/legal-and-compliance) says developers "may not collect, store, or intermediate Claude.ai credentials or session tokens", and that sign-in "must complete through Anthropic's own flow". It also allows "an end user signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code", and managing your own API keys. Anthropic may enforce "without prior notice". This is my reading, not legal advice.

| Option                          | Terms                                     | Token                                                                                | Outcome             |
| ------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------ | ------------------- |
| Sign in inside the sandbox      | Directly covered by the "allowed" text    | In a file code in the sandbox can read, and on the provider's disk and paused memory | Available if needed |
| API key behind our own gateway  | Clearly allowed                           | Stays out of the sandbox; a theft can't happen through it                            | Available if needed |
| `setup-token` stored by our app | Grey: close to "store" and "intermediate" | Readable in the sandbox, valid up to a year                                          | Rejected            |
| Provider injection (E2B)        | Most likely to break the terms            | Provider holds and intermediates it                                                  | Rejected            |

**Revisit if** you want Claude Code running in the cloud. Use the API-key gateway, or sign in inside the sandbox and accept the exposure. On E2B that sign-in starts without a browser: `claude auth login` prints the link and waits for a code, though no real sign-in was completed.

**What testing showed, 2026-11-01,** with Claude Code 2.1.316, a dummy token and a fake model API, so no real credential was involved:

| Check                                      | E2B                                                                                     |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| Scrub (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`) | Bash runs, but a dev server dies with its call, and `sudo`, Docker and home writes fail |
| Token readable through `/proc` without it  | Yes                                                                                     |
| Token in command text saved by provider    | Yes, logs API                                                                           |
| Per-command env saved by provider          | **Yes**, logs API; create-time env, files and stdin weren't                             |
| Provider injection                         | Works with Claude Code and a placeholder token; real Anthropic API not tested           |

## 8. Environments and secrets

**Status: Decided 2026-10-31.** Mimic Claude Code's cloud environments, with no extra layers.

- A user creates **named environments** in the client and picks one for each session request.
- The default environment is empty: no secrets of any kind.
- An environment holds exactly two things:

| Type               | Examples      | Who can see the value                         | Who can change it                                                | Reaches the sandbox? |
| ------------------ | ------------- | --------------------------------------------- | ---------------------------------------------------------------- | -------------------- |
| **Normal secret**  | Database URLs | The client, the agent and code in the sandbox | The client and the agent; agent edits show in the client at once | Yes                  |
| **Network secret** | API keys      | The client only                               | The client                                                       | Never                |

**How an agent gets a network secret:**

1. The agent asks for one, with the API's hosts and header.
2. The client shows the hosts, and the user enters the key, or only allows the hosts when the environment holds the key already.
3. It's added to the environment automatically.
4. E2B puts it in the header once the request has left the VM. The sandbox only ever has a placeholder.

Dropped on 2026-10-31: the four-layer proposal, including default install hardening.

**Decisions on the details:**

- **Setting a network secret:** you can add a key in Settings yourself, or the agent can ask for one when a session needs it. The agent never reads the value, though it can still use the secret on the hosts you allowed.
- **The user only ever enters the key** (2026-12-21, the owner's words: "I dont want to deal with hosts or headers. I only want to enter the key and want the agent to figure out everything underneath"). A key added in Settings goes nowhere until an agent asks for its hosts and the user allows them.
- **Allowed hosts:** the agent finds them, the client shows them plainly and you allow or decline them; you don't edit them. Otherwise an injected agent could send your Stripe key to `evil.com`. A host stays allowed for that environment, and deleting the secret takes it back.
- **The header is the agent's job alone.** It can change for hosts you've allowed without asking. It must be a header made for keys, by its name, because servers send others (`Origin`, `X-Request-Id`, `Idempotency-Key`) back in their answers, and object stores keep `x-amz-meta-…` and its like for anyone who reads the object.
- **Redaction:** none for normal secrets. The agent can read and edit them, so its view can't be hidden. Treat them as visible to the model and transcript, and only use dev-only values. Anything sensitive that travels in a header should be a network secret. A database password can't be one, so this is the remaining exposure.
- **Edits across sessions:** shared. The client shows one current value, with a record of which session changed it. A new value applies to later commands, so a dev server that's already running keeps the old one until restarted.
- **Storage:** encrypted in `state.db` with AES-256-GCM (2026-12-21). Network secret values can't be read back through the API, even by the client after sending them, like the model key.

**Settled when built (2026-11-03):**

- **Delivery:** E2B keeps per-command `envs` and command text in its logs API, so normal secrets can't go per command. Before each fresh agent command the server writes `<home>/.cloud-swe/env.json` (mode 600) through the files API, which E2B doesn't log, and moves it into place with one command whose text holds only paths. The command supervisor reads the file as it starts, so a running process keeps the values it started with. Nothing is written when nothing changed, and a replayed tool call reattaches without syncing. A snapshot or paused sandbox holds whatever is in its files and memory.
- **Naming:** the E2B template field is now `template` (`WORKSPACE_TEMPLATES`), so "environment" means only these named sets.

## 9. How network secrets reach the outside

**Status: Decided and built 2026-12-21.** E2B adds the header outside the sandbox, with its per-host header rules (`network.rules`, public beta). The owner's words: "otherwise I think E2B is probably the right thing to do", then "alrighty lets get this done then". [`network-secrets.md`](network-secrets.md) walks through it step by step.

It replaces the design of 2026-11-03: a daemon in the VM that answered for the secret hosts, forwarding to a `/net` route of ours that swapped the value in. That worked, but every program that behaved a little differently needed its own fix, and several could never work. The owner's bar: "I don't want to ship a worse product for the agents to work in. I want the agents to be able to do everything they could do locally on my Mac".

**The protection is that the secret is never in the VM.** An injected agent can still use a secret on the hosts it's allowed on, and can send other data anywhere.

| Option                                | For                                                                                                                    | Against                                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **E2B's header rules** (chosen)       | Any program, HTTP/2, gRPC and containers; no proxy, daemon or token of ours; about 2,400 fewer lines of code and tests | 10 hosts per sandbox; E2B holds the header values; one GitHub account per sandbox; tied to E2B                                  |
| Our daemon and `/net` route (removed) | Any number of hosts; values never left our server; a token per GitHub path                                             | No HTTP/2-only clients, gRPC or containers; 125 s to the first byte; a root daemon, a CA and a capability token to keep working |
| Merge our two proxies into one        | One thing to maintain instead of two                                                                                   | Keeps every limit above                                                                                                         |
| Infisical or another secret broker    | A finished product                                                                                                     | Still needs something in the VM to route traffic to it, and another service to run or trust                                     |
| Host E2B ourselves                    | No host limit                                                                                                          | Bare metal to pay for and run                                                                                                   |

**How it works:**

1. Before each fresh agent command, `syncSandbox` writes the env file (variables and placeholders) and, when a secret changed or GitHub's token is due, sends the finished headers to E2B. It makes no call when nothing changed.
2. E2B answers for a host with a rule using a certificate of its own, sets the header, and makes the real request. The value replaces whatever the program sent in that header.
3. The `cloud-swe` template makes programs with a certificate list of their own trust E2B's: environment variables for Node, Python, Deno and gRPC, entries for Chromium and Java, and a wrapper around `runc` for Docker containers and image builds.

**Rules:**

- **Every API key is a network secret by default.** Only when an environment runs out of hosts does the key that matters least become a normal secret. The owner's words: that is for keys they "wouldn't mind if those get leaked".
- **8 hosts per environment,** in all its network secrets together. E2B allows 10 per sandbox and GitHub takes 2, kept free even without the App, so an environment means the same everywhere.
- **One key per host and header.** Two secrets that would set the same header on the same host are refused when the agent asks, before you see a card. So is going over 8 hosts. A key that goes nowhere yet uses none.
- **A header is at most 2,048 characters** of plain text, whatever the format adds included.
- **Hosts are exact,** from the list the user allowed. A network secret may not name GitHub's hosts, package registries or E2B's own domains. E2B's API returns a sandbox's headers, values included, to whoever holds the key of the account it runs in, and a sandbox's port URL would hand a key back to the agent. An E2B key an agent works with must belong to another E2B team, also when it's a normal variable.
- **E2B's file and network calls are not in its logs; command text is.** So a value never goes into a command.

**What it doesn't cover:** a process in the VM can use a key on its hosts during the session, and a host that repeats request headers in its answer gives the key away. Allowed hosts must be trusted.

**Known limits:**

- Keys in a URL or a body, and signed requests (AWS SigV4), need a normal secret. The agent is told to say so.
- Only HTTPS on port 443 gets the header. Other ports still connect without it, and so does plain `http://`, so a key never travels unencrypted.
- Clients with a fixed certificate list refuse E2B's certificate for hosts with a rule: Python `stripe` needs `stripe.ca_bundle_path`.
- A new rule applies to new connections. One that is already open keeps the old header until the process reconnects.
- E2B's certificate authority can change when a sandbox resumes on another node. A process that read the old one at startup, such as a Node server, then fails HTTPS to hosts with a rule until it restarts. The agent is told to restart it.
- A deleted or replaced secret stops being sent with the next command, or within a keep-alive tick (2 minutes) while the agent works. A sandbox left idle after a run keeps the old header until it pauses or something wakes it.
- E2B refuses to change the rules of a paused sandbox. The sync runs only for a running one, and the rules survive a pause.
- Environment changes don't push over SSE; the client re-reads `GET /v1/environments`.

**Checked on real E2B sandboxes, 2026-12-21:** curl, Node `fetch`, Python `requests` and `httpx`, Deno, Go, Bun, `uv`, `mise`, Java from apt, Chromium, a Python gRPC client, HTTP/2 with and without negotiation; containers from Alpine, Debian, Node, Python and curl images; `docker build` with `ADD https://github.com/…` and `git clone`; and a private clone, push, branch delete, `gh repo view`, `gh pr list` and `gh auth status`. No token was found anywhere in the sandbox. A made-up key could not be sent elsewhere by faking the address: with an allowed host's name on another server's IP, E2B refused the certificate (502) and sent nothing. A different `Host` header does reach the allowed host's own server, where Cloudflare refused it (403); another shared CDN could in theory pass it on. Not tested: a cargo Git dependency.

## 10. Port URLs across sessions

**Status: Decided 2026-10-31.**

**Requirement:** one canonical URL per repo and port. You register it once with Google, GitHub or any OAuth provider, and it works for every session on that repo.

E2B's port URLs stay the same for one sandbox across a pause and resume, but two sessions get two different URLs, so this needs our own proxy.

**The catch:** if sessions A and B are both running port 3000, a request to the canonical URL can only reach one. Something has to choose.

**Design:** a Worker proxy on your own domain, which chooses per browser with a cookie. (Decided before the server left Cloudflare. Previews need a public address, which the server doesn't have, so a small Worker still fits; settle it when this is built.)

```text
https://myapp-3000.cloud-swe.dev  ->  whichever session this browser last opened
```

1. You open a session's preview from the client.
2. The Worker sets a signed cookie on the canonical host, pinning this browser to that session.
3. Every request from that browser reaches that session, including the OAuth redirect coming back.
4. The Worker strips its cookie before forwarding, and adds E2B's access token on the way to the sandbox.

Because the URL is now guessable, the pin cookie also acts as the access check. A request without it gets refused.

**Known limits:**

- **Two tabs, one browser:** they share the pin, so the last session opened wins. Switching mid-OAuth sends the callback to the wrong session.
- **App cookies are shared:** a login cookie from session A is also sent to session B, so you may need to sign in again.
- **No cookie, no route:** webhooks and server-to-server calls are refused, unless we add an opt-in unguessable URL per session.
- **Cross-site POST callbacks:** the cookie must allow these, for example for Sign in with Apple's `form_post`.
- **Sessions with no repo:** they have no canonical name, so they'd use a per-session URL.

**Protecting a session mid-flow:** agents test through `localhost`, so they don't need the canonical URL, and they don't wait for it. The client shows which session holds a URL. If that session served requests in the last minute or so, opening another one warns that the URL will move. The Worker can see recent requests, but not whether a tab is still open, so waiting until a URL is "free" isn't possible.

**Webhooks:** a webhook is another service calling your app's server when something happens, such as Stripe saying "payment succeeded" or GitHub saying "PR opened". No browser is involved, so there's no pin cookie and the preview proxy refuses it. This only matters when you're testing an app that receives them, so the opt-in per-session URL waits until a real app needs it.

**Rejected:** numbered slots (`myapp-1-3000`), because you'd have to register several URLs. Provider subdomains, because they come from a shared namespace you don't control.

The original repo's proxy gave each thread its own slug, so it didn't provide this either. Its own parent domain is the part worth keeping: a wildcard on a provider's shared domain would also match other people's sandboxes.

**E2B facts** (tested 2026-11-01, see section 13):

- Private by default: 403 without the access token, 200 with it. HTTP and WebSocket work.
- Host and token stay the same after a resume, and processes keep running, so the app needn't be restarted.
- Auto-resume wakes a paused sandbox on a request with the token in 0.6 to 1.3 s; a request without one doesn't wake it.

**To check or decide:**

- **Domain:** decided: your personal domain for now, as a single setting, with a $10 separate domain to reconsider later. Moving would mean changing that setting and re-registering OAuth URLs. Being the only user doesn't remove the risk: previews run code the agent wrote and dependencies it installed, and those can set or receive cookies scoped to the whole domain. Before building, check that nothing you care about relies on such cookies, and that the domain is on Cloudflare, which the wildcard needs.
- Apps may build wrong callback URLs if the provider needs its own hostname on proxied requests, unless they trust a forwarded host. The agent gets the canonical URL as an env var.
- WebSocket hot reload has to pass through the Worker.
- Certificates: I recall Cloudflare's free ones only covering first-level wildcards like `*.cloud-swe.dev`.
- How a pin behaves when its session's sandbox is stopped or deleted.

## 11. User snapshots, restore and fork

**Status: Decided 2026-10-31.** Low priority, not scheduled, because finished threads aren't reopened. The design stays in `architecture.md` for reference. The 7-day idle delete stays as is.

## 12. Which work continues during the hold

**Status: Decided 2026-10-31.** Proxy and infrastructure work counts as fixes, not features. New features stay on hold.

| Work                             | Type    | Depends on       | When                                             |
| -------------------------------- | ------- | ---------------- | ------------------------------------------------ |
| Docker project name per worktree | Fix     | Nothing          | Before any parallel workers                      |
| Preview proxy                    | Fix     | Section 10       | When decided                                     |
| Environments and secrets         | Feature | Sections 8 and 9 | After the hold                                   |
| `ask_user_question` and todos    | Feature | Nothing          | Done 2026-10-31, at your request during the hold |
| Conversation tree and reversal   | Feature | Nothing          | After the hold                                   |
| Background shells                | Feature | Section 8        | After environments and secrets                   |

## 13. Sandbox provider

**Status: Decided 2026-11-01, tested the same day, adapter built.** E2B is the only provider, because this is mainly a resume project with light cloud use. Boat was removed on 2026-11-02, so the code no longer branches on provider behavior. History: Freestyle (2026-09-07), Modal (2026-09-30), Boat (2026-10-29), E2B (2026-11-01).

**Testing:** live tests run on E2B. The Docker test double mimics E2B's pause, but Docker tests don't prove E2B.

**Accepted limit:** on E2B's Hobby tier a sandbox runs for at most 1 hour without pausing, and resuming resets that. Asking for more is refused or capped. Cloud sessions run Pi, whose loop is on the server, so a pause drops no model connection.

**Provider features (reversed 2026-12-21):** the rule was to stay off what only one provider has, where we could do it ourselves. Network secrets and GitHub access now use E2B's header rules, because our own version stayed worse (section 9). Port URLs would still go through a proxy of ours. A move to another provider needs one with the same feature; Cloudflare Sandboxes has it.

|                                 | Cloudflare                                           | E2B Hobby                                                      | Daytona Tier 1                                                             |
| ------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Start                           | $5 a month                                           | **$100 once, no card**                                         | **$200, no card**                                                          |
| Monthly base after that         | $5, includes about 2 hours                           | $0; projects are blocked at zero credits until you add a card  | $0; pay from a wallet                                                      |
| 4 vCPU, 8 GB, per hour          | $0.11 to $0.40 (12 GiB)                              | $0.33                                                          | $0.33                                                                      |
| Maximum disk                    | 20 GB                                                | **10 GiB** (20 on the $150 Pro)                                | **10 GB**                                                                  |
| When stopped                    | Disk gone without a snapshot                         | **Files and running processes kept, with no time limit, free** | Disk kept and billed past 5 GiB, archived free after 7 days; processes end |
| Longest continuous run          | Up to 6 hours after the Durable Object goes inactive | **1 hour**, reset by pausing and resuming                      | No limit found                                                             |
| Outbound network                | Open, with interception                              | Open, with allow and deny lists                                | **Essential services only**, unless you top up $500                        |
| Secret swap outside the sandbox | Built in                                             | Built in, public beta                                          | Upstream proxy setting only; tier availability unchecked                   |
| Port URLs                       | Through your Worker                                  | Private by default; an access token is required                | Warning page, skipped by a header; token changes after a restart           |

**Daytona's catch:** on Tier 1 and 2 a sandbox reaches only listed hosts, including GitHub, npm, PyPI, Anthropic and `*.workers.dev`. A database URL in an environment wouldn't connect, which breaks normal secrets. Removing that takes a $500 top-up.

**E2B's catches:** 1 hour on Hobby means long runs must pause, which drops open connections from code in the sandbox. Per-command `envs` and command text are kept in its logs API. Overwriting a file in `/tmp` through the file API can fail. 10 GiB is enough for most repos but tight for several large ones.

The 429s came from Cloudflare's addresses. Git now goes from the sandbox straight to GitHub, which avoids them (section 5).

At 10 hours a month at this size, E2B's credit lasts about 30 months and Daytona's about 60, if they don't expire first. Daytona's dashboard shows an expiration breakdown, and I couldn't find the terms for either.

**E2B test results, 2026-11-01.** Real sandboxes at 4 vCPU and 8 GB, built from an Ubuntu 24.04 template with E2B SDK 2.62.0, about 3.7 hours of sandbox time by my estimate. Claude Code runs used a dummy token and a fake model API.

| Check                      | Result                                                                                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SDK in the Workers runtime | Create, list by metadata, files, detached commands, pause, resume and kill all work in local `workerd`. Not yet run on deployed Cloudflare. 144 KiB gzipped alone                                                             |
| Create                     | About 1 s                                                                                                                                                                                                                     |
| Pause and resume           | 0.4 to 1.5 s and about 0.3 s, including with 6.5 GB of memory in use. Three cycles in one sandbox kept files, memory and processes, with the clock within 1 s                                                                 |
| Command supervisor         | The real supervisor from `runner.ts` keeps running through pauses, and cancellation works after a resume                                                                                                                      |
| Past 1 hour with a pause   | Paused at 50 minutes and resumed with a new 1-hour deadline. The supervisor, a dev server and Postgres in Docker were all still running at 72 minutes                                                                         |
| Hitting the limit          | A 2-hour create is refused, and `setTimeout` is capped at 60 minutes from the start. With `onTimeout: 'pause'` the sandbox pauses itself at 60 minutes and resumes intact in 0.3 s, so no separate pause timer is needed      |
| Disk                       | 10.25 GB free on a 14.25 GB disk with Docker, Chromium, Postgres, Redis, Node and build tools. Documenso plus Postgres in Docker leaves 7 GB. cal.com with its dependencies plus Postgres in Docker leaves 3.8 GB             |
| Docker                     | Containers, port mapping and image builds work, and they survive a pause                                                                                                                                                      |
| Native Postgres            | Fails to start until `ssl` is off, because its certificate is missing from `/etc/ssl/certs`. Then it works and survives a pause                                                                                               |
| Port URLs                  | 403 without the access token, and 200 with it. HTTP and WebSocket work. Host and token stay the same after a resume. Auto-resume wakes on a request with the token in 0.6 to 1.3 s, and a request without one doesn't wake it |
| Snapshot and fork          | Both work and keep files; a sandbox started from a snapshot took about 1 s                                                                                                                                                    |
| Network rules              | An allowlist blocks other hosts and IPs                                                                                                                                                                                       |
| GitHub 429s from E2B       | None in 16 rounds, one address, 8 minutes, no token                                                                                                                                                                           |
| Secret injection           | Works over HTTPS and survives a pause; used since 2026-12-21, see section 9                                                                                                                                                   |

**What the adapter does about each catch** (built 2026-11-01, in `server/src/workspaces/e2b.ts`):

- **Files in `/tmp`:** E2B's file API opens files as root, and `fs.protected_regular=2` stops that reopening another user's file in a sticky directory, even with `files.write` told to write as the file's owner (tested 2026-11-02). Writing as `root` works in place, keeping the inode, mode and hard links, but makes root the owner, which locks the agent out of the file. So a denied overwrite is written as root and then `chown`ed back to its owner and group. Nothing is deleted. Writes elsewhere take one request.
- **Logs:** no secrets go through per-command `envs` or command text. Create-time `envs`, files and stdin stayed out of the logs.
- **Duplicates:** there's no idempotency key on create, and the list takes up to about 0.5 s to show a new sandbox (6 measurements, 89 to 537 ms). So a lost create is found by listing on metadata, and concurrent retries share one lookup and create. More than one match fails closed as `sandbox_creation_unconfirmed`.
- **Resume:** running processes survive, so a resume leaves open commands open. An active run's keep-alive connects instead of renewing, because `connect` both resumes a paused sandbox and raises its deadline.
- **Connecting wakes:** every file or command call connects, about 200 ms with its read, and that resumes a paused sandbox. This is what carries a polled command past the hour. Only calls that may run the sandbox reach it (a run's tools and keep-alive, a new message admitted past the cap, stopping orphaned commands), so an idle sandbox stays paused.
- **Deadlines:** `setTimeout` fails on a paused sandbox with the same error as a deleted one, so a failed renewal is checked with an inspection before anything is concluded. `connect` never lowers a deadline, and raises it to at least 5 minutes.
- **Default user and size:** the `cloud-swe` template in `server/scripts/e2b-template.ts` ends on `user` and is 4 vCPU, 8 GB. The session's `template` field names the template.

**Tested live, 2026-11-01,** with `bun run test --e2b`, from a Worker in local Miniflare with a scripted model: the shared adapter checks, lost-create recovery, concurrent retries making one sandbox, a real session writing and editing files, a command surviving a pause under it with a message arriving while paused, the idle deadline after a run, and a background process alive after an idle pause. Treating a pause as the end of its commands makes the end-to-end test fail, so the test guards it.

**Known limits:**

- At the hour limit a sandbox stays paused until the next poll or keep-alive tick, so up to `KEEPALIVE_INTERVAL_SECONDS` if no command is being polled. Its background processes wait for that long.
- A command can be wrongly reported as lost if a sandbox paused just after its last heartbeat was read and nothing polled for 15 seconds. It's reported truthfully and never rerun, and it needs a pause inside a 200 ms window, so I've left it.
- The in-memory sharing doesn't survive a restart. A retry right after one could still make a second sandbox, which fails closed, and that sandbox then sits paused until removed by hand.

**Tested through the deployed Worker, 2026-11-02,** with the real model and real GitHub, by `experiments/e2b-e2e/` (in Git history before 2026-11-16): all 27 stages passed. It covers the E2B SDK on real Cloudflare and Git through the proxy, and the sandbox held no platform credential in its environment variables or files. A separate run took a 70-minute command past the hour limit: it ran once and its output reached the agent.

**Not tested:** E2B's Desktop sandbox, and pause failures, which the docs say can return 503.

**Disk target:** prefer installing databases directly in the template over running them in Docker.

## What other projects do

Reviewed 2026-10-31 from source and docs at each default branch; nothing was run. **None is a full Devin-style product, and none matches this design end to end.**

| Project                                                                     | What it is                                                                     | Where the agent runs  | Secrets                                                                          | Git in the sandbox                                                         | Port URLs                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------- |
| [Open-Inspect](https://github.com/ColeMurray/background-agents) (`f569ac5`) | Self-hosted background agent; closest product shape; several sandbox providers | In the sandbox        | Scoped and encrypted; sent once at sandbox create, so changes need a new sandbox | Real tokens, fetched on demand; no ref policy                              | Provider URLs; no proxy                         |
| [Open Agents](https://github.com/vercel-labs/open-agents) (`cf865e9`)       | Vercel template to fork                                                        | Outside, Workflow SDK | No model                                                                         | No token; Vercel's network policy adds headers; commits go through the API | Fixed ports on `*.vercel.run`                   |
| [Junior](https://github.com/getsentry/junior) (`e838c19`)                   | Sentry's Slack bot                                                             | Outside, Pi           | Placeholders; host-side credential swap by domain                                | Git brokered outside; writes need user authorization                       | None                                            |
| [Terragon](https://github.com/terragon-labs/terragon-oss) (`83142a1`)       | Background agent, no longer active                                             | In the sandbox        | Decrypted into the daemon's env                                                  | Long-lived user token in files                                             | None found                                      |
| [OpenHands](https://github.com/OpenHands/software-agent-sdk)                | Agent platform; cloud parts closed                                             | In the sandbox        | Injected only into commands that name them; output masked; `request_secret` tool | Token in the clone URL                                                     | Closed service in the cloud                     |
| [Coder](https://github.com/coder/coder)                                     | Dev environments with agents                                                   | Control plane         | In every workspace                                                               | Askpass fetches the token per prompt; no push limits                       | Name-derived, wildcard domain, per-port sharing |
| [opencode](https://github.com/anomalyco/opencode)                           | The agent itself                                                               | In its server         | Stored in SQLite                                                                 | Not applicable                                                             | None                                            |
| [moltworker](https://github.com/cloudflare/moltworker)                      | Personal assistant on Workers                                                  | In the container      | In process env                                                                   | None                                                                       | One port, via Worker relay                      |
| [Sculptor](https://github.com/imbue-ai/sculptor)                            | Desktop app, local worktrees                                                   | On the host           | Host env                                                                         | Host `gh` and git                                                          | Path-based, self-hosted only                    |

**This design goes further on:** one port URL across sessions, which none of them has.

**They're ahead on:** a shipped product surface (Open-Inspect's UI, terminal and backends), and a built placeholder credential system (Junior).

**Borrow:**

- **Section 5:** Open Agents commits through the API rather than `git push`, and `api.github.com` had 0 of 16 429s in our probe. This could replace the token-in-sandbox fallback, but it flattens history and has size limits. If a token ever goes in the sandbox, use Coder's or Open-Inspect's on-demand fetch rather than storing it.
- **Section 8:** OpenHands' `request_secret` takes a name and reason, never a value, and returns at once, with the outcome delivered later. That matches how `request_network_secret` works; add the user-confirmed domains. Its stream-safe masking is worth copying; per-command injection doesn't fit E2B, which logs per-command `envs`.
- **Section 9:** Junior's placeholders and its decrypt-only-credentialed-domains rule. Coder shipped base URLs first and a forward proxy later.
- **Section 10:** Coder's single-label wildcard (`*-apps.example.com` needs only `*.example.com`), its one-time key redirect into an HttpOnly cookie, and stripping its cookies before forwarding. Avoid path-based previews, because apps collide on one origin.

**Avoid:** tokens in remote URLs; global secrets in every workspace; limits that exist only in prompts or client-side wrappers; server-side Claude OAuth using Claude Code's client ID (Open-Inspect and Terragon do this), which looks like the "intermediate" problem in section 7.

## Immediate actions, separate from these decisions

- [ ] Delete the old GitHub App private key, because most of its lines leaked into a session transcript. The server has a new key since 2026-12-21; give local `.env` files one of their own first.
- [x] Revoke the old PAT (you reported this done).
- [x] Delete `cloud-swe/proxy-test-58c7d61b` on `bubbles` (you reported this done).

## Sources

Read 2026-10-31 unless noted; pages may change.

- [Claude Code authentication](https://code.claude.com/docs/en/authentication), [LLM gateways](https://code.claude.com/docs/en/llm-gateway), [gateway protocol](https://code.claude.com/docs/en/llm-gateway-protocol), [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), [cloud environments](https://code.claude.com/docs/en/cloud-environments)
- [Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments)
- The original repo: `~/Developer/cloud-swe/docs/agent-environment-competitors-research.md` (researched 2026-10-06) and `docs/backend-contract.md`, "Previews and browser"
