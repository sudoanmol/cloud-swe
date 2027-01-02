---- MODULE Commands ----
(*
  A model of one remote command: a bash tool call, or a background command, which follows the
  same steps for the promises below.

  Promises ("no blind re-execution"):
    RunsOnce       the command's process starts at most once
    ExitIsReported the record says `exited` only when the supervisor wrote that exit
    LostStaysDead  once the record is `lost`, a process that had not started
                   never starts, however late its dispatch arrives
    LostIsMarked   a `lost` command's cancel marker is already written, so one that started in
                   the instant before is stopped at its supervisor's next tick
    EndIsFinal     an ended record never changes

  Code it stands for:
    server/src/commands/run.ts         start, sandboxOf and the tool call's poll
    server/src/commands/state.ts       the record, transition, judge
    server/src/commands/records.ts     readProgress, look, reconcileCommand, moveCommand
    server/src/commands/interrupt.ts   interruptCommands, for a cancel or the reconciler
    deploy/sandbox-exec.sh             pins sandbox-exec supervise from sudoanmol/sandbox-host
    server/src/commands/background.ts  startBackground and refreshBackground (see below)

  The background path is covered for the marker before `lost` and the single dispatch only. Its
  refresh judges from an earlier read, and its update keeps the newer heartbeat when another refresh
  saved one first; that is left out here.

  What one step is. The server is one process, and SQLite answers it synchronously, so its code
  between two sandbox calls is one step. Every sandbox call is two: the sandbox acts, then the
  server hears. The supervisor is a separate process, and each of its file operations is a step.

  Time is left out, in the hardest direction: a poll may call a command silent whenever it sees
  no exit, as if every deadline had already passed. A paused sandbox is a supervisor that takes
  no step, which every order here already includes.

  Assumed, not checked: the runner never runs one tool call twice at the same moment. A second run only
  follows a restart of the server, which Crash models. A bash call's identity is random per run, so two
  runs at once would dispatch two commands.

  A saved record is on the disk before the server acts on it (`synchronous = FULL` in db/state.ts).
  CommitLost brings back `synchronous = NORMAL`, SQLite's usual setting in this mode, under which a
  power cut may take the newest commit: the record of a dispatched command went, the runner replayed
  the call, found no record and ran the command again.

  Each switch has a .cfg that sets it alone and must fail. Run it: bun run verify

  Last confirmed against the code on 2027-01-01. Routing timeout signals through one helper and taking a poll's
  check time from the same clock as its timers change no step, nor does how long past its limit a command is waited
  for: time is left out here. Which provider a sandbox is at,
  and where it keeps the records, change no step. A call that runs again after a restart may have to wait until its sandbox can be reached,
  which is a ToolRead that comes late. A silent verdict on a command nobody asked to stop is confirmed by watching for
  one more heartbeat: that is one more ToolRead before ToolSilent, and time is left out, so it has no step of its own. A call aborted after its record is saved leaves the
  record as it is, so stopping the server is the same step as a crash. A cancel's check and the
  reconciler share one read, of the open records and then of their calls' results.
  A stop that finds its sandbox deleted ends the record at once: nothing runs there any more, so it is no step of the sandbox.
  Hearing that a command ended only brings the next ToolRead forward: the progress file still says how it ended.
  The keep-alive reads the records too, to wait for room only for a command that a call waits for, or that is to
  wake the agent.
*)
EXTENDS Naturals

CONSTANTS
  Deliveries,            \* how many times the transport may deliver the one dispatch request
  NoLock,                \* bug: the supervisor takes no exclusive lock
  SupervisorChecksFirst, \* bug: the supervisor looks for the cancel marker before its first save
  CommitLost,            \* bug: a power cut may take the record of a command already dispatched
  LostBeforeMarker       \* bug: a silent command is marked lost before the cancel marker is written

