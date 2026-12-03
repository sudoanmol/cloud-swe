# cloud-swe

A personal coding agent you can run from anywhere. Sessions run [Pi](https://github.com/earendil-works/pi) in a durable Cloudflare backend, with one E2B sandbox per session, and you'll follow and control them from a clean iOS app instead of a terminal.

**Status:** the cloud backend works end to end, tested live on a real clone, edit, push and draft PR. The SwiftUI client in `ios/` is in its first build.

## Architecture

Solid lines exist today. Dashed lines and dashed boxes are planned.

```mermaid
flowchart TD
    Client["iOS client"]:::planned
    Worker["Cloudflare Worker<br/>sign-in, API, Git proxy"]
    Thread["Thread Durable Object<br/>one per session: Pi loop, history, questions"]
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

## What's next

Open work is tracked in the [Cloud SWE project on Linear](https://linear.app/anmol-hurkat/project/cloud-swe-50d5dc866033), one issue per item:

- **Todo:** wanted, not started.
- **Backlog:** parked, left out on purpose for now.

## Docs

- [`docs/architecture.md`](docs/architecture.md): why the design is shaped as it is, and its security boundaries. Decision history is in `git log`.
- [`protocol/README.md`](protocol/README.md): rules every client follows. [`server/README.md`](server/README.md): setup and deploy.
- [`AGENTS.md`](AGENTS.md): rules for working in this repo.
