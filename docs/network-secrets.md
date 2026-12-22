# How the network-secret swap works

This guide explains, in plain words, how a network secret gets from your environment to an API like OpenAI without ever being inside the sandbox. It follows one request and points at the code for each step.

It explains the design; it doesn't decide it. The rules and decisions live in [`architecture.md`](architecture.md#environments-and-network-secrets) and [`infra-decisions.md` §9](infra-decisions.md#9-how-network-secrets-reach-the-outside). If this guide and those disagree, they win, and this guide should be fixed.

## The short version

- The sandbox never gets your real key. It gets a fake one, called a **placeholder**, in the env var, for example `OPENAI_API_KEY=cloudswe_ph_OPENAI_API_KEY_3f9a…`.
- Our Worker gives E2B, the company that runs the sandbox, a rule: "on every request from this sandbox to `api.openai.com`, set `Authorization: Bearer <the real key>`".
- E2B applies the rule outside the sandbox, after the request has left it. The request reaches OpenAI with the real key.

The code the agent runs doesn't change. `new OpenAI()` reads `OPENAI_API_KEY` and makes its call like always. It never knows the key was fake.

## The trip in one picture

```
 inside the sandbox (E2B VM)            E2B, outside the VM                    the internet
 ┌───────────────────────────────┐    ┌─────────────────────────────┐        ┌────────────────┐
 │ curl https://api.openai.com   │    │ is there a rule for         │        │ api.openai.com │
 │   Authorization:              │───►│ api.openai.com?             │───────►│                │
 │     Bearer cloudswe_ph_…      │    │ yes: set Authorization to   │        │ sees the real  │
 │                               │◄───│ Bearer <the real key>       │◄───────│ key            │
 └───────────────────────────────┘    └─────────────────────────────┘        └────────────────┘
                                                    ▲
                       our Worker sets the rules ───┘  before a command, when something changed
```

## Step 1: you save a key, and the agent finds out where it goes

You only ever enter the key. It gets there in one of two ways:

- **The agent asks for it.** A card in the chat shows the key's name, why the agent needs it, and the hosts it would go to. You paste the key.
- **You add it in Settings,** with a name and nothing else. It's kept, but goes nowhere yet: the prompt tells the agent it has "no host yet". When an agent needs it, the same card asks you to allow the hosts, with no key to enter.

Think of posting a letter. The **host** is the address: which company gets the key. The **header** is the slot in their door: the named line of the request where that company looks for it. A wrong address could give the key to a stranger, so you approve it. A wrong slot only means the key isn't found, so the agent picks it and can correct it without asking you.

The agent finds both in the API's docs and calls `request_network_secret`. The header is written with `{key}` where the value belongs:

| The API's docs ask for          | Header          | Format           |
| ------------------------------- | --------------- | ---------------- |
| `Authorization: Bearer sk-…`    | `Authorization` | `Bearer {key}`   |
| `x-api-key: sk-…`               | `x-api-key`     | `{key}`          |
| `Authorization: Basic dXNlcjo…` | `Authorization` | `Basic {base64}` |

The first is the default. `{base64}` is for HTTP Basic, where the value is `user:password`. The header must be one made for keys, by its name. Many servers send others back in their answer, such as `Origin`, and a tricked agent could read the key there.

The Worker stores the value in the `Credentials` Durable Object, next to a placeholder it makes up once and keeps, even when you change the value. A placeholder is a random string: sent anywhere without the rule, it's a wrong key.

## Step 2: the sandbox is brought up to date

Right before each new command, `syncSandbox()` in `server/src/sandbox/sync.ts` compares what the sandbox should hold with what it holds. When nothing changed it makes no call at all. Otherwise it does two things at once:

1. **The env file.** Normal variables with their real values, and network secrets as placeholders, go into `.cloud-swe/env.json`. The command supervisor adds them to the command's environment.
2. **The rules.** `networkHeaders()` in `server/src/environments.ts` works out the finished header for each host, and `setHeaders` in `server/src/workspaces/e2b.ts` hands them to E2B (`updateNetwork`). Each call replaces every rule the sandbox had, so a deleted secret stops working too.

If this fails, the command still runs and the agent gets a warning (`environment_stale`). The next command tries again.

The same check runs every two minutes while the agent works, so a secret you delete or replace also changes during one long command.

A running process reads its environment only once, so it keeps an old variable until it's restarted. A new rule applies to new connections straight away, but a connection that's already open keeps the old header.

## Step 3: E2B sets the header

