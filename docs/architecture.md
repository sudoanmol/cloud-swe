# How the server works

What the parts are and the rules that hold them together. Why it is this way: [`decisions.md`](decisions.md). What clients rely on: [`protocol/README.md`](../protocol/README.md).

```text
web app, scripts
      |  https, tailnet only (tailscale serve)
      v
Bun process on 127.0.0.1:8787, run by systemd
  sign-in, routes, body limits                    app.ts, lib/http.ts
  the web app's files                             web-app.ts  <-- web/dist, built by the deploy
  one controller per chat                         sessions/controller.ts
<<<<<<< HEAD
  live socket: the chat list, open chats          sessions/live-socket.ts
    the harness: model loop and transcript        harness/  --> Anthropic, Google, OpenAI, OpenCode
    tools and commands                            tools/, commands/  --> a sandbox per chat, at Boat
||||||| parent of 585bb6b9 (feat(sandboxes): run sandboxes at InstaBox too)
    the harness: model loop and transcript        harness/  --> Anthropic, Google, OpenAI
    tools and commands                            tools/, commands/  --> a sandbox per chat, at Boat
=======
    the harness: model loop and transcript        harness/  --> Anthropic, Google, OpenAI
    tools and commands                            tools/, commands/  --> a sandbox per chat, in the cloud
>>>>>>> 585bb6b9 (feat(sandboxes): run sandboxes at InstaBox too)
    MCP servers                                   mcp/  --> each server's own address
  hourly sweep                                    services.ts
      |
      v
DATA_DIR: state.db, lock, attachments/, uploads/, skills/
```

## What is stored where

| Path under `DATA_DIR`                           | Holds                                                                                                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state.db`                                      | Everything but files: chats, their transcripts and runs, and sealed keys, environments and MCP servers. The tables and what they are for: `server/src/db/migrations.ts` |
| `attachments/<session>/<id>.model`, `.original` | The files of a chat: those the person sent, and the images and pages its tools made. `.model` is the copy of an image that the model sees                               |
| `uploads/<id>.original`, `.model`               | Files that were attached and not sent yet, for 7 days and 2 GB at most. They aren't in the backup                                                                       |

The sandbox owns the files, processes and Docker data of its chat. Which sandbox a chat has and its state are in `state.db`.

## Starting and stopping

- **Start:** the server first locks its data folder (`lock`) for as long as its process lives, so a second one on the same data stops before it changes anything. Then it binds the port. Files of chats and uploads with no row are removed. If `state.db` is missing beside files of chats, the server refuses to start, because it would remove them all. Then every chat with work left goes on: its run continues, open commands are looked up by ID, owed answers are sent, and sandboxes that were being made are finished.
- **Stop:** the live sockets close, and the chats and the sweep get up to 10 seconds. A command that was running is found again at the next start.
- **Crash or power loss:** the same without the goodbye. Every commit is flushed, so the server knows about each command it sent.

## Requests

- A client makes an operation ID once and repeats it on every retry. The server saves the intent before it acts, so a repeat finds the first result and never acts twice.
- SQLite answers synchronously, so a read, a decision and a write in one transaction can't be interleaved with anything. A request waits for the outside world first, then decides in one such transaction.
- Listing and searching open no chat.
- A message is refused before it wakes a sandbox when its provider has no key or sign-in.

## Commands

A command can outlive the request, the server and a pause of its sandbox. These rules make sure it never runs twice:

1. The server saves the command's ID and intent, then sends it.
2. In the sandbox, a small supervisor of its own (`sandbox-exec supervise`, pinned in `deploy/sandbox-exec.sh` from `sudoanmol/sandbox-host`) claims that ID. A second delivery of the same ID finds the claim and does nothing.
3. The supervisor writes a heartbeat every 200 ms, the output, and the exit. The server stays connected to a command it waits for, to read the end at once, and otherwise reads every half second. After any interruption it reads those by ID. When the kernel killed something for want of memory meanwhile, the output ends with a line that says so.
4. A command that stops reporting ends as `lost`. A cancel marker is written first, so it can't start late. What it already did may have happened, and the agent is told so.
5. While the sandbox can't be read, the outcome is `uncertain`, and the chat takes no new work until it is known.

A job looks every 5 seconds while a command nobody waits for is open. `specs/Commands.tla` checks the order of these steps.

**Background commands** use the same supervisor but nothing polls them, unless the agent is to be woken for one: the agent's tools, the app's output view and each keep-alive tick refresh them.

**A command that takes long** never holds up a chat, and no time limit of the server's ends one (`commands/wakes.ts`):

- **The call hands it over.** After 2 minutes, or as many as the agent asked for with `wait` (10 at most), `bash` returns the output so far, and the command becomes a background command: the same process, supervisor and ID, moved in one write. A call that runs again finds that, and gives the same answer. The limit on background commands refuses new ones, never this.
- **The agent is woken** when the command has ended or is lost, and every 30 minutes while it runs (`COMMAND_REMIND_MS`), so that a stuck one is noticed. For one it started in the background itself, it asks for that with `wake`: a dev server never ends. The message is a row in `thread_deliveries`, written with the command's end, so it joins the run going on or starts one, and it holds back a subagent's report. A command that hangs reminds 20 times at most, ones that couldn't be delivered included. Its end is still told after that, until it has run for a day. Then the agent is told that it is let go: the chat no longer waits for it, the sandbox may sleep, and a subagent's report goes out. None of it counts as a step without a person: it is about what the agent itself started.
- **The end is told once.** What the agent has read with `bash_output`, or stopped with `bash_stop`, sends no message, and one that is on its way or waits in the queue is taken back. A wake that was promised is kept, also at the last step without a person.
- **While a wake is owed** the sandbox is kept awake as during a run, the job above looks at the command, and the chat reads `waiting`.
- **A message sent into the run ends a wait** of `bash` or `bash_output` after 3 seconds, so the agent reads it at once and the command goes on. So does an answer to a question or a secret request. A queued message doesn't.
- **The person's stop** stops what a call handed over, also while the chat only waits, or its run has failed and a command would start it again, and takes every wake back. A command that it started in the background goes on. A stop that a restart cuts off is carried out after it. A rewind takes back the wakes of the part it cuts.

`specs/Wakes.tla` checks the order of these steps.

## Sandboxes

```text
created -> running <-> paused -> deleted
                deadline   tool call   a time without activity
