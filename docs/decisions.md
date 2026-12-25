# Decisions in force

What was decided, why, and the owner's words where they said it. [`architecture.md`](architecture.md) says how the result works.

**One entry per decision, true today.** When a decision changes, rewrite its entry with the new date in the same commit as the code, and delete an entry that no longer holds. Git keeps the old text. Don't add a second entry about the same thing.

## What it is

- **Parallel cloud agents, one sandbox per chat, made by the server** (2026-10-29). Its subagents work in it too. A client never picks or sees a sandbox.
- **Chats run on API keys, with a harness of our own** (2026-11-01, 2026-12-23). Anthropic's terms bar developers from storing or passing on subscription tokens, and code in a sandbox could read one. So no Claude credential goes near it.
- **No cap on a chat** (2026-10-30). No limit on tokens, turns or time, and no time limit of the server's ends a command. `MAX_SANDBOXES` is the only enforced limit on what a person asks for. Agents among themselves stop after 100 steps without a person.
- **A chat may have no repository, or several** (2026-10-29). The base repository is context, not the only checkout allowed.
- **The iPhone app will be rewritten in Expo, and a web client comes too** (2026-12-24): "Shared types yes. Plus I will be building a web client too. Plus agents can use android on Linux to test the app for cloud-swe." So the protocol gets two TypeScript clients, and holds nothing that only Swift needs. It gets the care now: every new state, action and error has a schema, a sample and a line in its docs, also when no screen uses it.
- **Until then the Swift app only gets what keeps it working** (2026-12-24): "They don't really need to polish it or make it work because it's going to get rewritten in a better way anyway. So just focus on the back end". It builds, reads the protocol and passes its tests, and a new state shows as the nearest one it has. What a change does is tested through the API.
- **No preview deployments** (2026-11-16). Pull requests run checks only, and `main` is the only long-lived branch (2026-11-28).

## Where it runs

- **One Bun process on the owner's VPS, over SQLite and local files** (2026-12-21, the owner's choice). It is also the simplest "one authority per session": the port is bound before any chat's work starts, so a second server stops before it touches one. The cost: when that machine is down so is the server, and backups are ours to make.
- **Reachable from the tailnet only** (2026-12-21, the owner chose "Leave it out" for a public address). Nothing outside calls it.
- **The agent's loop is our own, over pi-ai** (2026-12-23, the owner's choice; it was Pi Durable). What a request costs is decided inside the loop: what goes into it, when it is cached, and when a summary is made. pi-ai stays for talking to the providers, their prices and which errors are temporary. The cost: recovery, compaction and queueing are ours to get right, which `specs/` and the harness tests check.
- **The provider's cache is kept while a command runs or a chat waits to be woken, and old output is shortened only once it is lost** (2026-12-24). A lost cache was the largest avoidable cost in the benchmark's traces: with commands of 6 to 12 minutes, keeping it cost $0.05 and saved about $0.85 in one pass. Over the owner's earlier chats that have a pause of more than 5 minutes, shortening then would have saved about 7% (4.5 to 8%), and keeping the cache while the agent waited for its own commands and subagents about 2.5% of all of them. Shortening while the cache is there costs more than it saves. Tried in the same benchmark and dropped, because they changed nothing: `grep` and `glob` tools, a hint to make calls together, both ends of long output, notes on repeated failures, pointers to equal results, syntax checks after an edit and line numbers.
- **A summary is asked for over the chat itself while the provider has that in its cache** (2026-12-24), as OpenCode does, and with low effort as before. At a median size of 368,000 tokens, the owner's earlier chats would have paid about a fifth for it: about 2% of all they cost. In one real chat the provider read 98% of the request from its cache, and the agent then answered ten questions as well as after a summary made from text. Only models that can change effort in the middle of a chat do it, which is Claude and some of OpenAI's. In a short chat it costs a cent or two more, because it covers all of it. Dropped: folding old calls as well as their results, which would save about 1% more.
- **Skills are copied to the server by a script** (2026-12-23), not read from the owner's private repository: for that the GitHub App would need access to it, and then an agent in any sandbox could change them.
- **One database, `state.db`** (2026-12-23). A message, its place in the transcript and the state of its run change in one transaction, so none can be there without the others, and a backup is one consistent copy.
- **Every commit is flushed to disk, `synchronous = FULL`** (2026-12-21). SQLite's usual setting can lose the newest commits when the power goes. A command's record could then vanish after the command was sent, and it would run again (`specs/Commands.CommitLost.cfg`). A commit takes about 1 ms instead of 0.02.
- **After a restart only chats with work left are opened, and one hourly sweep deletes what outlived its keep** (2026-12-21). No timer is stored, because whatever it watched is.
- **Bun runs everything; Node runs only the Docker sandbox double,** as E2B does (2026-12-19, 2026-12-21).
- **Exact dependency versions, at least 7 days old, except pi-ai's** (2026-12-21): "I think we can lapse the seven day rule for all of the major high trust dependencies like Pi". New models reach the app only through a pi-ai release.

