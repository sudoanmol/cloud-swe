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
    tools and commands                            tools/, commands/  --> a sandbox per chat, at E2B, at Boat or on our own server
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
2. In the sandbox, a small supervisor of its own (`cswe-exec supervise`, in `sandbox-host/guest`) claims that ID. A second delivery of the same ID finds the claim and does nothing.
3. The supervisor writes a heartbeat every 200 ms, the output, and the exit. The server stays connected to a command it waits for, to read the end at once, and otherwise reads every half second. After any interruption it reads those by ID. When the kernel killed something for want of memory meanwhile, the output ends with a line that says so.
4. A command that stops reporting ends as `lost`. A cancel marker is written first, so it can't start late. What it already did may have happened, and the agent is told so.
5. While the sandbox can't be read, the outcome is `uncertain`, and the chat takes no new work until it is known.

A job looks every 5 seconds while a command nobody waits for is open. `specs/Commands.tla` checks the order of these steps.

**Background commands** use the same supervisor but nothing polls them, unless the agent is to be woken for one: the agent's tools, the app's output view and each keep-alive tick refresh them.

**A command that takes long** never holds up a chat, and no time limit of the server's ends one (`commands/wakes.ts`):

- **The call hands it over.** After 2 minutes, or as many as the agent asked for with `wait` (10 at most), `bash` returns the output so far, and the command becomes a background command: the same process, supervisor and ID, moved in one write. A call that runs again finds that, and gives the same answer. The limit on background commands refuses new ones, never this. A script's `bash` waits for the end, because what a script leaves running is stopped with it.
- **The agent is woken** when the command has ended or is lost, and every 30 minutes while it runs (`COMMAND_REMIND_MS`), so that a stuck one is noticed. For `bash_background` it asks for that with `wake`: a dev server never ends. The message is a row in `thread_deliveries`, written with the command's end, so it joins the run going on or starts one, and it holds back a subagent's report. A command that hangs reminds 20 times at most, ones that couldn't be delivered included. Its end is still told after that, until it has run for a day. Then the agent is told that it is let go: the chat no longer waits for it, the sandbox may sleep, and a subagent's report goes out. None of it counts as a step without a person: it is about what the agent itself started.
- **The end is told once.** What the agent has read with `bash_output`, or stopped with `bash_stop`, sends no message, and one that is on its way or waits in the queue is taken back. A wake that was promised is kept, also at the last step without a person.
- **While a wake is owed** the sandbox is kept awake as during a run, the job above looks at the command, and the chat reads `waiting`.
- **A message sent into the run ends a wait** of `bash` or `bash_output` after 3 seconds, so the agent reads it at once and the command goes on. So does an answer to a question or a secret request. A queued message doesn't.
- **The person's stop** stops what a call handed over, also while the chat only waits, or its run has failed and a command would start it again, and takes every wake back. A command from `bash_background` goes on. A stop that a restart cuts off is carried out after it. A rewind takes back the wakes of the part it cuts.

`specs/Wakes.tla` checks the order of these steps.

## Sandboxes

```text
created -> running <-> paused -> deleted
                deadline   tool call   a time without activity
```