```

[Boat](https://boat.dev) or [InstaBox](https://instabox.sh) runs sandboxes in production (`WORKSPACE_BACKEND=boat` or `instabox`), and Docker stands in as the test double (`WORKSPACE_BACKEND=docker`). The self-hosted Cloud Hypervisor backend was extracted to [`sudoanmol/sandbox-host`](https://github.com/sudoanmol/sandbox-host). A chat keeps the provider its sandbox was made at, so multiple providers can run side by side.

|                                | Boat                                             | InstaBox                                     |
| ------------------------------ | ------------------------------------------------ | -------------------------------------------- |
| How many run at once           | As the plan says                                 | As the plan says                             |
| No room                        | The chat waits in line, 23 hours at most         | The same                                     |
| Stays awake after a run        | `SANDBOX_IDLE_MINUTES`, 15 without it            | The same, and 30 at least on the free plan   |
| After a sleep                  | Programs are gone, but for a wake within minutes | Programs go on where they were               |
| What uses up the plan's starts | Making, copying and most wakes                   | Making and copying                           |
| A subagent's own sandbox       | Started from a save of its parent                | A fork of its parent                         |
| How the tunnel gets in         | To the machine's address                         | Through InstaBox's SSH gateway, with a token |
| Deleted without activity after | 14 days                                          | The same                                     |
| A changed or deleted key       | Reaches it at once, or as it wakes               | The same                                     |

- **A new chat** is answered with `workspace.state` `starting`. The sandbox is made in the background, and gets its environment and then the clone of the base repository. Meanwhile the chat takes messages and asks the model. Only a tool call or something the app reads from the sandbox waits, all on the same attempt (`Provisioner` in `sandboxes/provision.ts`), and stopping the run ends a tool's wait. So the agent's first command finds the repository there.
- **One that can't be made** fails the tool that waited, with the reason for the agent, and the chat reads `unreachable`, or `stopped` when the provider clearly refused. The next message, tool call or app read tries again. A server that stops in between goes on after its start, with a sandbox that isn't made or isn't set up yet, its clone included. After more than a day it leaves that to the next message, tool call or app read. A clone that fails, or isn't done after 10 minutes, is left to the agent's `git_clone`.
- **What cloud providers share is one layer** (`sandboxes/cloud.ts`). It opens the tunnels, shares a start among all who need it, wakes, copies and deletes. A provider says only how its own API does each step (`Cloud`), in `sandboxes/boat.ts` and `sandboxes/instabox.ts`. Below, what is said of Boat's answers holds for any provider's, unless it names a call of Boat's.
- **In the cloud,** the provider's API makes, wakes and stops a sandbox. All that happens inside goes through an SSH tunnel that our server opens to it, held by a service beside the app server (`tunnels/`, unit `cloud-swe-tunnels`). The sandbox's address and host key come from the provider's API, never from the sandbox. A sandbox at InstaBox has no address: the service logs in to InstaBox's SSH gateway with a token for that one sandbox, and in there to the sandbox's own SSH server, through the first connection. Then the host key that the API gives is the gateway's. The token is good for a day, and the server gets another one when the tunnel is opened again. Only its requests to hosts with a key come back through the tunnel, where that service sets the header. All others go straight to the internet. Every program in the sandbox gets the keys: what the agent and its containers run, and the services that systemd starts.
- **No login or secret of the account's owner:** a provider can put those into a sandbox. Every start asks for none (`noEnv` at Boat, `vault` and empty lists of secrets at InstaBox), and one that the provider doesn't confirm to be without is stopped before anything of ours runs in it (`untilReady` in `sandboxes/cloud.ts`). It is deleted only when no chat has worked in it yet. Otherwise its files stay, the tool call fails, and the log has an error.
- **A sandbox at Boat wakes on another machine,** with its files and without its programs, `/tmp` and caches. Within 10 minutes of the stop it mostly gets the same one back, as it was, but nothing may rely on that. So the records of commands are in `/var/lib/cswe/commands` in the cloud, and a command that ran is `lost`. One that Boat lost goes back to its last save, which is mostly a minute old: the log has a warning, and the model is told with its next request. So before each start, at either provider, the server forgets what it wrote into the sandbox, and the next command brings the variables again.
- **Creation:** our own server takes the ID the sandbox should have, so asking twice makes one. It may answer while the VM still starts, and the sandbox gets its row once it runs: if the wait for it fails, the next try finds the same one, wakes it if it sleeps, and sets it up. One that the server deleted before then counts as deleted. Boat takes a key with a create and keeps it for a day. The key stays the same while an earlier try may have made the sandbox, and is new after a clear refusal, because Boat takes the old one for a create that still goes on. Each sandbox there is labelled with the chat's workspace ID, and before a create the server lists by that label, also when others wait in line. One match is used; more than one, or an incomplete list, stops with an error instead of making another.
- **Running:** a sandbox pauses at its deadline and keeps its files and processes. While a run is active, a tick every 2 minutes pushes the deadline out, and wakes one that sleeps under a command, as when the machine of our own server shut down. Without room for it, the tick waits in line for the chat. After the run it gets the shorter time in the table. The deadline is always worked out from what all the chats in the sandbox do at the moment it is set, one time after the other for each sandbox (`setDeadline` in `sandboxes/lifecycle.ts`), and only one that is awake gets one. While nothing works in it, the chat says when that is (`workspace.sleepsAt`), which a restart of the server forgets. Our own server has one call for that and for the wake, so there one that fell asleep a moment ago wakes, if there is room.
- **A sandbox at InstaBox is paused with its memory,** so a command goes on after the wake. What keeps it awake is a lease that the server renews, and once that is over it stays awake for the plan's idle time, 5 minutes on a paid one.
- **Paused:** a tool that needs the sandbox, or opening files or changes, wakes it. A message alone doesn't, so a question or an MCP call costs no sandbox time and works while there is no room. Nor does a background command's output or stop in the app.
- **Deleted:** the sweep deletes one that had no activity for the time in the table, at the provider it was made at. The next message gets a new, empty one, and the model is told once which repositories and commands went with the old. A row stays `deleting` until the provider confirmed it. `specs/Sandboxes.tla` checks the order of these steps, from the creation on.
- **Waiting for room:** a sandbox may not be able to start for now: our own server has no memory left, or Boat has no machine, allows no more starts for now or no more sandboxes at once. Nothing was made or woken then, so asking again is safe. The chats wait in a line for each provider, first come, first served (`RoomLine` in `sandboxes/room.ts`, checked by `specs/Room.tla`), and what the first one hears holds for all. It asks our own server every 3 seconds, and Boat when the time is over that Boat named, later after each refusal, up to a minute. Meanwhile nobody else asks. Boat's refusals mostly don't say whether they are about one sandbox only. So one that was refused six times in a row, not by a limit of the account, asks by itself from then on, about once a minute, and nobody waits for it. A tool call and the keep-alive of a run wait in it. The chat reads `waiting`, with what for, since when and when the server asks again (`workspace.wait`), and stopping the run ends the wait. After 10 minutes, or 23 hours at Boat, the tool fails with the reason. What the app reads, a stop and a message to a chat whose sandbox was deleted don't wait: they fail at once. A sandbox that works is never put to sleep for another chat. The line is only in memory: after a restart, the runs that go on ask again.
- **What ends a wait early:** an answer that says this sandbox can't start. No answer says nothing of the chat, so it goes on asking, and gives up only when its own asks got none for a minute, or for 10 at Boat. That time starts with its first one, and again when anybody gets an answer. A sandbox that got a start and went to sleep again asks again from its old place, once, because every try costs a start. A chat whose create Boat still counts as going on asks by itself and holds nobody up. So does one whose sandbox has its start and can't be used yet, because nobody can log in to it for example, or is still being saved: that says nothing of what others would get.
- **A sandbox at Boat that doesn't come up rests:** after two starts that came to nothing it gets no other one for 5 minutes, and after each further one for twice as long, up to an hour (`CLOUD_REST_MS`). That holds for whoever asks: a tool call and the keep-alive wait, hold up nobody, and the chat says when the next try is. What the app reads fails at once. It is forgotten once the sandbox is up, and when the server restarts.
- **The last starts at Boat are for runs:** when 10 or fewer are left of an hour or of a day, what the app reads, a subagent's own sandbox and a wake that no run waits for get none (`hasSpareStart`). Boat is asked how many are left each time it matters (`GET /limits`, and `GET /orgs/{id}` at InstaBox), so no limit of a plan is written down here, and a bigger plan counts at once. A copy is also not begun when the plan allows no more sandboxes at once. When Boat gives no answer, the start is asked for, and Boat refuses it if it must.
- **When Boat has had no machine for a minute for each of two sandboxes,** every sandbox awake there is kept awake for 2 hours (`OUTAGE_TTL_SECONDS`), because one that sleeps might not wake. Refusals for one sandbox may be about that one, so while a single chat waits there is no outage.
- **Orphans:** each installation stamps its sandboxes with an ID of its own. The sweep looks at every provider it has a key for and deletes only those, when no row points to them.

## The harness

`server/src/harness/` runs the agent. Its loop (`runner.ts`) keeps nothing in mind: before every step it reads from `state.db` what to do next, so a restart, a stop and a new message all go on the same way.

- **The transcript only grows.** An entry is a message, an answer, a tool's result, a summary or a notice. A rewind starts a new conversation that shares the entries above the cut.
- **A tool's result names its call** by the answer's entry and the call's ID, because a call ID alone can come again.
- **Each request lists only the tools an agent needs often.** The rare ones, such as `bash_output` or `thread_read`, and every tool of an MCP server are found with `tool_search` and run with `tool_call` (`tools/pair.ts`). What is found comes back as a result, so the list never changes. `tool_call` is only a way in: `innerCall` says which tool a call is for, and the run, the app, the traces and the folding all go by that tool. Texts that lead to a rare tool give the whole call (`through`), so it needs no search.
- **The calls of one answer run side by side,** and each result is saved as its call ends. Only what comes after an `edit` or a `write` waits for it, because the agent counts on the change being there. After a restart, a call that is safe to repeat runs again; for any other the model is told that it was cut off. `bash` is safe because it finds its command by ID, before it needs the sandbox: when that sleeps and can't be woken yet, the call goes on asking, and the agent never reads that as a failed command.
- **An answer that is empty, only thinks or was cut at the output limit** never ends a run as done. A notice, or the results of the calls that were cut, asks the model to go on, twice in a row at most, and then the run fails (`harness/unfinished.ts`). Only a report or a command's end that starts a run may be met with silence, and not in a subagent that owes a report.
- **An overloaded model** is asked again up to 30 times over about 26 minutes. The count and the next try are saved, so a restart goes on with them. Any answer sets the count back. A billing error fails at once, and so does the limit of a plan.
- **A long conversation** is summarized before the request that would not fit, or after the provider refuses one as too long. The newest 20,000 tokens or so stay as they are, and so does the newest answer with its results, which the model hasn't read yet, unless there is nothing older to summarize. It is a step of the run, as an answer is: it comes after the results of every call, and a stop, a restart and an overloaded model go as there. The chat's present model writes it. It is asked at the end of the chat itself while the provider has that in its cache, which costs a tenth of the price or less. The effort is low then, or the chat's own at a model that can't change it without losing the cache. Otherwise, or when the answer hasn't the headings of a summary, it is given the chat as text, with long output cut, and the longest parts are shortened first when that is still too long, but never the summary before (`harness/compactor.ts`).
- **Beside a summary are the messages it stands for that the person wrote,** and for a subagent those of its parent, word for word (`harness/kept-words.ts`). They are put together once, from the transcript, and stored with the summary, so every later request has the same bytes. They take at most 20,000 tokens, half of what the summary saves and half of the room it leaves, so another summary is never due at once. After a rewind to before the summary the chat goes on without both.
- **Old tool output is folded** when the provider has lost the chat from its cache, after 5 minutes without a request (30 with GPT, which is kept for longer) or with another model, because all of it is written again then anyway. It is also tried when a chat got too long, and spares it the summary if that is enough, judged by how many tokens the provider counts for such text. Of a long result the model then reads a few lines, and where the rest is; the app still shows everything (`harness/fold.ts`). The newest four results stay whole. So do those that a summary kept, until the model has answered over them or the chat is still too long, and what can't be read again: the answer of any tool that may have changed something, any answer of an MCP server, of which only the newest are stored in full, and all that came from a sandbox that was replaced, because its files are gone.
- **While a command runs, or a chat waits for its command or subagent to wake it,** a chat on Claude with a key of Anthropic's is kept in that cache: the last request is sent again every four and a half minutes with an answer of one token, for an hour at most (`harness/warming.ts`). After an error it is tried once more, just before the cache is lost. A chat that waits for a person isn't kept there. Nor is one whose person went back, until its next answer.
- **The prompt cache is kept.** Each request begins with the bytes of the one before it, so a change is told at the end of the chat and never in the tools or the system prompt. `server/test/sessions/prompt-cache.test.ts` checks that for every provider and model, and names what may start a new prompt. One such is a change of effort at Gemini, which [Google puts before all else in the prompt](https://ai.google.dev/gemini-api/docs/caching) and takes nowhere further on, so the whole chat is paid for again. The same holds for GPT on a ChatGPT plan, and for everything from OpenCode but Claude. Newer Claude models, and newer GPT with a key of OpenAI's, take it at the end. A deploy that rewords a tool is another: each open chat is written to the cache again once, and the earlier thinking of a newer Claude model, which was signed for the old words, is left out of it by Anthropic (`drop_block`, which pi-ai asks for) instead of refusing the request. A chat that loses its cache without such a reason is [logged](#logs), and so is one whose sandbox was replaced: its folded output is shown in full again.
- **A file the person attached** is put into the sandbox by the first call that could open it: `bash`, `read`, `edit` or `write` (`attachments/placing.ts`). Its message already says where, `~/.cloud-swe/uploads/<start of its ID>/<name>`. One that is there is never written over, as the agent may have changed it. When the sandbox starts again or is another, the files are looked for again, as it may be an older save. If one can't be put there, the call goes on, the agent is told, and the next call tries again.
- **The model can change at any time,** also during a run: the next request uses the new one. pi-ai rewrites the history for it at each request, so nothing is handed over. Messages, calls, results, images and summaries stay, and a call of a tool by a name that a provider would refuse is sent with one that it takes; the earlier model's thinking is left out, because no other model can use it, nor the same one when somebody else is paid for it.
- **What is still being written or run** is only in memory (`live.ts`). The app sees it beside the transcript.

## What the agent is told

The system prompt is the same all through a chat, so the model's cache holds. What the agent learns on the way is added at the end of the transcript, as a `notice` or with a tool's result (`server/src/guidance/`, and `prompts/index.ts` for the environment):

- **The environment:** the names of its variables and network secrets, and again when they change.
- **The base repository:** its address and folder, before the first answer, unless the agent cloned it itself.
- **`AGENTS.md`:** the one at the top of the base repository once its clone is there, and those of deeper folders with the first file tool that touches a file under them, or the first `bash` command that names the folder. At most 32 KB of each. The first answer never waits for them.
- **Skills:** a list of names and when to use each, at most 12 KB. The `skill` tool loads the text of one. They come from `.agents/skills` of the chat's repositories, and from the owner's own, which [`deploy/skills.sh`](../deploy/skills.sh) copies to `<DATA_DIR>/skills`. The owner's wins a name. One that is only text needs no sandbox; the other files of one are copied into the sandbox, and only there do its scripts run.
- **`/name`** at the start of a message loads that skill. It is the only way to one with `disable-model-invocation: true`, which isn't listed.
- **What still runs,** right after a summary: its background commands and the subagents at work, with the calls that read and stop them (`commands/still-running.ts`).

What the agent has already is read from the transcript, so after a summary or a rewind it is given again what it lost.

The repositories are read again while a summary is made and before a subagent starts, because a pull, an edit or another branch may have changed their `AGENTS.md` and skills (`learnAgain` in `guidance/repo-files.ts`). This never wakes a sandbox and takes 5 seconds at most; then what is known stands. A subagent with a sandbox of its own gets what its copy says.

## Messages

- A steer joins the run at its next step. A follow-up starts a run of its own after the last one ends, one at a time.
- Taking a message in is one write: it is saved whole or refused, and from then on the harness sees to it.
- A cancel names one message. If it still waits, only it is withdrawn. If it runs, the run and everything waiting stop, and the texts go back to the client.
- Answers to the agent's questions and secret requests are saved first, then sent as a message. One that can't be sent is tried again every 15 seconds, and in a settled chat not before it is unsettled. An answer given there unsettles it. If a cancel withdraws it, the agent reads it with the next message instead.
- `specs/Inputs.tla` checks these steps.

## Chats that work together

An agent can give a task to a subagent, which is a chat like any other, with a transcript of its own (`harness/orchestrator.ts` has the tools, `harness/threads.ts` the rules). It has its parent's tools except the ones for subagents, for asking the person, for changing the base repository and for setting a variable of the environment, which every chat on it would get. Its parent says with `isolation` where it works: `shared` is the parent's sandbox and files, for work that changes none, `sandbox` one of its own, for work that does, and `worktree` a folder of its own in the parent's sandbox.

- **One sandbox for a chat and the subagents that work in it:** wherever the server needs a chat's sandbox, it asks for that of the chat it was made for (`SessionStore.place`): for the tools, the app's files, the state a client sees and the keep-alive. What is known of a sandbox, such as its repositories, the instructions found in it and the keys it has, is kept once, in that chat's row. So each of them wakes it, holds it awake while at work and brings it the keys that are due. When it was deleted, a message to any of them brings the new one for all, and each is told with its next request.
- **Files are shared as they are,** uncommitted ones included. Pushing is left to the parent by instruction: the sandbox has one access to GitHub, and a subagent has it too.
- **For a small edit, or one that needs what runs in the parent's sandbox, `isolation` `worktree`** gives a subagent a Git worktree of the base repository's clone (`git/worktree.ts`), a folder beside it. All files are copied with their times, so builds stay fresh, and the copy is then brought to the last commit: what Git ignores stays, such as installed packages and `.env`. Git compares and cleans only in the copy, and first makes sure that the subagent's branch is checked out there, so the clone's files, index and stash aren't touched. The call that makes the subagent makes the copy, as a command like any other, so it can be stopped and is found again after a restart. It is refused when the disk would have less than 512 MB left, so copies in one clone wait for each other. One that fails or is stopped leaves nothing, unless the whole sandbox dies during it. A Python environment names its own folder in its files, so that name is changed in the copy. A submodule's files come along without its Git folder, and Git LFS files as they are in the clone.
- **The subagent starts in its worktree:** its commands, its relative paths, and the instructions and skills it gets are from there (`startOf` in `harness/tool-host.ts`). The app shows its files and changes from there too (`SessionStore.checkouts`). Its report has the command that merges its commits into the clone. So have the answer to a cancel, and what the parent reads after the person stopped it. The command to remove a worktree fails while something in it isn't committed. When the worktree is gone, every call of that answer does nothing and says so, and from the next answer on the subagent starts in the home folder.
- **What a subagent leaves running** in its parent's sandbox, such as a dev server, its report names, and so does the answer to a cancel. The parent reads and stops it by its ID, with the tools it has for its own commands. A subagent that still waits for the command is told of the end.
- **4 subagents of a chat work in its sandbox at once** (`MOST_SUBAGENTS`). Ones with a sandbox of their own don't count. The call that would start one more is refused, and the agent is told to wait for a report or to stop one.
- **Every message has its sender** (`harness/said.ts`): who it is from goes to clients as data (`MessageFrom` in the protocol), and what the agent reads around the words, such as whose report it is, is kept beside them and goes to no client. The words of another agent or a command are read between `<quoted>` tags, which they can't close themselves, and the system prompt says that they are never the user's permission.
- **A task, a message and a report** are each a row in `thread_deliveries`. The chat it is for takes it in as a message, and marks the row in the same write, so a restart neither loses nor repeats one.
- **A subagent owes a report** from when its parent sends it something until the run that settles it ends. The write that ends the run also inserts the report. That is put off while something is on its way to the subagent, or a command is to wake it.
- **The parent goes on meanwhile,** and the report starts a run of it. With `wait`, the call itself returns the first report, and it comes as a message only if that result was never saved. When the person writes meanwhile, the call returns without it, so that they are read at once, and the report comes as a message.
- **A chat whose run has ended while a subagent is at work, or a command it is to be woken for, reads `waiting`.** It takes messages like an idle one, and can be stopped.
- **A stop covers the family:** in one write the parent's run is cancelled, its subagents' runs too, what they owe is written off, and what is still on its way between a subagent and its parent is dropped, a finished report included. The agent reads with the next message whose reports won't come. A chat can be settled only when nothing of this is left, and a message another agent has on its way to it is dropped then, so that only the person brings it back. A rewind does it to the subagents whose present task comes from the part it cuts.
- **What an agent may see:** its parent, its subagents, and every chat on the repository its person picked when making it. One function decides for listing, reading and sending, and any other chat is "not found". Of those it sees, a subagent writes only to its parent. Reading wakes no sandbox, and another chat's tool results aren't shown, nor what its commands wrote.
- **A sandbox of its own is a copy of its parent's** (`Workspaces.copy`). Nothing runs in it yet, and the file with its parent's variables is deleted first, because it may hold a GitHub token that can push. The clone of the base repository goes on a branch `subagent/<title>-<id>` at the last commit, whatever Git was in the middle of there, with its ignored files, as in a worktree (`startInCopy` in `git/handover.ts`). The copy is made before the chat's row, under IDs that follow from the call, so a call that runs again after a crash finds the same one, or at Boat deletes it and makes it again. When its sandbox is deleted later, the new one gets a clone from GitHub at that same commit, or at the default branch when GitHub doesn't have it, and `git_clone` says so.
- **What the parent hadn't committed isn't there,** in a worktree as in a sandbox. The answer to `delegate_task` names the first few paths and counts the rest, from one look at the parent's clone that changes nothing there, not even Git's index (`leftOut`). When that look fails the subagent starts all the same, and the answer says so. Other repositories stay as they are, inside the clone too, because nothing comes back from them. So do the files of a submodule. Only a worktree inside the clone, if Git doesn't ignore it, is missing in another worktree.
- **A copy at InstaBox is a fork** (`clone` in `sandboxes/instabox.ts`): InstaBox copies the disks of the running parent, and the copy boots anew. When the parent's machine has no room it is made on another one, which takes minutes instead of seconds. Only the room check and fork request are serialized across copies, so parallel forks wait for completion together and share one copy note on the parent.
- **A copy at Boat is made from a save of its parent under a name of its own** (`clone` in `sandboxes/boat.ts`). Boat saves the running sandbox with all that was written before the call, starts another one from that, and deletes the name again once every copy using it has started, which Boat allows only once the save is done. The parent notices nothing. Parallel subagents in one turn share a single save, and when the model streams `delegate_task` with `isolation: 'sandbox'` (with no mutating tool in the same answer), the save begins early while it still writes the task; if unused, it is dropped without spending a start. Only the room check and sandbox start are serialized across copies so each sees how many starts the last one left. A name begins with this installation's ID, and the sweep deletes those that a restart left (`tidy`). A sandbox that an earlier try made is deleted first.
- **None of the parent's containers runs in a copy** (`sandboxes/copies.ts`). At InstaBox Docker would start them as the copy boots, before the server could reach it. So the parent holds a note on its disk while it is copied, and a service in the image that finds one there makes the wrapper of `runc` start nothing before Docker starts. The containers are then removed. Boat makes each one anew some seconds after a sandbox is ready, starts it at once, and doesn't say when it is done. So the first thing in a copy is a file that makes the wrapper of `runc` start nothing. Once every container was made that the parent had right before the save or made until it was done, all are removed, and so is the file. Images and volumes stay. When one doesn't come within a minute, or has run, the copy is deleted, and the subagent works in a worktree. The records and variables of the parent's commands go before that.
- **Known limits of a copy:** `/tmp` isn't there, at Boat `~/.cache` neither, and services that the parent enabled with `systemctl` run. The subagent is told. At Boat most files lose the fraction of a second in their times, which are never later than before: `make` and Cargo build nothing again, but a tool that compares fractions sees a change. A database that is being written to, also in a volume, may be damaged in the copy, as after a crash or worse.
- **When there can be no sandbox for it, it works in a worktree** in its parent's, and the result says so and why (`createSubagent` in `sessions/create.ts`). That is so when our server has no memory for one, when Boat can't start one now or has only its last starts left, and when a copy can't be made or set up. It is asked for once and never waits for room: its parent holds some, and several that wait for each other would get none. When the answer is lost, what may have been made is deleted first. If nobody can say that it is gone, nothing is started and the agent is told. A call that runs again after a restart goes on with the worktree it had begun.
- **The commits of a subagent with a sandbox of its own come home before its report.** The report is written with the end of the run as always, but as `held`. A job of its parent's chat (`takeCommits` in the controller) brings the commits, adds to the report what came, and only then sends it on its way. A restart goes on with the reports that are held. They are taken one after the other, for 5 minutes each at most. When the commits can't come, because they are too large, take longer than that or a sandbox can't start, the report comes all the same, says why, and names the message that gets the agent another one, which tries again. A stop takes a held report back like any other, and the agent is told that the commits come with the next one.
- **Commits go between two sandboxes as a Git bundle,** a file with what GitHub's default branch doesn't have of them (`git/handover.ts`). Another branch there doesn't count, because it may be deleted before the bundle is used. It holds what is checked out in the subagent's sandbox, or its own branch when that has nothing new. With nothing new at all, the parent's sandbox isn't woken. What the subagent didn't commit doesn't come, and the report names those files. A bundle holds 64 MB at most. When all of it is larger, only what the subagent committed goes along, which loads as long as the parent still has the commit it began at.
- **In the parent's clone they are a branch,** `subagent/<title>-<id>`, and nothing else there changes. Later commits move it, but never while a worktree has it open or once the agent has committed on it: then they come as the same name with a number. `refs/cloud-swe/brought/` holds what each branch was at when it came, to tell. Bringing the same commits again finds the branch and changes nothing, so a crash in the middle does no harm.
- **Its sandbox sleeps once its work is handed over,** unless the subagent is at work or owes a report, and otherwise within minutes of its run (`SPENT_TTL_SECONDS`), not after the usual idle time. A message wakes it, also in the middle of falling asleep.
- **The end of it:** a subagent makes none of its own, and once agents are 100 steps from a person's last message they may send nothing more until a person writes. Reports still arrive.
- **After a summary** an agent can still look up its own chat's older messages with `thread_read`: by a text, then one in full by its number.
- `specs/Delegation.tla` checks the order of these steps.

## GitHub

- **Access:** the GitHub App makes one token per account it is installed on, for every repository picked there. What runs the sandbox adds it, outside, to each request to `github.com`, `api.github.com` and `uploads.github.com`, so `git`, `gh`, package managers and containers work with no setup. `GH_TOKEN` in the sandbox is a placeholder that makes `gh` count as signed in. A `GH_TOKEN` or `GITHUB_TOKEN` of the user's own wins for the API.
- **One account per sandbox:** the base repository's owner if the App is installed there, else the signed-in account, else any. A second account's private repositories answer "not found", and `git_clone` says why. Public ones always work.
- **A subagent with a sandbox of its own only reads GitHub:** the token there has each of the App's permissions as `read`, and a `GH_TOKEN` or `GITHUB_TOKEN` of the user's own is left out. Its commits go to the chat that made it, which pushes.
- **Tokens** last an hour, stay in memory and are replaced 15 minutes before they end.
- **Limits** are GitHub's: the App's permissions, the repositories picked, and branch rules. Put a ruleset on `main`, or an agent that was taken over can merge or force push.
- **Commits** are by the app's bot. A `prepare-commit-msg` hook adds the owner as co-author. It is registered twice, in `.git/hooks` and in Git's config, because tools such as husky replace the hooks folder.

## MCP servers

The server is the client of every MCP server, with the official SDK, over HTTP (`server/src/mcp/`). [`deploy/README.md`](../deploy/README.md#mcp-servers) says how to add one.

- **They are reached through `tool_search` and `tool_call`,** as the agent's own rare tools are ([The harness](#the-harness)). A call never wakes the sandbox.
- **The catalog** (`Mcp.catalog`) is what a chat is told once, and again after a summary, in 4 KB: each server says as much as fits, from its number of tools to their whole schemas. It is made from the stored lists and waits for nothing.
- **Connections** are made on first use and closed after 5 idle minutes. A server has 10 seconds to answer (`MCP_CONNECT_MS`), and one that failed isn't asked for its tools again for 30. A list of tools is stored, and asked for again in the background once it is 10 minutes old.
- **A call is sent once.** It ends after 2 minutes (`MCP_CALL_MS`) or with the run. When a failure leaves open whether the tool ran, the agent is told so. After a restart it isn't run again.
- **A long answer** (over 14 KB) is stored whole with the chat and goes with it. The agent gets its start and end, and reads on by its ID.
- **Keys and sign-ins** are sealed with the whole configuration, since an address can hold a key too. A server's own values are taken out of everything it answers, so one that repeats its key shows the agent nothing. OAuth starts only from a client's test of the server, and its tokens are refreshed by themselves.

## Keys and secrets

| Tier                 | Examples                                                      | Rule                                                          |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------- |
| Platform credentials | Model key, ChatGPT sign-in, GitHub token, an MCP server's key | Never enter a sandbox                                         |
| Network secrets      | Any API key sent in a header                                  | The sandbox holds a placeholder; the header is set outside it |
| Variables            | Database URL                                                  | Enter the sandbox; the agent can read and change them         |

[`network-secrets.md`](network-secrets.md) says how the second kind works and what it doesn't cover. An **environment** is a named set of the last two, chosen when a chat is created. Its menu changes it later, for its subagents too, because some work in the same sandbox. Either way it holds for later commands: a process that already runs keeps its old values. The keys of the one before stop working at once.

What this defends against, most likely first: accidents, an agent working around a block, a malicious dependency, a web page that gives the agent orders, and a secret ending up in a log or transcript. Keeping a value out of the sandbox stops theft, not use: a process in the sandbox can still spend a key on its allowed hosts.

## Traces

With an OpenTelemetry address in its settings, the server sends a trace of every run ([`.env.example`](../.env.example)). Without one it makes none and opens no connection.

```text
agent.run                 from the message to the end of the run
  sandbox.wake            creating or resuming the sandbox
  gen_ai.chat             one request to a model: tokens, cost, time to the first token
  tool.<name>             one tool call; of an MCP server's tool, tool.mcp.<server>.<tool>
  agent.compaction        a summary, with its own gen_ai.chat
  cache.warming           the last request again, to keep its prompt cache until the next one