## Sandboxes and commands

- **Two sandbox providers: E2B, and a server of our own with a VM per sandbox** (2026-12-23). E2B is the default until the owner says otherwise, and its code goes only in a pull request that waits for that word: "no automatic delete. agent removes it in its branch but no merge until i confirm". A chat keeps the sandbox provider it began on, so switching loses no files. Docker stands in for both in tests.
- **Our own server is one physical machine and one program** (2026-12-23), on Cloud Hypervisor, SQLite and systemd: one user, no fleet. Firecracker was passed over because it doesn't promise that a sleeping VM survives an upgrade. The cost: when the machine dies, no chat can run commands and work that wasn't pushed is gone.
- **On our own server every sandbox is the same size** (2026-12-23): 4 CPU threads and up to 8 GB of memory. The server gives memory as it is used, so a choice of sizes would save nothing.
- **There a sandbox stays awake for an hour after a run, and one that works is never put to sleep to make room** (2026-12-23). The one idle longest sleeps first. A chat that finds no room waits instead of failing, because nothing was started and asking again is safe.
- **A new chat doesn't wait for its sandbox or its clone** (2026-12-22). Waiting for them made the first word take 4 to 5 s on the server, and about twice that with a repository. The cost: a sandbox that can't be made shows only after the message was accepted, as a failed tool call the agent explains. Rejected: creating the chat and sending its first message in one request, which saves one more round trip but changes the protocol and the app; and warm spare sandboxes, which cost money while nobody waits.
- **A deleted sandbox is replaced, not fatal** (2026-10-30). The next message gets a new empty one, with a note the model sees once.
- **No automatic snapshots at E2B** (2026-10-29), because they cost money. Our own server writes a sandbox's memory to its disk each time it sleeps (2026-12-23): that is what keeps programs running over a sleep, and it costs nothing.
- **A sandbox is deleted after a time without activity** (2026-12-23): 7 days at E2B, 30 on our own server, and there sooner only when the disk is nearly full, oldest first.
- **Every command reaches an end state** (2026-10-30). One that can't be resolved ends as `lost` instead of blocking the chat.
- **An agent can leave a long command and end its turn** (2026-12-24): "agents can just leave a background command and end their turn and then be woken up". `bash` returns after 2 minutes and the command goes on; its end wakes the agent. Holding the call open kept the chat busy for as long as the command took, and a hung one kept it busy until somebody looked. The cost: the sandbox stays awake while a wake is owed, which takes one of `MAX_SANDBOXES`.
- **Only a background command that is to wake the agent has a job that looks at it** (2026-11-20, 2026-12-24). Whoever looks refreshes any other. Polling one would keep its sandbox awake forever, because E2B counts a connection as activity, and a dev server never ends. A stop for a sleeping sandbox is marked and carried out at the next wake-up (2026-11-28).
- **A message doesn't wake a sleeping sandbox; the first tool that needs it does** (2026-12-23). Many questions, MCP calls and answers never touch it, and waking it for them cost seconds, a slot and sandbox time. The cost: at a full cap the refusal reaches the person through the agent, as a failed tool call, instead of before the message is taken.
- **Opening files or changes wakes a sleeping sandbox** (2026-12-03), under the cap, for a few minutes. Clients must not poll these reads.
- **Changes are compared by Git scopes only** (2026-12-02): branch, uncommitted, or one commit. A per-turn scope would need a snapshot of every working tree at every turn.
- **Decided, not built: one preview address per repository and port, the same for every chat** (2026-10-31), so an OAuth provider needs it once; a provider's own address differs per sandbox. A small Cloudflare Worker on the owner's domain picks the chat by a signed cookie, which is also the access check, strips it, and adds the provider's token. Rejected: numbered addresses, which need registering one by one, and a provider's shared domain. Settle first that no login of the owner's relies on cookies for the whole domain, because previews run the agent's code.
- **Six TLA+ models cover the places where the order of steps is the risk** (2026-11-29). One is written only where a missed ordering does real harm.

