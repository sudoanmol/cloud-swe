---- MODULE Variables ----
(*
  A model of what a command finds in its sandbox in the cloud: its variables, and the key that a request of its gets outside.
  Three programs hold them, and each forgets something.

  The cast: the app server, whose record of what it brought survives a restart, and whose memory of the headers doesn't.
  The service that holds the tunnels, which knows no sandbox after a restart. The sandbox, whose files Boat may set back
  to an older save when it starts, and which begins each start without the list of the hosts that go through the tunnel.
  And a person, who changes a variable, and changes or deletes a key.

  Promises:
    OwnVariables    a command whose sync went well starts with the variables that the sync was for
    Through         a key that was in force once stays so: its host never gets a request past the tunnel
    OldKeyGone      once a change of the key was pushed, no tunnel has another one
    Arrives         a change of the key gets there in the end

  Code it stands for:
    server/src/environments/sync.ts    syncOnce, pushOnce, forgetEnvFile
    server/src/sandboxes/cloud.ts      openTunnel, setHeaders, hasHeaders
    server/src/sandboxes/tunnels.ts    giveTunnel, headersOf, headersFrom
    server/src/services.ts             starts
    server/src/sessions/registry.ts    keyPush
    tunnels/host/tunnels.go            open, setHeaders
    tunnels/guest/src/up.rs            keep

  What one step is. Syncs and pushes of a sandbox take turns (`turn`), and one start of it is shared (`opening`). A call
  to the sandbox or the service is two steps: it acts, and its answer comes. A call that fails may have acted. The app
  server's calls to the service stay on one machine, so none acts after a restart of either. The keys that go out and the
  hash that the record gets are read at the same moment.

  Key 0 is none, so its host has no rule and its requests go straight out. What is wanted can become again what it was
  before: a variable by its value, and no key by a delete.

  Each switch has a .cfg that sets it alone and must fail. NotesLate leaves the record as it was until a call succeeds,
  so one that arrived unheard and was taken back looks as if nothing were left to do. ReadsLate reads the keys after the
  hash. TrustsFile keeps what the record says of the variables when the sandbox starts again. SavesBlind has a sync save its record, and start its command, also when the sandbox was
  started meanwhile. OpensBlind opens a tunnel with no headers when the app server knows none. OpensOnce doesn't look
  again after a tunnel is open whether the headers changed. TrustsRecord pushes nothing after a restart when the record
  says that the key is there.

  Left out: our own sandbox server, which keeps rules and files (SandboxHost.tla). GitHub's token, a header like the key
  that is also due by time. The first sync, before which no command is told of a file. That a sandbox is lost and
  started again in the moment between a sync and its command: a start takes seconds. A tunnel whose opening failed is
  closed, which here always works. While a tunnel is down, requests to its hosts fail and nothing goes past it.

  Run it: bun run verify

  Last confirmed against the code on 2027-01-01. That a start also forgets which attached files the sandbox has changes
  nothing here: they are in columns of their own. The layer that cloud providers share keeps every step in its order.
  At InstaBox a sandbox wakes as it was, with the list of the hosts that go through the tunnel. That is less to go wrong:
  until the tunnel is open their requests fail, and what is on the list is written anew as it opens.
  Polling and retrying with Effect in boat.ts, moving tunnels into tunnels/, and setting arg0 on sandbox-exec serve change no step.
  Nor do routing timeout signals through one helper in sync.ts, cloud.ts, and boat.ts.
  Nor do the sign-in with ChatGPT and the lists of models in services.ts, whose keys never go to a tunnel,
  or the live sockets there, which only read.
*)
EXTENDS Naturals

CONSTANTS
  MaxVars, MaxChanges, MaxKey, MaxStarts, MaxLost, MaxRestarts,
  NotesLate, ReadsLate, TrustsFile, SavesBlind, OpensBlind, OpensOnce, TrustsRecord

