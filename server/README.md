# Server

The Cloudflare Worker and its Durable Objects. Routes are in `src/index.ts` and `src/sessions/routes.ts`, bindings in `src/env.ts` and `.env.example`, and each source file's header says what it does. This file holds setup steps and the rules the code doesn't make obvious.

## Running and deploying

- `pnpm dev` runs Wrangler with the root `.env` (copy `.env.example`). `pnpm --filter server deploy` deploys; CI deploys `main` after its checks pass.
- Production bindings are Wrangler secrets. Nothing defaults to a development secret, and tests inject their own bindings.
- Never point a deployed Worker at a local Docker sandbox; use E2B. `WORKSPACE_BACKEND=docker` exists only inside `pnpm test`.
- `pnpm --filter server e2b:template` builds the `cloud-swe` E2B template: once per account, and again whenever the sandbox recipe changes (a new tool such as `gh` reaches real sandboxes only then).

## Live tests

`pnpm test --e2b` bills real sandbox time and deletes the sandboxes it made, found by their `cloudSweWorkspace` metadata. `--github` is free and writes only to the public scratch repository `sudoanmol/cloud-swe-e2e`; it deletes its branches even on failure. With `--e2b --github` the test Worker is public through a cloudflared quick tunnel for the run, so its bearer token is random per test process. Quick tunnels allow 200 requests in flight, carry no server-sent events and have no uptime guarantee.

## Network secrets

Code in the sandbox sends a placeholder unchanged; the egress daemon (`src/sandbox/egress-daemon.ts`) routes only secret hosts to the Worker's `/net` route (`src/sandbox/network-proxy.ts`), which swaps the value in. The design rules are in `docs/architecture.md`. When debugging: a refusal `/net` writes itself (401, 403, 404) has no end-of-body trailer, so the daemon drops the connection and the sandbox sees `EOF` or curl's `000`; read `/var/log/cloud-swe-egress.log` and call `/net` directly to see the answer.

## GitHub App

Register one at <https://github.com/settings/apps/new>, then install it on the repositories agents may use. A clone of any other repo goes anonymously. Nothing in the app asks for approval, so the App's permissions, the repositories you pick and GitHub's own branch protection and rulesets are the only limits on what agents do there. Put a ruleset on `main`: a prompt-injected agent can otherwise merge or force push.

- Callback URL: `$PUBLIC_URL/v1/auth/callback/github`. Leave "Request user authorization during installation" off.
- Webhook: off. Where it can be installed: only this account.
- Repository permissions: at least Contents read/write and Pull requests read/write, plus Metadata read (mandatory). Add whatever else agents should reach with `gh`, such as Issues, Actions or Checks: the App's permissions are the ceiling. Workflows read/write only if agents must edit `.github/workflows`.
- Account permissions: none. Commits, PRs and comments show as the app bot, and commits credit the signed-in account with a `Co-authored-by` line.