## GitHub

- **Full autonomy: the agent uses `gh` for everything and nobody approves** (2026-11-28), "like Devin". What limits it is the GitHub App's permissions, the repositories picked at install, and GitHub's own branch rules.
- **Commits are by the app's bot, with the owner as co-author** (2026-11-02). The agent's work and the owner's are told apart, and the credit still counts. A Git hook adds the line, so it doesn't depend on the agent.
- **Pull requests merge with a merge commit** (2026-11-02), as the owner does it, unless asked otherwise.
- **GitHub's token and the network secrets are added outside the sandbox** (2026-12-21): "alrighty lets get this done then". Programs work unchanged, whatever they use. E2B does it for its sandboxes, and a proxy on our own server for ours. Accepted costs: at E2B, E2B holds the finished header values; an environment's network secrets cover 7 hosts in all, which with GitHub's three is E2B's limit; and a sandbox reaches one GitHub account's private repositories.

## Keys and secrets

- **Three tiers** (2026-10-31): platform credentials and network secrets never enter a sandbox; normal secrets do, and the agent can read them.
- **The user only enters a key; the agent works out where it goes** (2026-12-21): "I dont want to deal with hosts or headers. I only want to enter the key and want the agent to figure out everything underneath." The user still allows the hosts, once, because that is what stops an agent that was taken over from sending a key to itself. The agent may only use a header made for keys, since servers echo others.
- **A variable the agent sets is shared with every chat on that environment** (2026-12-21): "i would want 2 for ease of use tbh but idk". Accepted risk: an agent taken over by a web page can set one, such as `BASH_ENV`, that runs its code in the other chats. To close it, keep the agent's variables on its own chat.
- **Variables reach commands through a file, not through E2B's `envs`** (2026-11-03), because E2B logs command text and `envs`.
- **Stored secrets are sealed with AES-256-GCM under `MASTER_KEY`** (2026-12-21). A copy of `state.db` holds no usable key. Losing the key means entering them again.
- **Our own sign-in, about 200 lines** (2026-12-21). One provider and one allowed account leave little of a library in use.
- **Known limit: the app's sign-in redirect is a private-use scheme** (2026-12-14). A malicious app on the owner's phone could claim it. An `https` redirect (Universal Links) would close it.

## Models

- **Claude, Gemini or GPT, each with the account's own API key** (2026-12-21). Test chats run on Sonnet (2026-12-12).
- **A chat can move to any model at any time, also during a run** (2026-12-24): "I should be able to switch models mid chat. It is not a recommended thing. But it should be a thing." The server holds the whole chat, so there is no handoff step. The next request costs more, because the new model has nothing cached.
- **A new chat starts on Opus 5.6 at high** (2026-12-21): "pls make the default model opus 5.6 at high". A choice already made in the app is kept, also after an upgrade: "If it's actually honoring what I already had before [...] then let it be" (2026-12-22).
- **Fable 5.2 is offered** (2026-12-22): "also add fable 5.2 as anthropic models". Opus stays first, because a saved choice that is gone falls back to the first model, and Fable costs twice as much.
- **Chats compact against 400K tokens** (2026-12-21): "yes make autocompact default to 400k instead of 500k". Every request carries the whole conversation. OpenAI's models keep their own 272K, above which OpenAI charges more for the whole request.
- **Compacting by hand needs 40,000 tokens of messages** (2026-12-12), twice what a summary keeps. Below that it would cut less than it keeps.
- **A small model of the chat's own provider writes the title** (2026-12-12, 2026-12-21): Claude Haiku 5.5, Gemini Helium ("helium is their cheapest fastest model i think") or GPT-6 Luna ("openai is 6 luna"). The first line stands in until then, and a rename always wins. It answers in JSON, because asked for plain text it wrote its reasoning first in 28 of 160 tries.
- **Anthropic's message threads are off** (2026-12-21). They would only save upload, and they leave conversations kept elsewhere.
- **Images are files on the server and go to the model as base64** (2026-12-21), filled in at request time, newest first, until the provider's limit. An image a model would refuse is stored and shown but replaced by a note (2026-11-30).

## Tools