VARIABLES
  vars,     \* the variables that the chat should have
  key,      \* the key that the host should get, 0 for none
  used,     \* the last key there was: none comes back
  record,   \* what the app server noted that it brought: the variables, and the key, each Unknown while it may be another
  memory,   \* the headers that the app server knows, or Unknown since it started
  due,      \* a push is to be made
  turn,     \* the sync or push that goes on
  opening,  \* the start or the tunnel being opened: "no", "ask", "asked", "open", "again"
  gives,    \* the headers that this is done with
  tunnel,   \* the rules that the service has, or None without a tunnel
  awake,
  file,     \* the variables in the sandbox
  save,     \* those in Boat's last save of it
  through,  \* whether the sandbox sends the host's connections into the tunnel
  force,    \* the last key that was wanted and in force (only for the check)
  left

all == <<vars, key, used, record, memory, due, turn, opening, gives, tunnel, awake, file, save, through, force, left>>
sandbox == <<awake, file, save, through>>
person == <<vars, key, used>>
net == <<tunnel, force>>

Unknown == 99
None == 98
Free == [what |-> "none", at |-> "begin", vars |-> 0, key |-> 0, writes |-> FALSE, stale |-> FALSE]

Init ==
  /\ vars = 0 /\ key = 1 /\ used = 1
  /\ record = [vars |-> 0, key |-> 1]
  /\ memory = 1
  /\ due = FALSE
  /\ turn = Free
  /\ opening = "no" /\ gives = 0
  /\ tunnel = 1
  /\ awake = TRUE /\ file = 0 /\ save = 0 /\ through = TRUE /\ force = 1
  /\ left = [changes |-> MaxChanges, starts |-> MaxStarts, lost |-> MaxLost, restarts |-> MaxRestarts]

ChangeVariable ==
  /\ left.changes > 0
  /\ left' = [left EXCEPT !.changes = @ - 1]
  /\ vars' \in (0..MaxVars) \ {vars}
  /\ due' = TRUE
  /\ UNCHANGED <<key, used, record, memory, turn, opening, gives, net, sandbox>>

ChangeKey ==
  /\ \/ key # 0 /\ key' = 0 /\ UNCHANGED used
     \/ used < MaxKey /\ key' = used + 1 /\ used' = used + 1
  /\ due' = TRUE
  /\ UNCHANGED <<vars, record, memory, turn, opening, gives, net, sandbox, left>>

(* A program can run in it, and a command can start. *)
Usable == awake /\ opening = "no" /\ tunnel # None

(* The headers go out when the key isn't the one in the record, or the app server doesn't know them. *)
MustSend(k) == record.key # k \/ (memory = Unknown /\ ~TrustsRecord)

(* forget: before the calls that change these. *)
Forgets(file_, key_) ==
  record' = [vars |-> IF file_ /\ ~NotesLate THEN Unknown ELSE record.vars,
             key |-> IF key_ /\ ~NotesLate THEN Unknown ELSE record.key]