VARIABLES
  rec,        \* the durable record: none, prepared, running, uncertain, exited, lost
  cancelReq,  \* record.stoppedBy is set
  live,       \* the tool call has no result yet, so the command is not an orphan
  tool,       \* the tool call's own run: none, preparing, polling, marking, marked, returned
  tseen,      \* what the tool's poll last read: none, missing, running, exited
  intr,       \* an interruption: idle, marking, polling, remarking, marked
  iseen,      \* what its poll last read
  flying,     \* dispatch requests on their way to the sandbox
  sup,        \* each delivery's supervisor: idle, started, locked, saved, spawned, done, dead (checked: the bug's order)
  lock,       \* the supervisor's lock directory exists
  file,       \* the progress file: missing, running, exited
  marker,     \* the cancel marker file exists
  child,      \* the command's own process: never, running, done
  spawns,     \* how many times it was started
  gone        \* the sandbox was deleted

vars == <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

Procs == 1..Deliveries
Open == {"prepared", "running", "uncertain"}
Ended == {"exited", "lost"}

\* transition(): only an open record changes.
Update(next) == IF rec \in Open THEN next ELSE rec

\* readProgress(): a deleted sandbox answers like a missing file.
Seen == IF gone THEN "missing" ELSE file

Init ==
  /\ rec = "none" /\ cancelReq = FALSE /\ live = FALSE
  /\ tool = "none" /\ tseen = "none"
  /\ intr = "idle" /\ iseen = "none"
  /\ flying = 0
  /\ sup = [p \in Procs |-> "idle"]
  /\ lock = FALSE /\ file = "missing" /\ marker = FALSE
  /\ child = "never" /\ spawns = 0 /\ gone = FALSE

---- \* The tool call: runCommand()

\* A run of the tool call begins: the first, or a replay after a restart. A saved record means replay.
Begin ==
  /\ tool = "none"
  /\ rec = "none" \/ live
  /\ live' = TRUE
  /\ tool' = IF rec = "none" THEN "preparing" ELSE "polling"
  /\ UNCHANGED <<rec, cancelReq, tseen, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* saveCommand(), then sandbox.dispatch() in the same step: the intent is durable before the one
\* request is sent. Its receipt does not matter; the poll finds out what happened.
SaveAndDispatch ==
  /\ tool = "preparing"
  /\ rec' = "prepared"
  /\ flying' = Deliveries
  /\ tool' = "polling"
  /\ UNCHANGED <<cancelReq, live, tseen, intr, iseen, sup, lock, file, marker, child, spawns, gone>>

\* The server dies between the save and the send, so nothing was dispatched and nothing ever will be.
SaveThenCrash ==
  /\ tool = "preparing"
  /\ rec' = "prepared"
  /\ tool' = "none"
  /\ UNCHANGED <<cancelReq, live, tseen, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* Cancelled while the sandbox was still being synced: no record is saved, so there is nothing to end.
AbortBeforeSave ==
  /\ tool = "preparing"
  /\ tool' = "returned"
  /\ live' = FALSE
  /\ UNCHANGED <<rec, cancelReq, tseen, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* pollCommand() reads the progress file.
ToolRead ==
  /\ tool = "polling"
  /\ rec \in Open
  /\ tseen' = Seen
  /\ UNCHANGED <<rec, cancelReq, live, tool, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* reconcileCommand() on an exit: the record ends as the supervisor reported.
ToolSeesExit ==
  /\ tool = "polling" /\ tseen = "exited"
  /\ rec' = Update("exited")
  /\ tseen' = "none"
  /\ UNCHANGED <<cancelReq, live, tool, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* ... on a newer heartbeat.
ToolSeesBeat ==
  /\ tool = "polling" /\ tseen = "running"
  /\ rec' = Update("running")
  /\ tseen' = "none"
  /\ UNCHANGED <<cancelReq, live, tool, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* ... on silence: the cancel marker goes first, then the record.