```

Langfuse keeps them in three environments (`environmentOf` in `telemetry.ts`), and a subagent's are where its parent's are:

| Environment | Holds                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| `app`       | Chats started in the web app, which signs in with a cookie                                                 |
| `testing`   | Chats started over the API with a token, as scripts and coding agents do (`isTest` in the chat's creation) |
| `eval`      | The [benchmark](../server/AGENTS.md#benchmark)                                                             |

`OTEL_SERVICE_NAME` tells servers apart. What happens outside a run, such as a new chat's sandbox, is a trace of its own. A run that a restart cut goes on in a second trace with the same session ID.

Before anything is sent, `lib/redact.ts` takes out every value of 8 characters or more that the server knows to be secret, keys of well-known formats, the password in an address, and whatever follows a word like `password=` or `STRIPE_SECRET_KEY=`. An image is sent as its attachment ID, and long text is cut. Sending happens in the background: a service that is down loses traces, never a run.

## Logs

Each server writes one line of JSON per event to its own journal, and the service that holds the tunnels writes to the app server's. `deploy/logs.sh` puts them in order of time, with the chat's runs and commands from the database. What the model was asked and answered is in Langfuse, under the chat's ID.

Every line has `time`, `level` and `event`, and the IDs that apply: `chat`, `run`, `command`, `sandbox`. A chat's sandbox is made with the chat's ID, so the sandbox server's lines have it too. `ms` is how long it took, `reason` why.

| App server                                                                                               | When                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Server started`, `Server stopping`, `Chat goes on after a restart`                                      | With the commit that runs                                                                                                                                                                         |
| `Run started`, `Run ended`, `A run failed`                                                               | With the outcome                                                                                                                                                                                  |
| `Command started`, `Command ended`                                                                       | With the exit code, or `lost` and why. Never its text                                                                                                                                             |
| `Sandbox made`, `awake`, `not made`, `not woken`, `found asleep`, `found deleted`, `replaced`, `deleted` | With the sandbox provider, and `copyOf` for a copy                                                                                                                                                |
| `Waiting for room`, `Waited for room`                                                                    | The sandbox provider could not start it yet: `reason` is `no_memory`, `no_machine`, `no_starts`, `too_many`, `unavailable` (no answer) or `uncertain` (an earlier create may still go on)         |
| `Call failed`                                                                                            | A service didn't do what was asked. `to` is the model provider, GitHub, Firecrawl, an MCP server or the sandbox provider                                                                          |
| `Prompt cache lost`                                                                                      | A model read a chat again that its provider should have had: `expected` tokens, of which `cached` came from the cache. Not for a new beginning that is meant. One at Gemini can be Google's doing |
| `Request failed`, `Request slow`                                                                         | An answer of 400 or more, or one that took over a second. By the route's pattern, never the path                                                                                                  |
| Any other line at level `error`                                                                          | Something unexpected was thrown: `error` is its class                                                                                                                                             |