(* A command is about to start (syncSandbox), or a tick syncs. *)
SyncBegins ==
  /\ turn = Free /\ Usable
  /\ turn' = [what |-> "sync", at |-> IF MustSend(key) THEN "headers" ELSE "file", vars |-> vars, key |-> key,
               writes |-> record.vars # vars, stale |-> FALSE]
  /\ memory' = IF MustSend(key) THEN key ELSE memory
  /\ Forgets(record.vars # vars, MustSend(key))
  /\ UNCHANGED <<person, due, opening, gives, net, sandbox, left>>

PushBegins ==
  /\ turn = Free /\ due
  /\ due' = FALSE
  /\ IF MustSend(key) THEN
       /\ turn' = [what |-> "push", at |-> "headers", vars |-> 0, key |-> key, writes |-> FALSE, stale |-> FALSE]
       /\ memory' = key
       /\ Forgets(FALSE, TRUE)
     ELSE UNCHANGED <<turn, memory, record>>
  /\ UNCHANGED <<person, opening, gives, net, sandbox, left>>

(* The tunnel is open to the end, with these rules. *)
InForce(k) == force' = IF k = key THEN k ELSE force

(* What the service does with new headers. Without a tunnel it says so, and the next one gets them. *)
Takes(k) ==
  /\ tunnel' = IF tunnel = None THEN None ELSE k
  /\ through' = IF tunnel = None \/ ~awake THEN through ELSE k # 0

HeadersAct ==
  /\ turn.at = "headers"
  /\ LET k == IF ReadsLate THEN key ELSE turn.key IN
       /\ Takes(k)
       /\ IF tunnel # None /\ opening = "no" THEN InForce(k) ELSE UNCHANGED force
       /\ memory' = IF ReadsLate THEN k ELSE memory
  /\ turn' = [turn EXCEPT !.at = IF turn.what = "sync" THEN "file" ELSE "end"]
  /\ UNCHANGED <<person, record, due, opening, gives, awake, file, save, left>>

FileActs ==
  /\ turn.at = "file"
  /\ awake
  /\ file' = IF turn.writes THEN turn.vars ELSE file
  /\ turn' = [turn EXCEPT !.at = "end"]
  /\ UNCHANGED <<person, record, memory, due, opening, gives, net, awake, save, through, left>>

Notes(v, k) == record' = [vars |-> v, key |-> k]

(* The command starts, if nobody started the sandbox since the sync began. Otherwise the sync is made again. *)
SyncEnds ==
  /\ turn.what = "sync" /\ turn.at = "end"
  /\ IF turn.stale /\ ~SavesBlind THEN UNCHANGED record ELSE Notes(turn.vars, turn.key)
  /\ turn' = Free
  /\ UNCHANGED <<person, memory, due, opening, gives, net, sandbox, left>>

Starts == SyncEnds /\ (~turn.stale \/ SavesBlind)

PushEnds ==
  /\ turn.what = "push" /\ turn.at = "end"
  /\ Notes(record.vars, turn.key)
  /\ turn' = Free
  /\ UNCHANGED <<person, memory, due, opening, gives, net, sandbox, left>>

(* A call fails, done or not. The command starts with a warning, or the push is tried again. *)
TurnFails ==
  /\ left.lost > 0 /\ turn # Free
  /\ left' = [left EXCEPT !.lost = @ - 1]
  /\ due' = (due \/ turn.what = "push")
  /\ turn' = Free
  /\ UNCHANGED <<person, record, memory, opening, gives, net, sandbox>>

(* Boat saves the sandbox now and then. *)
Saves ==
  /\ awake /\ save # file
  /\ save' = file
  /\ UNCHANGED <<person, record, memory, due, turn, opening, gives, net, awake, file, through, left>>

(* It is put to sleep, or lost. *)
Sleeps ==
  /\ awake /\ opening = "no" /\ left.starts > 0
  /\ awake' = FALSE
  /\ UNCHANGED <<person, record, memory, due, turn, opening, gives, net, file, save, through, left>>

(* Workspaces.wake: the record forgets the file, the old tunnel is closed, and Boat starts the sandbox. *)
Wakes ==
  /\ ~awake /\ left.starts > 0
  /\ left' = [left EXCEPT !.starts = @ - 1]
  /\ record' = IF TrustsFile THEN record ELSE [record EXCEPT !.vars = Unknown]
  /\ turn' = IF turn = Free THEN Free ELSE [turn EXCEPT !.stale = TRUE]
  /\ awake' = TRUE
  /\ file' \in {file, save}
  /\ save' = file'
  /\ through' = FALSE
  /\ tunnel' = None
  /\ opening' = "ask"
  /\ UNCHANGED <<person, memory, due, gives, force>>

(* A call finds that there is no tunnel, since the service has restarted. *)
FindsNone ==
  /\ awake /\ opening = "no" /\ tunnel = None
  /\ opening' = "ask"
  /\ UNCHANGED <<person, record, memory, due, turn, gives, net, sandbox, left>>

(* openTunnel: the headers it knows, or else the ones that the chat should have now. *)
Asks ==
  /\ opening = "ask"
  /\ opening' = "asked"
  /\ gives' = IF memory # Unknown THEN memory ELSE IF OpensBlind THEN 0 ELSE key
  /\ UNCHANGED <<person, record, memory, due, turn, net, sandbox, left>>

Opens ==
  /\ opening = "asked"
  /\ opening' = "open"
  /\ tunnel' = gives
  /\ through' = (gives # 0)
  /\ UNCHANGED <<person, record, memory, due, turn, gives, awake, file, save, force, left>>

Opened ==
  /\ opening = "open"
  /\ IF memory \notin {Unknown, gives} /\ ~OpensOnce THEN opening' = "again" /\ gives' = memory
     ELSE opening' = "no" /\ UNCHANGED gives
  /\ IF opening' = "no" THEN InForce(gives) ELSE UNCHANGED force
  /\ UNCHANGED <<person, record, memory, due, turn, tunnel, sandbox, left>>

GivesAgain ==
  /\ opening = "again"
  /\ opening' = "open"
  /\ Takes(gives)
  /\ UNCHANGED <<person, record, memory, due, turn, gives, awake, file, save, force, left>>

(* The tunnel can't be opened, so it is closed, and the next call opens one. *)
OpenFails ==
  /\ left.lost > 0 /\ opening # "no"
  /\ left' = [left EXCEPT !.lost = @ - 1]
  /\ opening' = "no"
  /\ tunnel' = None
  /\ UNCHANGED <<person, record, memory, due, turn, gives, sandbox, force>>

ServerRestarts ==
  /\ left.restarts > 0
  /\ left' = [left EXCEPT !.restarts = @ - 1]
  /\ memory' = Unknown
  /\ due' = TRUE
  /\ turn' = Free
  /\ opening' = "no"
  /\ UNCHANGED <<person, record, gives, net, sandbox>>

ServiceRestarts ==
  /\ left.restarts > 0 /\ tunnel # None
  /\ left' = [left EXCEPT !.restarts = @ - 1]
  /\ tunnel' = None
  /\ opening' = IF opening = "no" THEN "no" ELSE "ask"
  /\ UNCHANGED <<person, record, memory, due, turn, gives, sandbox, force>>

Works ==
  \/ PushBegins \/ HeadersAct \/ FileActs \/ SyncEnds \/ PushEnds
  \/ Wakes \/ FindsNone \/ Asks \/ Opens \/ Opened \/ GivesAgain

Next ==
  \/ Works
  \/ ChangeVariable \/ ChangeKey \/ SyncBegins \/ TurnFails \/ Saves \/ Sleeps \/ OpenFails
  \/ ServerRestarts \/ ServiceRestarts

Spec == Init /\ [][Next]_all /\ WF_all(Asks \/ Opens \/ Opened \/ GivesAgain) /\ WF_all(HeadersAct \/ SyncEnds \/ PushEnds)
             /\ WF_all(FileActs) /\ WF_all(Wakes) /\ WF_all(FindsNone) /\ SF_all(PushBegins)

Versions == 0..MaxVars
Keys == 0..MaxKey

TypeOK ==
  /\ vars \in Versions /\ key \in Keys /\ used \in Keys /\ force \in Keys
  /\ record.vars \in Versions \cup {Unknown} /\ record.key \in Keys \cup {Unknown}
  /\ memory \in Keys \cup {Unknown} /\ tunnel \in Keys \cup {None}
  /\ turn.what \in {"none", "sync", "push"} /\ turn.at \in {"begin", "headers", "file", "end"}
  /\ opening \in {"no", "ask", "asked", "open", "again"}
  /\ file \in Versions /\ save \in Versions
  /\ (turn = Free) = (turn.what = "none")

OwnVariables == [][Starts => file = turn.vars]_all

Pushed == record.key = key /\ ~due /\ turn = Free
Through == Usable /\ force = key /\ key # 0 => through
OldKeyGone == Pushed /\ Usable => tunnel = key
Arrives == <>[](tunnel \in {None, key})
====