ToolSilent ==
  /\ tool = "polling" /\ tseen \in {"missing", "running"}
  /\ tseen' = "none"
  /\ IF LostBeforeMarker
       THEN rec' = Update("lost") /\ tool' = tool
       ELSE rec' = rec /\ tool' = "marking"
  /\ UNCHANGED <<cancelReq, live, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* writeCancelMarker() reaches the sandbox. A deleted sandbox counts as written: it runs nothing.
ToolMarkerLands ==
  /\ tool = "marking"
  /\ marker' = (marker \/ ~gone)
  /\ tool' = "marked"
  /\ UNCHANGED <<rec, cancelReq, live, tseen, intr, iseen, flying, sup, lock, file, child, spawns, gone>>

\* moveCommand() with sandbox_deleted
ToolMarksLost ==
  /\ tool = "marked"
  /\ rec' = Update("lost")
  /\ tool' = "polling"
  /\ UNCHANGED <<cancelReq, live, tseen, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* The poll returns once the record has ended.
ToolReturns ==
  /\ tool = "polling"
  /\ rec \in Ended
  /\ tool' = "returned"
  /\ live' = FALSE
  /\ tseen' = "none"
  /\ UNCHANGED <<rec, cancelReq, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* The poll throws (a deadline, an outage): moveCommand() with unresolved, and the tool call ends.
ToolFails ==
  /\ tool \in {"polling", "marking", "marked"}
  /\ rec' = Update("uncertain")
  /\ tool' = "returned"
  /\ live' = FALSE
  /\ tseen' = "none"
  /\ UNCHANGED <<cancelReq, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* A cancel ends the tool call and leaves the record to its interruption, or to the reconciler.
ToolAborted ==
  /\ tool \in {"polling", "marking", "marked"}
  /\ tool' = "returned"
  /\ live' = FALSE
  /\ tseen' = "none"
  /\ UNCHANGED <<rec, cancelReq, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* The server restarts, after a crash or because it was told to stop. What was in memory is gone; the runner will run the
\* tool call again.
Crash ==
  /\ tool \in {"preparing", "polling", "marking", "marked"} \/ intr # "idle"
  /\ tool' = IF tool = "returned" THEN tool ELSE "none"
  /\ tseen' = "none"
  /\ intr' = "idle"
  /\ iseen' = "none"
  /\ UNCHANGED <<rec, cancelReq, live, flying, sup, lock, file, marker, child, spawns, gone>>

\* The machine loses power and the record with it. The replay finds none and saves another, with an
\* identity of its own: a new lock, progress file and marker, beside a process that may still run.
PowerCut ==
  /\ CommitLost
  /\ rec = "prepared" /\ tool = "polling"
  /\ rec' = "none"
  /\ tool' = "none"
  /\ tseen' = "none"
  /\ cancelReq' = FALSE
  /\ intr' = "idle" /\ iseen' = "none"
  /\ lock' = FALSE /\ file' = "missing" /\ marker' = FALSE
  /\ UNCHANGED <<live, flying, sup, child, spawns, gone>>

---- \* interruptCommand(): a user's cancel at any time, or the reconciler for an orphan

\* moveCommand() with stop_asked
Interrupt ==
  /\ intr = "idle"
  /\ rec \in Open
  /\ cancelReq' = TRUE
  /\ intr' = "marking"
  /\ UNCHANGED <<rec, live, tool, tseen, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

IntrMarkerLands ==
  /\ intr \in {"marking", "remarking"}
  /\ marker' = (marker \/ ~gone)
  /\ intr' = IF intr = "marking" THEN "polling" ELSE "marked"
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, iseen, flying, sup, lock, file, child, spawns, gone>>

IntrRead ==
  /\ intr = "polling"
  /\ rec \in Open
  /\ iseen' = Seen
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, flying, sup, lock, file, marker, child, spawns, gone>>

IntrSeesExit ==
  /\ intr = "polling" /\ iseen = "exited"
  /\ rec' = Update("exited")
  /\ iseen' = "none"
  /\ UNCHANGED <<cancelReq, live, tool, tseen, intr, flying, sup, lock, file, marker, child, spawns, gone>>