| Sandbox server                                      | When                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `Booted`, `Awake`, `Asleep`                         | `reason` is `idle`, `room` when it made some for another, or `asked`                                                |
| `Room asked for`                                    | A sandbox is to start: what it needs, what is free, and whether it was `given`                                      |
| `Memory is short`, `Caches cleared`                 | What is done about it, and the three biggest processes of each sandbox, by name                                     |
| `Process killed for memory`, `A VM ended by itself` | Inside a sandbox by its kernel, or the whole sandbox, where `reason=oom-kill` is this server's memory running out   |
| `Sandbox uses`, `Server uses`                       | Every minute: memory held here (`heldMB`) and used inside (`usedMB`), swap, disk, CPU, load, and how many are awake |
| `Proxy`                                             | A request that got a secret header: the host and the status                                                         |
| `Tunnel`                                            | The way to a sandbox on somebody else's machine is `up`, `down` or `given up`, and the `reason`                     |
| `… done`, `… failed`                                | What the server did by itself, such as `Cleaning: drop image`                                                       |

A line never holds a secret, a header, a query, a body, a command, a file's name or content, a prompt, or text from outside. One exception: when a VM doesn't boot, the sandbox server logs the end of its console.

## Models

Model calls run in the server. Each way to pay is a provider of its own (`account/models.ts`): `anthropic`, `google` and `openai` with their own keys, `opencode` and `opencode-go` with a key of OpenCode's, and `chatgpt` with a sign-in. pi-ai knows the last only as another login of its OpenAI provider, so its messages are renamed on the way in and out.