- **`ask_user_question` returns at once** (2026-10-31). A person can take days, and a waiting tool would keep the sandbox awake. The answer arrives later as a message.
- **An answer is delivered until the chat admits it, and survives a cancel** (2026-11-02). A client can't tell that an answer it saw saved never arrived.
- **Web search and fetch use Firecrawl, from the server** (2026-10-30). Its key never enters a sandbox, and a long result is saved whole there. They stay beside Firecrawl's own MCP server (2026-12-23): the same two searches were 1.3 KB each through our tool, and 19 to 43 KB through theirs, also with five results on its fastest setting. Everything else of Firecrawl's comes from that server, and none of its other tools is rebuilt here. While it is connected, our two tools say that it can do more.
- **MCP servers are reached from the server, through two tools and a catalog** (2026-12-23). In the sandbox their keys would be the agent's to read, and a call would wake it. Every tool's schema in every request would cost tokens for tools that are rarely used, and break the model's cache whenever a server changes one. Rejected: calling again by itself after a failure, since a tool may have run; and starting servers that are programs (stdio), since anyone with an app token could then run anything on the server's machine.
- **The agent can run a script that calls its tools** (2026-12-24), for a step that takes many calls or a lot of data it needn't read. It is a setting of the server, off by default (`AGENT_SCRIPTS`): "keep codemode as a turn on switch or something. off by default". On the owner's earlier chats it would have saved at most 0.19% of the cost. Pi's package `pi-codemode` runs it in QuickJS compiled to WebAssembly, because a script written by a model must reach nothing of the server's process, which holds the master key: a break-out would need a hole in the WebAssembly engine as well. A script that a restart cut off isn't run again. Its calls would have to be replayed to the letter, and what it says of them is enough for the agent to go on.
- **Pi's search finds MCP tools, and its short TypeScript describes them to scripts** (2026-12-24). It gave the same tools in the same order as our own search did, and eight searches took 2,800 tokens in its form against 12,900 as JSON schemas.

## Subagents

- **A subagent works in its parent's sandbox, on the files as they are** ([ANM-7](https://linear.app/anmol-hurkat/issue/ANM-7), 2026-12-24): "I don't think editing sub-agents should get their own sandbox in my opinion. They can get a work tree, but it should be in the same sandbox." Local and cloud "are basically the same thing", so nothing extra is put on top "only because it's a cloud sandbox". It starts at once, costs no sandbox, and finds what isn't committed: "the agent who calls these doesnt have to always commit". There is one kind, with its parent's tools. One that should only search or review is told so in its task, as OpenCode's agent for exploring is, which has a shell and only its prompt says to read. For the same reason the parent pushes by instruction, not because of a token. A subagent is in the app like any other chat, so its work can be read and stopped.
- **4 subagents work in one sandbox at once** (2026-12-24). They share its 4 CPUs and 8 GB, so that is a CPU and 2 GB for each: a guess at what a build or a test run needs, not a measurement. The agent sees with `free` and `nproc` how much is left, and a command says so when memory ran out while it ran: "i dont want them to be limited bcos we failed to manage resources properly".
- **A subagent can have a sandbox of its own when its parent asks for one** (2026-12-24), for work that needs a machine to itself. That one only reads GitHub, which the server sees to with the token, because nobody would look at what it pushes.
- **Agents may write to each other, within limits** (2026-12-24): only to chats they may see, and for 100 steps after a person's last message. The owner doubted 20, since "the harness is designed for long unattended runs", and it would have ended an honest night's work of three agents after six hours. 100 still ends two that only answer each other. A subagent writes only to its parent, though it reads the others: only its parent decides what is pushed, and another chat may have other secrets. Two agents that answer each other would otherwise go on until the money is gone. What a chat is told of a command it started itself is no step, however many come: the agent is at work for the person, and a chat has no cap. Only the reminders that one command still runs end, after 20, and after a day its end isn't waited for either: a command that hangs would keep the sandbox awake for ever. A report always arrives, or its parent would wait for ever.
- **A subagent makes no subagents of its own** (2026-12-24): "yeah decrease depth to 1". Its parent sees all of the work and splits it itself.
- **An agent sees its own family and the chats on its repository** (2026-12-23). The repository is the one the person picked. The base repository and the clones don't count, because an agent changes those itself and could let itself in anywhere. Known gap: a chat that also cloned a second repository can be read by chats on its first.
- **One with its own sandbox starts from its parent's last commit, and its work comes back as a branch** (2026-12-24). Pushing to GitHub first would show unfinished work there, and a subagent can't push. The parent asks for the commits and merges them itself, so nothing changes under it while it works. On our own sandbox server it starts in a copy of its parent's sandbox, which saves cloning and installing again.
- **Stopping a chat stops its subagents, also while it only waits for them** (2026-12-24). Their reports would start again what the person has just stopped. A subagent that has reported and that the person talks to directly goes on.
- **An agent can look up what a summary left out** (2026-12-24): "yes this is really nice!". The server has every message anyway, and an exact error or command is what a summary loses first. It is part of `thread_read`, told in one sentence beside the summary, and meant for a detail. Loading the history again would undo the summary.