IntrSeesBeat ==
  /\ intr = "polling" /\ iseen = "running"
  /\ rec' = Update("running")
  /\ iseen' = "none"
  /\ UNCHANGED <<cancelReq, live, tool, tseen, intr, flying, sup, lock, file, marker, child, spawns, gone>>

\* STOPPING: a missing file is silence at once, a frozen one after a few seconds. The marker is
\* written again before the record.
IntrSilent ==
  /\ intr = "polling" /\ iseen \in {"missing", "running"}
  /\ iseen' = "none"
  /\ intr' = "remarking"
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, flying, sup, lock, file, marker, child, spawns, gone>>

IntrMarksLost ==
  /\ intr = "marked"
  /\ rec' = Update("lost")
  /\ intr' = "idle"
  /\ UNCHANGED <<cancelReq, live, tool, tseen, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* The record ended, so the interruption is confirmed.
IntrDone ==
  /\ intr = "polling"
  /\ rec \in Ended
  /\ intr' = "idle"
  /\ iseen' = "none"
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, flying, sup, lock, file, marker, child, spawns, gone>>

\* It could not be confirmed in time: moveCommand() with unresolved. The reconciler tries again later.
IntrFails ==
  /\ intr # "idle"
  /\ rec' = Update("uncertain")
  /\ intr' = "idle"
  /\ iseen' = "none"
  /\ UNCHANGED <<cancelReq, live, tool, tseen, flying, sup, lock, file, marker, child, spawns, gone>>

---- \* The sandbox: supervise.rs

\* A dispatch request arrives and its supervisor process starts.
Land(p) ==
  /\ ~gone
  /\ flying > 0
  /\ sup[p] = "idle"
  /\ flying' = flying - 1
  /\ sup' = [sup EXCEPT ![p] = "started"]
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, lock, file, marker, child, spawns, gone>>

\* A dispatch request never arrives.
Drop ==
  /\ flying > 0
  /\ flying' = flying - 1
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, sup, lock, file, marker, child, spawns, gone>>

\* Making the `.lock` folder: a second supervisor for the same command exits.
TakeLock(p) ==
  /\ ~gone
  /\ sup[p] = "started"
  /\ IF lock /\ ~NoLock
       THEN sup' = [sup EXCEPT ![p] = "done"] /\ lock' = lock
       ELSE sup' = [sup EXCEPT ![p] = "locked"] /\ lock' = TRUE
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, file, marker, child, spawns, gone>>

\* save_running(): the first progress, written before the marker is looked for.
FirstSave(p) ==
  /\ ~gone
  /\ sup[p] = "locked"
  /\ ~SupervisorChecksFirst
  /\ file' = "running"
  /\ sup' = [sup EXCEPT ![p] = "saved"]
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, lock, marker, child, spawns, gone>>

\* is_cancelled(), then either save_exited() or spawn(), with nothing between that another process sees. Cancelled
\* before it started, the command never runs.
CheckAndSpawn(p) ==
  /\ ~gone
  /\ sup[p] = "saved"
  /\ IF marker
       THEN /\ file' = "exited"
            /\ sup' = [sup EXCEPT ![p] = "done"]
            /\ UNCHANGED <<child, spawns>>
       ELSE /\ child' = "running"
            /\ spawns' = spawns + 1
            /\ sup' = [sup EXCEPT ![p] = "spawned"]
            /\ UNCHANGED file
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, lock, marker, gone>>

\* The bug's order: the marker is looked for first, and the save and the spawn come after.
CheckFirst(p) ==
  /\ ~gone
  /\ sup[p] = "locked"
  /\ SupervisorChecksFirst
  /\ IF marker
       THEN file' = "exited" /\ sup' = [sup EXCEPT ![p] = "done"]
       ELSE file' = file /\ sup' = [sup EXCEPT ![p] = "checked"]
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, lock, marker, child, spawns, gone>>

