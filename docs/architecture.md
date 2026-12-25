# How the server works

What the parts are and the rules that hold them together. Why it is this way: [`decisions.md`](decisions.md). What clients rely on: [`protocol/README.md`](../protocol/README.md).

```text
iPhone app, browser, scripts
      |  https, tailnet only (tailscale serve)
      v
Bun process on 127.0.0.1:8787, run by systemd
  sign-in, routes, body limits                    app.ts, account/
  one controller per chat                         sessions/controller.ts
    the harness: model loop and transcript        harness/  --> Anthropic, Google, OpenAI
    tools and commands                            tools/, commands/  --> a sandbox per chat, at E2B or on our own server
    MCP servers                                   mcp/  --> each server's own address
  hourly sweep                                    services.ts
      |
      v
DATA_DIR: state.db, attachments/, skills/
```

## What is stored where

| Path under `DATA_DIR`                           | Holds                                                                                                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state.db`                                      | Everything but images: chats, their transcripts and runs, and sealed keys, environments and MCP servers. The tables and what they are for: `server/src/db/migrations.ts` |
| `attachments/<session>/<id>.model`, `.original` | Images                                                                                                                                                                   |

The sandbox owns the files, processes and Docker data of its chat. Which sandbox a chat has, its state and the cap are in `state.db`.

## Starting and stopping

- **Start:** the port is bound first, so a second server stops before it opens a chat. Images of chats with no row are removed. If `state.db` is missing beside images, the server refuses to start, because it would remove them all. Then every chat with work left goes on: its run continues, open commands are looked up by ID, owed answers are sent, and sandboxes that were being made are finished.
- **Stop:** streams end, and the chats and the sweep get up to 10 seconds. A command that was running is found again at the next start.
- **Crash or power loss:** the same without the goodbye. Every commit is flushed, so the server knows about each command it sent.

## Requests

- A client makes an operation ID once and repeats it on every retry. The server saves the intent before it acts, so a repeat finds the first result and never acts twice.
- SQLite answers synchronously, so a read, a decision and a write in one transaction can't be interleaved with anything. A request waits for the outside world first, then decides in one such transaction.
- Listing and searching open no chat.
- A message is refused before it wakes a sandbox when its provider has no key.

## Commands

A command can outlive the request, the server and a pause of its sandbox. These rules make sure it never runs twice:

1. The server saves the command's ID and intent, then sends it.
2. In the sandbox, a small supervisor claims that ID. A second delivery of the same ID finds the claim and does nothing.
3. The supervisor writes a heartbeat every 200 ms, the output, and the exit. The server stays connected to a command it waits for, to read the end at once, and otherwise reads every half second. After any interruption it reads those by ID.
4. A command that stops reporting ends as `lost`. A cancel marker is written first, so it can't start late. What it already did may have happened, and the agent is told so.
5. While the sandbox can't be read, the outcome is `uncertain`, and the chat takes no new work until it is known.

A job looks every 5 seconds while a command nobody waits for is open. `specs/Commands.tla` checks the order of these steps.

**Background commands** use the same supervisor but nothing polls them: the agent's tools, the app's output view and each keep-alive tick refresh them.

## Sandboxes

```text
created -> running <-> paused -> deleted
                deadline   tool call   a time without activity
