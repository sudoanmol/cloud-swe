# cloud-swe

A personal coding agent you can run from anywhere. Sessions run [Pi](https://github.com/earendil-works/pi) in a durable Cloudflare backend, with one E2B sandbox per session, and you'll follow and control them from a clean iOS app instead of a terminal.

**Status:** the cloud backend works end to end, tested live on a real clone, edit, push and draft PR. There's no client app yet.

## Architecture

Solid lines exist today. Dashed lines and dashed boxes are planned.

```mermaid
flowchart TD
    Client["iOS client"]:::planned
    Worker["Cloudflare Worker<br/>sign-in, API, Git proxy"]
    Thread["Session Durable Object<br/>one per session: Pi loop, its subagents, history, questions"]
    Keys["Credentials Durable Object<br/>API keys, GitHub tokens"]
    Models["Model provider"]
    Sandbox["E2B sandbox, one per session"]
    GitHub["GitHub"]

    Client -. "HTTPS and live stream" .-> Worker
    Worker --> Thread
    Thread --> Keys
    Thread -- "model calls" --> Models
    Thread -- "files and commands" --> Sandbox
    Sandbox -- "Git and gh, no token in the sandbox" --> Worker
    Worker -- "adds a short-lived token" --> GitHub

    classDef planned stroke-dasharray: 5 5
```

## Todos

**Core**

- [x] GitHub sign-in for one allowed account
- [x] A sandbox for each session, with safe retries when a create request is lost
- [x] Client-managed Anthropic API key, kept out of the sandbox
- [x] Durable messages, steering, follow-ups and cancellation
- [x] Conversation snapshots, history and live streaming, including tool activity
- [x] Every client on a session stays in sync
- [x] Read, write, edit and shell tools, including parallel calls and codemode
- [x] Safe recovery of commands after a restart, with no blind re-runs
- [x] Automatic compaction
- [x] Web search and page fetching
- [x] Keep-alive during a run, auto-stop after it and resume on the next message

**Git**

- [x] Clone, including private repos
- [x] Git proxy that keeps the token out of the sandbox
- [x] `gh` for pull requests and the rest of GitHub, with nobody approving (tested against a fake GitHub and real GitHub; not yet on E2B)
- [x] Git proxy retry on GitHub 429s (tested against a fake GitHub; not yet measured on real GitHub)

**Infrastructure**

- [x] E2B as the sandbox provider (proven through the deployed Worker, including Git through the proxy)
- [x] Environments with normal secrets and network secrets
- [x] Worker proxy for network secrets
- [ ] One port URL per repo and port, through a Worker proxy

**Features**

- [x] `ask_user_question` tool
- [x] Todos tool
- [x] Going back in a conversation (rewind): cuts a message and everything after it, with no branch list (Docker-tested with a scripted model; one real-model run)
- [ ] Optional code reversal when going back
- [x] Image attachments, served to the model from a public R2 bucket (Docker-tested with a scripted model; one real call proved Anthropic fetches from the bucket)
- [x] Background shells: the agent's `bash_background`, `bash_output` and `bash_stop`, with output and stop routes for the app (Docker-tested with a scripted model; one real-model run and one E2B run)
- [ ] Client terminal
- [ ] `agent-browser` automation
- [x] Subagents and an orchestrator: parallel workers in one sandbox, each in its own Git worktree, reporting back to the agent that started them (Docker-tested with a scripted model, and once on the real model without worktrees)
- [ ] Fork (attach is parked)
- [ ] Sandbox size selection and automatic cleanup

**iOS app**

- [ ] Session list
- [ ] Conversation view with tool cards, questions and secret requests

## Docs

| Doc                                                  | Holds                                                |
| ---------------------------------------------------- | ---------------------------------------------------- |
| [`docs/architecture.md`](docs/architecture.md)       | Design, security boundaries and dated decisions      |
| [`docs/mvp.md`](docs/mvp.md)                         | Detailed scope and status                            |
| [`docs/infra-decisions.md`](docs/infra-decisions.md) | Credentials, secrets, providers and the test results |
| [`docs/effect.md`](docs/effect.md)                   | Where Effect is used                                 |
| [`AGENTS.md`](AGENTS.md)                             | Rules for working in this repo                       |