Three **sandbox providers** can run them: E2B, [Boat](https://boat.dev), and [a server of our own](../sandbox-host/AGENTS.md) with a VM per sandbox. `WORKSPACE_BACKEND` says where new ones go. A chat keeps the one its sandbox was made at, so all can be in use.

|                                | E2B                                                            | Boat                                                                                            | Our own server                                  |
| ------------------------------ | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| How many run at once           | `MAX_SANDBOXES`                                                | As the plan says; on the $20 one 100, with at most 12 starts a minute, 60 an hour and 200 a day | As many as its memory holds; the server decides |
| No room                        | The chat is refused at once                                    | The chat waits in line, 23 hours at most                                                        | The chat waits in line, 10 minutes at most      |
| Stays awake after a run        | About 6 minutes                                                | `BOAT_IDLE_MINUTES`, 15 without it                                                              | 1 hour, or until another chat needs the memory  |
| After a sleep                  | Programs go on                                                 | Programs are gone, but for a wake within minutes                                                | Programs go on                                  |
| Deleted without activity after | 7 days                                                         | 14 days                                                                                         | 30 days, or sooner when its disk is nearly full |
| A changed or deleted key       | Reaches it with the next command, or within 2 minutes of a run | Reaches it at once, or as it wakes                                                              | Reaches it at once, asleep too                  |

- **A new chat** is answered with `workspace.state` `starting`, as soon as the cap has a slot for its sandbox. The sandbox is made in the background and gets its environment, and then the clone of the base repository starts first in it. Meanwhile the chat takes messages and asks the model. Only a tool call or something the app reads from the sandbox waits, all on the same attempt (`Provisioner` in `sandboxes/provision.ts`), and stopping the run ends a tool's wait.
- **One that can't be made** fails the tool that waited, with the reason for the agent, and the chat reads `unreachable`. The next message, tool call or app read tries again. After a clear refusal it needs a new slot. A clone that fails, or that a crash cut off, is left to the agent's `git_clone`.
- **At Boat,** the API makes, wakes and stops a sandbox. All that happens inside goes through an SSH tunnel that our server opens to it, held by a service beside the app server (`cswe-host -tunnels`, unit `cloud-swe-tunnels`). The sandbox's address and host key come from Boat's API, never from the sandbox. Only its requests to hosts with a key come back through the tunnel, where that service sets the header. All others go straight to the internet. The services that systemd starts in a sandbox get no keys, only what the agent and its containers run.
- **No login of the account's owner at Boat:** Boat can copy those into a sandbox. Every start asks for none (`noEnv`), and one that Boat doesn't confirm to be without is stopped before anything of ours runs in it (`untilReady` in `sandboxes/boat.ts`). It is deleted only when no chat has worked in it yet. Otherwise its files stay, the tool call fails, and the log has an error.
- **A sandbox at Boat wakes on another machine,** with its files and without its programs, `/tmp` and caches. Within 10 minutes of the stop it mostly gets the same one back, as it was, but nothing may rely on that. So the records of commands are in `/var/lib/cswe/commands` there, and a command that ran is `lost`. One that Boat lost goes back to its last save, which is mostly a minute old: the log has a warning, and the agent isn't told.
- **Creation:** our own server takes the ID the sandbox should have, so asking twice makes one. It may answer while the VM still starts, and the sandbox gets its row once it runs: if the wait for it fails, the next try finds the same one, wakes it if it sleeps, and sets it up. One that the server deleted before then counts as deleted. Boat takes a key with a create and keeps it for a day. The key stays the same while an earlier try may have made the sandbox, and is new after a clear refusal, because Boat takes the old one for a create that still goes on. E2B has no such key. At both each sandbox is labelled with the chat's workspace ID. Before creating one whose ID was never recorded, the server lists by that label, also when others wait in line. One match is used; more than one, or an incomplete list, stops with an error instead of making another. E2B's list shows a new sandbox up to half a second late, so after a create without a clear answer the next attempt first waits 5 seconds (`SANDBOX_LANDING_MS`).
- **Running:** a sandbox pauses at its deadline and keeps its files and processes. While a run is active, a tick every 2 minutes pushes the deadline out and also resumes one that was paused under a command: by E2B at its plan's 1-hour limit, or by our own server when its machine shut down. Without room for it there, the tick waits in line for the chat. After the run it gets the shorter time in the table.
- **Paused:** a tool that needs the sandbox, or opening files or changes, wakes it. A message alone doesn't, so a question, an MCP call or a to-do list costs no sandbox time and works while the cap is full. Nor does a background command's output or stop in the app.
- **Deleted:** the sweep deletes one that had no activity for the time in the table, at the provider it was made at. The next message gets a new, empty one, and the model is told once which repositories and commands went with the old. A row stays `deleting` until the provider confirmed it.
- **The cap** counts sandboxes at E2B. A slot is taken in the same transaction as the check. When the cap looks full, the stored states are first corrected against E2B. `specs/SandboxCap.tla` checks this. Known limit: E2B resumes a paused sandbox on any file or command call, so one that pauses just before such a call can pass the cap by one.
- **Waiting for room:** a sandbox may not be able to start for now: our own server has no memory left, or Boat has no machine, allows no more starts for now or no more sandboxes at once. Nothing was made or woken then, so asking again is safe. The chats wait in a line for each provider, first come, first served (`RoomLine` in `sandboxes/room.ts`, checked by `specs/Room.tla`), and what the first one hears holds for all. It asks our own server every 3 seconds, and Boat when the time is over that Boat named, later after each refusal, up to a minute. Meanwhile nobody else asks. Boat's refusals mostly don't say whether they are about one sandbox only. So one that was refused six times in a row, not by a limit of the account, asks by itself from then on, about once a minute, and nobody waits for it. A tool call and the keep-alive of a run wait in it. The chat reads `waiting`, with what for, since when and when the server asks again (`workspace.wait`), and stopping the run ends the wait. After 10 minutes, or 23 hours at Boat, the tool fails with the reason. What the app reads, a stop and a message to a chat whose sandbox was deleted don't wait: they fail at once. A sandbox that works is never put to sleep for another chat. The line is only in memory: after a restart, the runs that go on ask again.
- **What ends a wait early:** an answer that says this sandbox can't start. No answer says nothing of the chat, so it goes on asking, and gives up only when its own asks got none for a minute, or for 10 at Boat. That time starts with its first one, and again when anybody gets an answer. A sandbox that got a start and went to sleep again asks again from its old place, once, because every try costs a start. A chat whose create Boat still counts as going on asks by itself and holds nobody up. So does one whose sandbox has its start and can't be used yet, because nobody can log in to it for example, or is still being saved: that says nothing of what others would get.
- **A sandbox at Boat that doesn't come up rests:** after two starts that came to nothing it gets no other one for 5 minutes, and after each further one for twice as long, up to an hour (`BOAT_REST_MS`). That holds for whoever asks: a tool call and the keep-alive wait, hold up nobody, and the chat says when the next try is. What the app reads fails at once. It is forgotten once the sandbox is up, and when the server restarts.
- **The last starts at Boat are for runs:** when 10 or fewer are left of an hour or of a day, what the app reads, a subagent's own sandbox and a wake that no run waits for get none (`hasSpareStart`). Boat's answer to a start names the window with the fewest left, so no count is kept here.
- **When Boat has had no machine for a minute for each of two sandboxes,** every sandbox awake there is kept awake for 2 hours (`OUTAGE_TTL_SECONDS`), because one that sleeps might not wake. Refusals for one sandbox may be about that one, so while a single chat waits there is no outage.
- **Orphans:** each installation stamps its sandboxes with an ID of its own. The sweep looks at every provider it has a key for and deletes only those, when no row points to them.

## The harness

`server/src/harness/` runs the agent. Its loop (`runner.ts`) keeps nothing in mind: before every step it reads from `state.db` what to do next, so a restart, a stop and a new message all go on the same way.

- **The transcript only grows.** An entry is a message, an answer, a tool's result, a summary or a notice. A rewind starts a new conversation that shares the entries above the cut.
- **A tool's result names its call** by the answer's entry and the call's ID, because a call ID alone can come again.
- **The calls of one answer run side by side,** and each result is saved as its call ends. After a restart, a call that is safe to repeat runs again; for any other the model is told that it was cut off. `bash` is safe because it finds its command by ID, before it needs the sandbox: when that sleeps and can't be woken yet, the call goes on asking, and the agent never reads that as a failed command.
- **An answer that is empty, only thinks or was cut at the output limit** never ends a run as done. A notice, or the results of the calls that were cut, asks the model to go on, twice in a row at most, and then the run fails (`harness/unfinished.ts`). Only a report or a command's end that starts a run may be met with silence, and not in a subagent that owes a report.
- **An overloaded model** is asked again up to 30 times over about 26 minutes. The count and the next try are saved, so a restart goes on with them. Any answer sets the count back. A billing error fails at once.
- **A long conversation** is summarized before the request that would not fit, or after the provider refuses one as too long. The newest 20,000 tokens or so stay as they are, and so does the newest answer with its results, which the model hasn't read yet, unless there is nothing older to summarize. A summary waits for calls that still run. The chat's present model writes it. It is asked at the end of the chat itself while the provider has that in its cache, which costs a tenth of the price or less. Otherwise, or when the answer hasn't the headings of a summary, it is given the chat as text, with long output cut, and the longest parts are shortened first when that is still too long, but never the summary before (`harness/compactor.ts`).
- **Old tool output is folded** when the provider has lost the chat from its cache, after 5 minutes without a request (30 with OpenAI, which keeps it for longer) or with another model, because all of it is written again then anyway. It is also tried when a chat got too long, and spares it the summary if that is enough, judged by how many tokens the provider counts for such text. Of a long result the model then reads a few lines, and where the rest is; the app still shows everything (`harness/fold.ts`). The newest four results stay whole. So do those that a summary kept, until the model has answered over them or the chat is still too long, and what can't be read again: the answer of any tool that may have changed something, any answer of an MCP server, of which only the newest are stored in full, and all that came from a sandbox that was replaced, because its files are gone.
- **While a command runs, or a chat waits for its command or subagent to wake it,** a chat on Claude is kept in that cache: the last request is sent again every four and a half minutes with an answer of one token, for an hour at most (`harness/warming.ts`). After an error it is tried once more, just before the cache is lost. A chat that waits for a person isn't kept there.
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

## Chats that work together

An agent can give a task to a subagent, which is a chat like any other, with a transcript of its own (`harness/orchestrator.ts` has the tools, `harness/threads.ts` the rules). It has its parent's tools except the ones for subagents, for asking the person and for setting a variable of the environment, which every chat on it would get. Its parent says with `isolation` where it works: `shared` is the parent's sandbox and files, for work that changes none, `sandbox` one of its own, for work that does, and `worktree` a folder of its own in the parent's sandbox.

- **One sandbox for a chat and the subagents that work in it:** wherever the server needs a chat's sandbox, it asks for that of the chat it was made for (`SessionStore.place`): for the tools, the app's files, the state a client sees and the keep-alive. What is known of a sandbox, such as its repositories, the instructions found in it and the keys it has, is kept once, in that chat's row. So each of them wakes it, holds it awake while at work and brings it the keys that are due. When it was deleted, a message to any of them brings the new one for all, and each is told with its next request.
- **Files are shared as they are,** uncommitted ones included. Pushing is left to the parent by instruction: the sandbox has one access to GitHub, and a subagent has it too.
- **For a small edit, or one that needs what runs in the parent's sandbox, `isolation` `worktree`** gives a subagent a Git worktree of the base repository's clone (`git/worktree.ts`), a folder beside it. All files are copied with their times, so builds stay fresh, and the copy is then brought to the last commit: what Git ignores stays, such as installed packages and `.env`. Git compares and cleans only in the copy, and first makes sure that the subagent's branch is checked out there, so the clone's files, index and stash aren't touched. The call that makes the subagent makes the copy, as a command like any other, so it can be stopped and is found again after a restart. It is refused when the disk would have less than 512 MB left, so copies in one clone wait for each other. One that fails or is stopped leaves nothing, unless the whole sandbox dies during it. A Python environment names its own folder in its files, so that name is changed in the copy. A submodule's files come along without its Git folder, and Git LFS files as they are in the clone.
- **The subagent starts in its worktree:** its commands, its relative paths, and the instructions and skills it gets are from there (`startOf` in `harness/tool-host.ts`). The app shows its files and changes from there too (`SessionStore.checkouts`). Its report has the command that merges its commits into the clone. So have the answer to a cancel, and what the parent reads after the person stopped it. The command to remove a worktree fails while something in it isn't committed. When the worktree is gone, every call of that answer does nothing and says so, and from the next answer on the subagent starts in the home folder.
- **What a subagent leaves running** in its parent's sandbox, such as a dev server, its report names, and so does the answer to a cancel. The parent reads and stops it by its ID, with the tools it has for its own commands. A subagent that still waits for the command is told of the end.
- **4 subagents of a chat work in its sandbox at once** (`MOST_SUBAGENTS`). Ones with a sandbox of their own don't count. The call that would start one more is refused, and the agent is told to wait for a report or to stop one.
- **Every message has its sender** (`harness/said.ts`): who it is from goes to clients as data (`MessageFrom` in the protocol), and what the agent reads around the words, such as whose report it is, is kept beside them and goes to no client. The words of another agent or a command are read between `<quoted>` tags, which they can't close themselves, and the system prompt says that they are never the user's permission.
- **A task, a message and a report** are each a row in `thread_deliveries`. The chat it is for takes it in as a message, and marks the row in the same write, so a restart neither loses nor repeats one.
- **A subagent owes a report** from when its parent sends it something until the run that settles it ends. The write that ends the run also inserts the report. It is put off while something is on its way to the subagent, or a command is to wake it.
- **The parent goes on meanwhile,** and the report starts a run of it. With `wait`, the call itself returns the first report, and it comes as a message only if that result was never saved.
- **A chat whose run has ended while a subagent is at work, or a command it is to be woken for, reads `waiting`.** It takes messages like an idle one, and can be stopped.
- **A stop covers the family:** in one write the parent's run is cancelled, its subagents' runs too, what they owe is written off, and what is still on its way between a subagent and its parent is dropped, a finished report included. The agent reads with the next message whose reports won't come. A chat can be archived only when nothing of this is left, and a message another agent has on its way to it is dropped then, so that only the person brings it back. A rewind does it to the subagents whose present task comes from the part it cuts.
- **What an agent may see:** its parent, its subagents, and every chat on the repository its person picked when making it. One function decides for listing, reading and sending, and any other chat is "not found". Of those it sees, a subagent writes only to its parent. Reading wakes no sandbox, and another chat's tool results aren't shown, nor what its commands wrote.
- **A sandbox of its own is a copy of its parent's,** where the provider makes copies, which our own server and Boat do and E2B doesn't (`Workspaces.copy`). Nothing runs in it yet, and the file with its parent's variables is deleted first, because it may hold a GitHub token that can push. The clone of the base repository goes on a branch `subagent/<title>-<id>` at the last commit, whatever Git was in the middle of there, with its ignored files, as in a worktree (`startInCopy` in `git/handover.ts`). The copy is made before the chat's row, under IDs that follow from the call, so a call that runs again after a crash finds the same one, or at Boat deletes it and makes it again. Elsewhere the subagent gets a new sandbox and a clone at its parent's last commit.
- **What the parent hadn't committed isn't there,** in a worktree as in a sandbox. The answer to `delegate_task` names the first few paths and counts the rest, from one look at the parent's clone that changes nothing there, not even Git's index (`leftOut`). When that look fails the subagent starts all the same, and the answer says so. Other repositories stay as they are, inside the clone too, because nothing comes back from them. So do the files of a submodule. Only a worktree inside the clone, if Git doesn't ignore it, is missing in another worktree.
- **A copy at Boat is made from a save of its parent under a name of its own** (`copy` in `sandboxes/boat.ts`). Boat saves the running sandbox with all that was written before the call, starts another one from that, and the name is deleted again on every way out, which Boat allows only once the save is done. The parent notices nothing. Copies are made one after the other, because the plan pays for a few names only and just the answer to a start says how many are left. A name begins with this installation's ID, and the sweep deletes those that a restart left (`tidy`). A sandbox that an earlier try made is deleted first.
- **None of the parent's containers runs in a copy at Boat** (`sandboxes/boat-copy.ts`). Boat makes each one anew some seconds after a sandbox is ready, starts it at once, and doesn't say when it is done. So the first thing in a copy is a file that makes the wrapper of `runc` start nothing. Once every container was made that the parent had right before the save or made until it was done, all are removed, and so is the file. Images and volumes stay. When one doesn't come within a minute, or has run, the copy is deleted, and the subagent works in a worktree. The records and variables of the parent's commands go before that.
- **Known limits of a copy at Boat:** `/tmp` and `~/.cache` aren't there, and services that the parent enabled with `systemctl` run. The subagent is told both. Most files lose the fraction of a second in their times, which are never later than before: `make` and Cargo build nothing again, but a tool that compares fractions sees a change. A database that is being written to, also in a volume, may be damaged in the copy, as after a crash or worse.
- **When there can be no sandbox for it, it works in a worktree** in its parent's, and the result says so and why (`createSubagent` in `sessions/create.ts`). That is so when our server has no memory for one, when Boat can't start one now or has only its last starts left, when the cap is reached, and when a copy can't be made or set up. It is asked for once and never waits for room: its parent holds some, and several that wait for each other would get none. When the answer is lost, what may have been made is deleted first. If nobody can say that it is gone, nothing is started and the agent is told. A call that runs again after a restart goes on with the worktree it had begun.
- **Its sandbox sleeps once its work is handed over:** right after `pull_subagent_commits`, unless the subagent is at work or owes a report, and otherwise within minutes of its run (`SPENT_TTL_SECONDS`), not after the usual idle time. A message or a later pull wakes it, also in the middle of falling asleep.
- **Commits go between two sandboxes as a Git bundle,** a file with what GitHub's default branch doesn't have of them (`git/handover.ts`). Another branch there doesn't count, because it may be deleted before the bundle is used. The one a subagent begins with is kept in `handed_over`, because a sandbox that replaces the first needs it too. `pull_subagent_commits` wakes the subagent's sandbox, packs what is checked out there, or its own branch when that has nothing new, and loads it into the parent's clone as the same branch, which it moves but never merges. What the subagent didn't commit doesn't come, and the parent is told so. A bundle holds 64 MB at most.
- **The end of it:** a subagent makes none of its own, and once agents are 100 steps from a person's last message they may send nothing more until a person writes. Reports still arrive.
- **After a summary** an agent can still look up its own chat's older messages with `thread_read`: by a text, then one in full by its number.
- `specs/Delegation.tla` checks the order of these steps.

## Scripts

Off by default. With `AGENT_SCRIPTS=true` in the server's settings the agent has one more tool, `execute`, which runs JavaScript that calls the others (`tools/codemode.ts`). Only what the script returns or prints reaches the model.

- **A script runs in QuickJS,** in a thread and a heap of its own (`tools/script-sandbox.ts`, on `@earendil-works/pi-codemode`). It has no network, files, timers or settings, only the calls the server answers: the chat's tools, the MCP servers' (`tools.<server>.<tool>`), `api` to look them up, `agent` for a subagent's report and `llm` for one answer of a model.
- **Its calls are the chat's own:** the same checks, limits and traces, and the same rule for which chats it sees. Each is named after the script's call, `<call>/<number>`, and the script's result answers for all of them. So a command it leaves open belongs to nobody once it ends, and is stopped.
- **Limits:** 30 seconds of computing in all (`SCRIPT_COMPUTE_MS`), not counting what it waits for, 32 MB of memory, 500 calls, and 8 scripts at once in the whole server.
- **`store` and `load`** keep up to 1 MB for later scripts, in `script_state`. A rewind past the last write empties it.
- **After a restart** a script isn't run again. The calls it had made are in `script_calls`, so its result says which ended, and its open command is stopped.

## GitHub

- **Access:** the GitHub App makes one token per account it is installed on, for every repository picked there. What runs the sandbox adds it, outside, to each request to `github.com`, `api.github.com` and `uploads.github.com`, so `git`, `gh`, package managers and containers work with no setup. `GH_TOKEN` in the sandbox is a placeholder that makes `gh` count as signed in. A `GH_TOKEN` or `GITHUB_TOKEN` of the user's own wins for the API.
- **One account per sandbox:** the base repository's owner if the App is installed there, else the signed-in account, else any. A second account's private repositories answer "not found", and `git_clone` says why. Public ones always work.
- **A subagent with a sandbox of its own only reads GitHub:** the token there has each of the App's permissions as `read`, and a `GH_TOKEN` or `GITHUB_TOKEN` of the user's own is left out. Its commits go to the chat that made it, which pushes.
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
  cache.warming           the last request again, to keep its prompt cache until the next one
```

What happens outside a run, such as a new chat's sandbox, is a trace of its own. A run that a restart cut goes on in a second trace with the same session ID.

Before anything is sent, `lib/redact.ts` takes out every value of 8 characters or more that the server knows to be secret, keys of well-known formats, the password in an address, and whatever follows a word like `password=` or `STRIPE_SECRET_KEY=`. An image is sent as its attachment ID, and long text is cut. Sending happens in the background: a service that is down loses traces, never a run.

## Logs

Each server writes one line of JSON per event to its own journal, and the service that holds the tunnels to Boat writes to the app server's. `deploy/logs.sh` puts them in order of time, with the chat's runs and commands from the database. What the model was asked and answered is in Langfuse, under the chat's ID.

Every line has `time`, `level` and `event`, and the IDs that apply: `chat`, `run`, `command`, `sandbox`. A chat's sandbox is made with the chat's ID, so the sandbox server's lines have it too. `ms` is how long it took, `reason` why.

| App server                                                                                               | When                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Server started`, `Server stopping`, `Chat goes on after a restart`                                      | With the commit that runs                                                                                                                                                                 |
| `Run started`, `Run ended`, `A run failed`                                                               | With the outcome                                                                                                                                                                          |
| `Command started`, `Command ended`                                                                       | With the exit code, or `lost` and why. Never its text                                                                                                                                     |
| `Sandbox made`, `awake`, `not made`, `not woken`, `found asleep`, `found deleted`, `replaced`, `deleted` | With the sandbox provider, and `copyOf` for a copy                                                                                                                                        |
| `Waiting for room`, `Waited for room`                                                                    | The sandbox provider could not start it yet: `reason` is `no_memory`, `no_machine`, `no_starts`, `too_many`, `unavailable` (no answer) or `uncertain` (an earlier create may still go on) |
| `Call failed`                                                                                            | A service didn't do what was asked. `to` is the model provider, GitHub, Firecrawl, an MCP server or the sandbox provider                                                                  |
| `Request failed`, `Request slow`                                                                         | An answer of 400 or more, or one that took over a second. By the route's pattern, never the path                                                                                          |
| Any other line at level `error`                                                                          | Something unexpected was thrown: `error` is its class                                                                                                                                     |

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

Model calls run in the server. pi-ai gets a read-only view of the keys, which are opened for each request, so a new or deleted key counts from the next one. Without a key set by a client, the one in the server's settings is used; deleting a key turns that off too. A provider's error text is replaced before it can be stored.

The prompts are in `server/src/prompts/`. A tool's description is next to the tool, except those of the four file and shell tools in `prompts/tools/`.