```

Two **sandbox providers** can run them: E2B, and [a server of our own](../sandbox-host/AGENTS.md) with a VM per sandbox. `WORKSPACE_BACKEND` says where new ones go. A chat keeps the one its sandbox was made at, so both can be in use.

|                                | E2B                                                            | Our own server                                  |
| ------------------------------ | -------------------------------------------------------------- | ----------------------------------------------- |
| How many run at once           | `MAX_SANDBOXES`                                                | As many as its memory holds; the server decides |
| No room                        | The chat is refused at once                                    | The chat waits in line, 10 minutes at most      |
| Stays awake after a run        | About 6 minutes                                                | 1 hour, or until another chat needs the memory  |
| Deleted without activity after | 7 days                                                         | 30 days, or sooner when its disk is nearly full |
| A changed or deleted key       | Reaches it with the next command, or within 2 minutes of a run | Reaches it at once, asleep too                  |

- **A new chat** is answered with `workspace.state` `starting`, as soon as the cap has a slot for its sandbox. The sandbox is made in the background and gets its environment, and then the clone of the base repository starts first in it. Meanwhile the chat takes messages and asks the model. Only a tool call or something the app reads from the sandbox waits, all on the same attempt (`Provisioner` in `sandboxes/provision.ts`), and stopping the run ends a tool's wait.
- **One that can't be made** fails the tool that waited, with the reason for the agent, and the chat reads `unreachable`. The next message, tool call or app read tries again. After a clear refusal it needs a new slot. A clone that fails, or that a crash cut off, is left to the agent's `git_clone`.
- **Creation:** our own server takes the ID the sandbox should have, so asking twice makes one. It may answer while the VM still starts, and the sandbox gets its row once it runs: if the wait for it fails, the next try finds the same one, wakes it if it sleeps, and sets it up. One that the server deleted before then counts as deleted. E2B has no such key, so there each sandbox is labelled with the chat's workspace ID. Before creating one whose ID was never recorded, the server lists by that label. One match is used; more than one, or an incomplete list, stops with an error instead of making another. E2B's list shows a new sandbox up to half a second late, so after a create without a clear answer the next attempt first waits 5 seconds (`SANDBOX_LANDING_MS`).
- **Running:** a sandbox pauses at its deadline and keeps its files and processes. While a run is active, a tick every 2 minutes pushes the deadline out and also resumes one that was paused under a command: by E2B at its plan's 1-hour limit, or by our own server when its machine shut down. Without room for it there, the tick waits in line for the chat. After the run it gets the shorter time in the table.
- **Paused:** a tool that needs the sandbox, or opening files or changes, wakes it. A message alone doesn't, so a question, an MCP call or a to-do list costs no sandbox time and works while the cap is full. Nor does a background command's output or stop in the app.
- **Deleted:** the sweep deletes one that had no activity for the time in the table, at the provider it was made at. The next message gets a new, empty one, and the model is told once which repositories and commands went with the old. A row stays `deleting` until the provider confirmed it.
- **The cap** counts sandboxes at E2B. A slot is taken in the same transaction as the check. When the cap looks full, the stored states are first corrected against E2B. `specs/SandboxCap.tla` checks this. Known limit: E2B resumes a paused sandbox on any file or command call, so one that pauses just before such a call can pass the cap by one.
- **Waiting for room:** when our own server has no memory left for a sandbox, nothing was made or woken, so asking again is safe. The chats wait in one line, first come, first served (`sandboxes/room.ts`), and the first asks every 3 seconds. The chat reads `waiting`, and stopping the run ends the wait. After 10 minutes the tool fails with `sandbox_no_room`, and after a minute without an answer, or with a sandbox that can't start, with an error that says so. What the app reads, a stop and a message to a chat whose sandbox was deleted don't wait: without room they fail at once. A sandbox that works is never put to sleep for another chat. The line is only in memory: after a restart, the runs that go on ask again.
- **Orphans:** each installation stamps its sandboxes with an ID of its own. The sweep looks at every provider it has a key for and deletes only those, when no row points to them.

## The harness

`server/src/harness/` runs the agent. Its loop (`runner.ts`) keeps nothing in mind: before every step it reads from `state.db` what to do next, so a restart, a stop and a new message all go on the same way.

- **The transcript only grows.** An entry is a message, an answer, a tool's result, a summary or a notice. A rewind starts a new conversation that shares the entries above the cut.
- **A tool's result names its call** by the answer's entry and the call's ID, because a call ID alone can come again.
- **The calls of one answer run side by side,** and each result is saved as its call ends. After a restart, a call that is safe to repeat runs again; for any other the model is told that it was cut off. `bash` is safe because it finds its command by ID.
- **An answer that is empty, only thinks or was cut at the output limit** never ends a run as done. A notice, or the results of the calls that were cut, asks the model to go on, twice in a row at most, and then the run fails (`harness/unfinished.ts`).
- **An overloaded model** is asked again up to 30 times over about 26 minutes. The count and the next try are saved, so a restart goes on with them. Any answer sets the count back. A billing error fails at once.
- **A long conversation** is summarized before the request that would not fit, or after the provider refuses one as too long. The newest 20,000 tokens or so stay as they are, and so does the newest answer with its results, which the model hasn't read yet, unless there is nothing older to summarize. A summary waits for calls that still run. The chat's present model writes it. It is asked at the end of the chat itself while the provider has that in its cache, which costs a tenth of the price or less. Otherwise, or when the answer hasn't the headings of a summary, it is given the chat as text, with long output cut, and the longest parts are shortened first when that is still too long, but never the summary before (`harness/compactor.ts`).
- **Old tool output is folded** when the provider has lost the chat from its cache, after 5 minutes without a request (30 with OpenAI, which keeps it for longer) or with another model, because all of it is written again then anyway. It is also tried when a chat got too long, and spares it the summary if that is enough, judged by how many tokens the provider counts for such text. Of a long result the model then reads a few lines, and where the rest is; the app still shows everything (`harness/fold.ts`). The newest four results stay whole. So do those that a summary kept, until the model has answered over them or the chat is still too long, and what can't be read again: the answer of any tool that may have changed something, any answer of an MCP server, of which only the newest are stored in full, and all that came from a sandbox that was replaced, because its files are gone.
- **While a command runs,** a chat on Claude is kept in that cache: the last request is sent again every four and a half minutes with an answer of one token, for an hour at most (`harness/warming.ts`). After an error it is tried once more, just before the cache is lost. An idle chat isn't kept there.
- **The model can change at any time,** also during a run: the next request uses the new one. pi-ai rewrites the history for it at each request, so nothing is handed over. Messages, calls, results, images and summaries stay, and a call of a tool by a name that a provider would refuse is sent with one that it takes; the earlier model's thinking is left out, because no other model can use it.
- **What is still being written or run** is only in memory (`live.ts`). The app sees it beside the transcript.

## What the agent is told

The system prompt is the same all through a chat, so the model's cache holds. What the agent learns on the way is added at the end of the transcript, as a `notice` or with a tool's result (`server/src/guidance/`, and `prompts/index.ts` for the environment):

- **The environment:** the names of its variables and network secrets, and again when they change.
- **The base repository:** its address and folder, before the first answer, unless the agent cloned it itself.
- **`AGENTS.md`:** the one at the top of the base repository once its clone is there, and those of deeper folders with the first file tool that touches a file under them, or the first `bash` command that names the folder. At most 32 KB of each. The first answer never waits for them.
- **Skills:** a list of names and when to use each, at most 12 KB. The `skill` tool loads the text of one. They come from `.agents/skills` of the chat's repositories, and from the owner's own, which [`deploy/skills.sh`](../deploy/skills.sh) copies to `<DATA_DIR>/skills`. The owner's wins a name. One that is only text needs no sandbox; the other files of one are copied into the sandbox, and only there do its scripts run.
- **`/name`** at the start of a message loads that skill. It is the only way to one with `disable-model-invocation: true`, which isn't listed.

What the agent has already is read from the transcript, so after a summary or a rewind it is given again what it lost.

## Messages

- A steer joins the run at its next step. A follow-up starts a run of its own after the last one ends, one at a time.
- Taking a message in is one write: it is saved whole or refused, and from then on the harness sees to it.
- A cancel names one message. If it still waits, only it is withdrawn. If it runs, the run and everything waiting stop, and the texts go back to the client.
- Answers to the agent's questions and secret requests are saved first, then sent as a message. One that can't be sent is tried again every 15 seconds. If a cancel withdraws it, the agent reads it with the next message instead.
- `specs/Inputs.tla` checks these steps.

## GitHub

- **Access:** the GitHub App makes one token per account it is installed on, for every repository picked there. What runs the sandbox adds it, outside, to each request to `github.com`, `api.github.com` and `uploads.github.com`, so `git`, `gh`, package managers and containers work with no setup. `GH_TOKEN` in the sandbox is a placeholder that makes `gh` count as signed in. A `GH_TOKEN` or `GITHUB_TOKEN` of the user's own wins for the API.
- **One account per sandbox:** the base repository's owner if the App is installed there, else the signed-in account, else any. A second account's private repositories answer "not found", and `git_clone` says why. Public ones always work.
- **Tokens** last an hour, stay in memory and are replaced 15 minutes before they end.
- **Limits** are GitHub's: the App's permissions, the repositories picked, and branch rules. Put a ruleset on `main`, or an agent that was taken over can merge or force push.
- **Commits** are by the app's bot. A `prepare-commit-msg` hook adds the owner as co-author. It is registered twice, in `.git/hooks` and in Git's config, because tools such as husky replace the hooks folder.

## MCP servers

The server is the client of every MCP server, with the official SDK, over HTTP (`server/src/mcp/`). [`deploy/README.md`](../deploy/README.md#mcp-servers) says how to add one.

- **Two tools reach them all:** `mcp_search` finds tools and their arguments, and `mcp_call` runs one. A chat has them while there is a server. A call never wakes the sandbox.
- **The catalog** (`Mcp.catalog`) is what a chat is told once, and again after a summary, in 4 KB: each server says as much as fits, from its number of tools to their whole schemas. It is made from the stored lists and waits for nothing.
- **Connections** are made on first use and closed after 5 idle minutes. A server has 10 seconds to answer (`MCP_CONNECT_MS`), and one that failed isn't asked for its tools again for 30. A list of tools is stored, and asked for again in the background once it is 10 minutes old.
- **A call is sent once.** It ends after 2 minutes (`MCP_CALL_MS`) or with the run. When a failure leaves open whether the tool ran, the agent is told so. After a restart it isn't run again.
- **A long answer** (over 14 KB) is stored whole with the chat and goes with it. The agent gets its start and end, and reads on by its ID.
- **Keys and sign-ins** are sealed with the whole configuration, since an address can hold a key too. A server's own values are taken out of everything it answers, so one that repeats its key shows the agent nothing. OAuth starts only from a client's test of the server, and its tokens are refreshed by themselves.

## Keys and secrets

| Tier                 | Examples                                     | Rule                                                          |
| -------------------- | -------------------------------------------- | ------------------------------------------------------------- |
| Platform credentials | Model key, GitHub token, an MCP server's key | Never enter a sandbox                                         |
| Network secrets      | Any API key sent in a header                 | The sandbox holds a placeholder; the header is set outside it |
| Variables            | Database URL                                 | Enter the sandbox; the agent can read and change them         |

[`network-secrets.md`](network-secrets.md) says how the second kind works and what it doesn't cover. An **environment** is a named set of the last two, chosen when a chat is created. It holds for later commands: a process that already runs keeps its old values.

What this defends against, most likely first: accidents, an agent working around a block, a malicious dependency, a web page that gives the agent orders, and a secret ending up in a log or transcript. Keeping a value out of the sandbox stops theft, not use: a process in the sandbox can still spend a key on its allowed hosts.

## Traces

With an OpenTelemetry address in its settings, the server sends a trace of every run ([`.env.example`](../.env.example)). Without one it makes none and opens no connection.

```text
agent.run                 from the message to the end of the run
  sandbox.wake            creating or resuming the sandbox
  gen_ai.chat             one request to a model: tokens, cost, time to the first token
  tool.<name>             one tool call; of an MCP server's tool, tool.mcp.<server>.<tool>
  agent.compaction        a summary, with its own gen_ai.chat
  cache.warming           the last request again, to keep its prompt cache while a command runs