## The conversation

- **Going back is a rewind, final for the app, and never touches files** (2026-11-17). The transcript only grows, so the server forks above the cut. The old part stays stored but no route lists it, because the owner won't undo a rewind.
- **Archiving is the only way to remove a chat** (2026-11-28), and an archived one is deleted 30 days later, or once the subagents in its sandbox weren't used for that long. One that is archived itself doesn't count. A new message of the person's brings it back, and another agent's doesn't.
- **A chat that works can't be archived** (2026-12-24), also while it only waits for a command or a subagent: "i think it should not be allowed. if i want to archive it i will just stop the run and archive/delete it". An archived chat then never does anything.
- **A stop hands queued text back to the person** (2026-10-29). Nothing is silently dropped.
- **A user message says how it reached the agent, `sent`** (2026-12-12), so the app matches a waiting bubble by ID, never by text.
- **Once nothing runs, the run shown is that of the message placed last** (2026-12-12), and a failed run with messages queued behind it reads `failed` (2026-12-14).

## The contract with the app

- **The app tolerates a newer server** (2026-11-16): fields and variants are only added, an unknown one decodes as unknown, and every response is pinned by a JSON sample that the Swift tests decode. The Swift types are written by hand. Write a generator only if a mismatch reaches a phone twice.
- **The live stream sends a snapshot once, then changes** (2026-11-16), and resumes from the last entry. The transcript is the log, so there is no other.
- **A client that got no answer sends the same request again under the same ID** (2026-11-16, 2026-12-14). It is never handed back to the composer, where sending it again would run it twice.
- **The app keeps its first screens' last answers on the phone** (2026-12-14), but never a variable's value, a key or a token. Signing out removes them.
- **A finished turn folds in place** (2026-12-12), as T3 Code's feed does.
- **The app says that the sandbox is starting in the chat's header only** (2026-12-23). The words arrive before the sandbox, so a line about it hung under them: "it looks a bit off place", and of four mocks, "i think A is best". A call that needs the sandbox reads "Waiting to run …" until it is ready. Rejected: saying it on the waiting call alone, as the turn's first step, or beside "Working for 3s".
- **The code viewer's web page is made once and kept** (2026-12-14). A new one per file took 8 s the first time.

## The code

- **Effect wherever it makes code shorter or safer** (2026-12-23): "use Effect wherever its features help reduce complexity and LOC and help you write better code [...] use your own independant judgement". That is waiting, stopping work that is going on, work side by side, streams, caches and locks. Database code stays plain and synchronous, because a transaction must not wait, and the protocol stays zod.
- **Agent rules live beside the code they are about** (2026-12-21): "global AGENTS.md only has global rules". The Boundaries stay in the root file, because a rule that loads only sometimes protects nothing.
- **No blank lines inside a list of one-line statements** (2026-12-22): "make this style a lint rule instead of telling agents to enforce it". The rule fixes itself at commit (`scripts/lint-lists.mjs`). Other spacing is left to the writer.
- **No backward compatibility** until the owner turns it back on (2026-12-01). The database is the exception: a deployed migration is never edited.
- **The switch to our own agent loop starts with an empty database** (2026-12-24): "you can wipe all chats and basically start db anew". Nothing carries old chats over. The old data folder is moved aside, not deleted, so there is a way back until the new server has proved itself.

## Decided, not built

- **GitHub's webhook will be the only public address** ([ANM-11](https://linear.app/anmol-hurkat/issue/ANM-11), 2026-12-22): "yeah i want webhook", with "only the ones that desevre to be public are public". Funnel would expose one path to a listener that serves nothing else, and every message must carry GitHub's signature. A change to a pull request then wakes its chat.