**Which models there are** (`account/model-lists.ts`): the server asks each provider for the models of the key or sign-in it has, and keeps the answer in memory for 10 minutes. `GET /v1/models` and the agent's `model_list` show those of them that pi-ai's catalog has too and that are current: of each maker's newest generation the newest model of each kind, which `account/current-models.ts` reads from their IDs. A provider that doesn't answer within 5 seconds, or refuses, has the models it had before, or else all that the catalog has there, and is asked again after 30 seconds. What a chat may run at is checked against the catalog alone.

pi-ai reads the keys for each request, so a new or deleted key counts from the next one. Without a key set by a client, the one in the server's settings is used; deleting a key turns that off too. A provider's error text is replaced before it can be stored.

**The sign-in with ChatGPT** (`account/chatgpt.ts`) starts and ends in a client ([how](../protocol/README.md)). The server keeps the tokens sealed, as it does a key. pi-ai has them renewed when a request finds them nearly over, once for all chats that ask at the same time, because OpenAI takes a refresh token a single time. When OpenAI can't be reached for that, the request is tried again as after any fault of a provider. When OpenAI refuses, the sign-in is over and the person signs in again. Signing out also has OpenAI forget it. While a sign-in goes on, pi-ai listens on `127.0.0.1:1455`, which only a browser on the server itself could reach.

The prompts are in `server/src/prompts/`. A tool's description is next to the tool, except those of the four file and shell tools in `prompts/tools/`.