```

What happens outside a run, such as a new chat's sandbox, is a trace of its own. A run that a restart cut goes on in a second trace with the same session ID.

Before anything is sent, `lib/redact.ts` takes out every value of 8 characters or more that the server knows to be secret, keys of well-known formats, the password in an address, and whatever follows a word like `password=` or `STRIPE_SECRET_KEY=`. An image is sent as its attachment ID, and long text is cut. Sending happens in the background: a service that is down loses traces, never a run.

## Logs

Each server writes one line of JSON per event to its own journal. `deploy/logs.sh` puts the two in order of time, with the chat's runs and commands from the database. What the model was asked and answered is in Langfuse, under the chat's ID.

Every line has `time`, `level` and `event`, and the IDs that apply: `chat`, `run`, `command`, `sandbox`. A chat's sandbox is made with the chat's ID, so the sandbox server's lines have it too. `ms` is how long it took, `reason` why.

| App server                                                                                               | When                                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `Server started`, `Server stopping`, `Chat goes on after a restart`                                      | With the commit that runs                                                                                                |
| `Run started`, `Run ended`, `A run failed`                                                               | With the outcome                                                                                                         |
| `Command started`, `Command ended`                                                                       | With the exit code, or `lost` and why. Never its text                                                                    |
| `Sandbox made`, `awake`, `not made`, `not woken`, `found asleep`, `found deleted`, `replaced`, `deleted` | With the sandbox provider                                                                                                |
| `Waiting for room`, `Waited for room`                                                                    | The sandbox server had no memory for it                                                                                  |
| `Call failed`                                                                                            | A service didn't do what was asked. `to` is the model provider, GitHub, Firecrawl, an MCP server or the sandbox provider |
| `Request failed`, `Request slow`                                                                         | An answer of 400 or more, or one that took over a second. By the route's pattern, never the path                         |
| Any other line at level `error`                                                                          | Something unexpected was thrown: `error` is its class                                                                    |

| Sandbox server                                      | When                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `Booted`, `Awake`, `Asleep`                         | `reason` is `idle`, `room` when it made some for another, or `asked`                                                |
| `Room asked for`                                    | A sandbox is to start: what it needs, what is free, and whether it was `given`                                      |
| `Memory is short`, `Caches cleared`                 | What is done about it, and the three biggest processes of each sandbox, by name                                     |
| `Process killed for memory`, `A VM ended by itself` | Inside a sandbox by its kernel, or the whole sandbox, where `reason=oom-kill` is this server's memory running out   |
| `Sandbox uses`, `Server uses`                       | Every minute: memory held here (`heldMB`) and used inside (`usedMB`), swap, disk, CPU, load, and how many are awake |
| `Proxy`                                             | A request that got a secret header: the host and the status                                                         |
| `… done`, `… failed`                                | What the server did by itself, such as `Cleaning: drop image`                                                       |

A line never holds a secret, a header, a query, a body, a command, a file's name or content, a prompt, or text from outside. One exception: when a VM doesn't boot, the sandbox server logs the end of its console.

## Models

Model calls run in the server. pi-ai gets a read-only view of the keys, which are opened for each request, so a new or deleted key counts from the next one. Without a key set by a client, the one in the server's settings is used; deleting a key turns that off too. A provider's error text is replaced before it can be stored.

The prompts are in `server/src/prompts/`. A tool's description is next to the tool, except those of the four file and shell tools in `prompts/tools/`.