SaveAndSpawn(p) ==
  /\ ~gone
  /\ sup[p] = "checked"
  /\ file' = "running"
  /\ child' = "running"
  /\ spawns' = spawns + 1
  /\ sup' = [sup EXCEPT ![p] = "spawned"]
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, lock, marker, gone>>

\* The 200 ms tick finds the marker and stops the process group.
TickStops(p) ==
  /\ ~gone
  /\ sup[p] = "spawned"
  /\ marker
  /\ child' = "done"
  /\ file' = "exited"
  /\ sup' = [sup EXCEPT ![p] = "done"]
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, lock, marker, spawns, gone>>

\* The command exits by itself or at its timeout.
ChildExits(p) ==
  /\ ~gone
  /\ sup[p] = "spawned"
  /\ child' = "done"
  /\ file' = "exited"
  /\ sup' = [sup EXCEPT ![p] = "done"]
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, lock, marker, spawns, gone>>

\* The supervisor is killed. A process it started keeps running, unwatched.
SupervisorDies(p) ==
  /\ sup[p] \in {"started", "locked", "checked", "saved", "spawned"}
  /\ sup' = [sup EXCEPT ![p] = "dead"]
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, lock, file, marker, child, spawns, gone>>

\* The sandbox is deleted. Nothing in it runs again.
Delete ==
  /\ ~gone
  /\ gone' = TRUE
  /\ child' = IF child = "running" THEN "done" ELSE child
  /\ UNCHANGED <<rec, cancelReq, live, tool, tseen, intr, iseen, flying, sup, lock, file, marker, spawns>>

\* Whoever learns of it (a poll that asks, the keep-alive tick) ends the open command: its process is gone.
EndDeleted ==
  /\ gone
  /\ rec' = Update("lost")
  /\ UNCHANGED <<cancelReq, live, tool, tseen, intr, iseen, flying, sup, lock, file, marker, child, spawns, gone>>

----

Next ==
  \/ Begin \/ SaveAndDispatch \/ SaveThenCrash \/ AbortBeforeSave
  \/ ToolRead \/ ToolSeesExit \/ ToolSeesBeat \/ ToolSilent
  \/ ToolMarkerLands \/ ToolMarksLost \/ ToolReturns \/ ToolFails \/ ToolAborted \/ Crash \/ PowerCut
  \/ Interrupt \/ IntrMarkerLands \/ IntrRead \/ IntrSeesExit \/ IntrSeesBeat
  \/ IntrSilent \/ IntrMarksLost \/ IntrDone \/ IntrFails
  \/ Drop \/ Delete \/ EndDeleted
  \/ \E p \in Procs :
       \/ Land(p) \/ TakeLock(p) \/ FirstSave(p) \/ CheckAndSpawn(p) \/ CheckFirst(p) \/ SaveAndSpawn(p)
       \/ TickStops(p) \/ ChildExits(p) \/ SupervisorDies(p)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ rec \in {"none"} \cup Open \cup Ended
  /\ cancelReq \in BOOLEAN /\ live \in BOOLEAN
  /\ tool \in {"none", "preparing", "polling", "marking", "marked", "returned"}
  /\ tseen \in {"none", "missing", "running", "exited"}
  /\ intr \in {"idle", "marking", "polling", "remarking", "marked"}
  /\ iseen \in {"none", "missing", "running", "exited"}
  /\ flying \in 0..Deliveries
  /\ sup \in [Procs -> {"idle", "started", "locked", "checked", "saved", "spawned", "done", "dead"}]
  /\ lock \in BOOLEAN /\ marker \in BOOLEAN /\ gone \in BOOLEAN
  /\ file \in {"missing", "running", "exited"}
  /\ child \in {"never", "running", "done"}
  /\ spawns \in 0..Deliveries

RunsOnce == spawns <= 1

ExitIsReported == rec = "exited" => file = "exited"

LostStaysDead == [][(rec = "lost" /\ child = "never") => child' = "never"]_vars

LostIsMarked == rec = "lost" => (marker \/ gone)

EndIsFinal == [][(rec \in Ended) => rec' = rec]_vars
====
