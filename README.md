# cloud-swe

A personal coding agent you can run from anywhere. Sessions run [Pi](https://github.com/earendil-works/pi) in a durable Cloudflare backend, with one E2B sandbox per session, and you'll follow and control them from a clean iOS app instead of a terminal.

**Status:** the cloud backend works end to end, tested live on a real clone, edit, push and draft PR. The iPhone app in `ios/` is built on top of it: it signs in with GitHub, starts and follows chats, answers the agent's questions and secret requests, and shows each chat's work log, changes and files.

## Architecture

```mermaid
flowchart TD
    Client["iOS app"]
    Worker["Cloudflare Worker<br/>sign-in, API, Git proxy"]
    Thread["Thread Durable Object<br/>one per session: Pi loop, history, questions"]
    Keys["Credentials Durable Object<br/>API keys, GitHub tokens"]
    Models["Model provider"]
    Sandbox["E2B sandbox, one per session"]
    GitHub["GitHub"]

    Client -- "HTTPS and live stream" --> Worker
    Worker --> Thread
    Thread --> Keys
    Thread -- "model calls" --> Models
    Thread -- "files and commands" --> Sandbox
    Sandbox -- "Git and gh, no token in the sandbox" --> Worker
    Worker -- "adds a short-lived token" --> GitHub

```

## What's next

Open work is tracked in the [Cloud SWE project on Linear](https://linear.app/anmol-hurkat/project/cloud-swe-50d5dc866033), one issue per item:

- **Todo:** wanted, not started.
- **Backlog:** parked, left out on purpose for now.

What is already built, and how each part was tested, is in [`docs/mvp.md`](docs/mvp.md).

## Docs

| Doc                                                  | Holds                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------ |
| [`docs/architecture.md`](docs/architecture.md)       | Design, security boundaries and dated decisions                                |
| [`docs/mvp.md`](docs/mvp.md)                         | Detailed scope and status                                                      |
| [`docs/infra-decisions.md`](docs/infra-decisions.md) | Credentials, secrets, providers and the test results                           |
| [`docs/effect.md`](docs/effect.md)                   | Where Effect is used                                                           |
| [`AGENTS.md`](AGENTS.md)                             | Rules for the whole repo; `protocol/`, `server/` and `ios/` each add their own |