HTTPS is encrypted between a program and the server, so nothing in the middle can change a header, unless it _is_ the server as far as the program can tell. That's what E2B does for hosts with a rule: it answers for `api.openai.com` with a certificate of its own, reads the request, sets the header and makes the real request onward.

Programs accept that certificate because E2B adds its signer to the sandbox's list of trusted ones when the sandbox starts. Some programs keep their own list, so our template points them at the system's:

- `server/scripts/e2b-template/sandbox-ca.sh` sets the variables that Node, Python, Deno and gRPC read, and adds the certificate to Chromium's list and to the folder Java's packages read.
- `server/scripts/e2b-template/runc` does the same inside Docker containers, which have a file system of their own.

Hosts without a rule are untouched, and their traffic stays encrypted all the way.

## GitHub works the same way

`git` and `gh` need GitHub's token, which must stay out of the sandbox too. When the GitHub App is configured, two rules carry it: `github.com` and `*.github.com`, which covers the API, uploads and gists. `GH_TOKEN` holds a fixed placeholder, `cloudswe_ph_GH_TOKEN`, so `gh` counts as signed in.

- **Whose token:** the account that owns the session's base repository, if the App is installed there. Otherwise the signed-in account, then any account with the App.
- **One account at a time:** a header rule can't choose a token per repository. Public repositories always work, whoever owns them. A second account's _private_ repositories don't, and `git_clone` says so.
- **Expiry:** a token lasts an hour. It's replaced 15 minutes before that, by the next command or by the keep-alive during a long one.
- **Your own token wins:** if your environment has a `GH_TOKEN` or `GITHUB_TOKEN` variable, the API hosts get no rule, because it would replace yours.

## Why this is safe, even though the agent can't be trusted

| What the agent can reach               | What it can do with it                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The placeholder                        | Nothing. It's a random string.                                                                              |
| The rules                              | Nothing. They live at E2B, outside the VM, and changing them needs our E2B account key.                     |
| Asking for another host                | Nothing until you allow it on the card. Decline a site you don't know.                                      |
| The hosts with a rule                  | Use the key there while the session lasts, for example to spend your OpenAI credits. It can't read the key. |
| An allowed host that repeats a request | Read the key, if that host prints request headers in its answer. So allow only hosts you trust.             |

What changed when we moved to E2B on 2026-12-21: **E2B now holds the finished headers**, in the sandbox's network settings. Before, the values never left Cloudflare. E2B already runs the machines and sees everything in them, so this trusts the same company with a bit more.

## What doesn't work, and what to do instead

| Case                                                          | What to do                                                                             |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The key goes in the URL or the body                           | Store a dev-only key as a normal secret                                                |
| The request is signed with the key (AWS SigV4)                | Store a dev-only key as a normal secret                                                |
| More than 8 hosts across an environment's network secrets     | Make the least important key a normal secret. E2B allows 10; GitHub takes 2            |
| Two keys for one host in the same header                      | Make one of them a normal secret, or use another environment                           |
| A header longer than 2,048 characters                         | Store the key as a normal secret                                                       |
| HTTPS on a port other than 443                                | No header is added there, and none on plain `http://`, so a key never goes unencrypted |
| A program with a fixed list of certificates (Python `stripe`) | Point its own setting at `$SSL_CERT_FILE`                                              |

A normal secret is a **variable** in the app. It's visible to the agent and in the transcript, so use one only for a key you could live with leaking.

## Where to read the code

1. [`protocol/src/environments.ts`](../protocol/src/environments.ts): the limits, `HeaderFormat` and `headerValue`.
2. [`server/src/environments.ts`](../server/src/environments.ts): `requestNetworkAccess` (what an agent's request needs from you), `setNetworkSecret`, `sandboxView` (what the sandbox may hold) and `networkHeaders` (what E2B gets). The tool is [`server/src/tools/secret-requests.ts`](../server/src/tools/secret-requests.ts).
3. [`server/src/sandbox/sync.ts`](../server/src/sandbox/sync.ts): the env file, the rules and GitHub's token.
4. [`server/src/workspaces/e2b.ts`](../server/src/workspaces/e2b.ts): `setHeaders`.

To watch it work:

- [`server/test/network-secrets.test.ts`](../server/test/network-secrets.test.ts) and [`server/test/github-access.test.ts`](../server/test/github-access.test.ts) run a real session in Docker. [`server/test/sandbox-network.ts`](../server/test/sandbox-network.ts) stands in for E2B: it sets the headers the way E2B does.
- [`server/test/e2b-live.test.ts`](../server/test/e2b-live.test.ts) and [`server/test/github-live.test.ts`](../server/test/github-live.test.ts) check the same on real sandboxes.
