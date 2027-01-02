---- MODULE Delegation ----
(*
  A model of what chats send each other: a task to a subagent, a message, and the report that comes back.

  The cast: P, the chat of a person, and C, a subagent it can make. An agent sends
  while its run is on. P either goes on after making C, or its call waits for the report. The person
  may stop P, and may write to it once more, or may stop C once, whose parent then hears of that.

  Promises:
    AdmitOnce   a chat takes in what was sent to it at most once, whatever restarts
    SeenOnce    an agent reads it at most once: a report is a message or the answer of the call that waited
                for it, never both
    Settles     everything sent is read or was withdrawn by a stop, every task has a report that was written
                after the subagent read it, and then all of it ends
    HopsEnd     agents can't go on among themselves: nothing they send is more than Cap steps from the last
                message of a person, and at some point they have sent all they will
    StopHolds   a chat the person stopped does not run again until they write to it
    HeldUnseen  no agent reads a report before the commits it names were brought

  Code it stands for:
    server/src/harness/threads.ts        send, arriving, take, firstReport, letGo, taskEnded, release, closeTask
    server/src/harness/orchestrator.ts   the tools: a task, a message, waiting for a report
    server/src/harness/runner.ts         the writes that end a run
    server/src/sessions/create.ts        createSubagent
    server/src/sessions/messages.ts      admitMessage, which takes a row in
    server/src/sessions/controller.ts    takeArrivals and takeCommits, the delivery jobs; stopTask
    server/src/sessions/registry.ts      start, which goes on with the chats after a restart
    server/src/sessions/cancellation.ts  a stop, which covers a chat and its subagents

  What one step is. The server is one process and SQLite answers it synchronously, so each write
  transaction is one step, and nothing else happens inside it. The server can stop between any two.
  What was saved survives that: see CommitLost in Commands.tla.

  A subagent owes a report from when something is sent to it by its parent until the report is written.
  The report is part of the write that ends its run, and is put off while something is on its way to it:
  that starts another run, which ends too. The report of a subagent with a sandbox of its own is written as held, and
  goes on its way once its commits were brought to its parent, or once that has failed, which it then says.

  Each switch has a .cfg that sets it alone and must fail. MarkedApart takes a message in and marks its row in two
  writes. JobTakesAwaited delivers a report that an open call waits for. MarkedEarly marks a report when the
  call has it, before its result is saved. ReportApart writes the report
  after the run's end, in a write of its own. ReportsTooSoon doesn't look at what is still on its way.
  ResumeForgets starts only the chats with a run after a restart. StopApart stops the subagents after their
  parent, in a write of its own. StopLeavesReports ends only the tasks that have no report yet. HopsRestart
  counts a report as a new beginning. ReadsHeld gives the call that waits a report that is still held. ResumeForgetsHeld
  starts no chat after a restart that only has a held report. StopLeavesHeld takes back only what is on its way.

  Left out: a run that fails, which reports like any other end; a rewind, which closes the tasks it cuts as a
  stop does; a subagent its parent stops, which is a stop of P that leaves P's run; a command that a chat is
  to be woken for, which puts off its report (Wakes.tla); messages between two chats of a person, which are
  like C's to P without a report, and which a stop doesn't take back; and where a subagent works. Its copy of P's
  sandbox, or its worktree when there can be none, is made before the write that starts it, and is given back when
  that write fails. Nor is the bringing of the commits a step: it can be done again, and what it has done is found then
  (findPlace in git/handover.ts), so one that a crash cut short is one that has not begun.

  Run it: bun run verify

  Last confirmed against the code on 2027-01-01. That a creation notes whether a script began the chat changes no step.
  Attached files are taken over in the write that admits their message, and are put into a sandbox before it is copied,
  which writes nothing here. How a client follows a chat in controller.ts reads only. What the controller says of a sandbox that is waited for, and why there
  can be no copy, changes no step. Nor does a refusal while P's own clone isn't there yet: nothing is written by then.
  Looking at what P has not committed in parallel with making a copy writes nothing either, nor does ordering `isolation`
  before `task` in orchestrator.ts, starting a copy's save early in runner.ts, or sharing one save across a turn's copies.
  While a chat is settled nothing is delivered to it, which is a delivery that comes late. A subagent's
  commits wait in line for P's sandbox, which is no step either. What the person wrote to a subagent outlives a stop by
  its parent and starts a run of its own, which owes no report. Neither logging that a prompt cache was lost, nor the
  list of models, whoever pays for them, the model that a subagent runs at, which is looked at before anything is made, and the effort of a summary, nor polling for a report with Effect in orchestrator.ts changes a step.
*)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Cap,             \* the most steps from a person's message at which an agent may still send
  MaxSent,         \* more rows than agents can write before the cap ends it
  MaxCrashes,
  MarkedApart, JobTakesAwaited, MarkedEarly, ReportApart, ReportsTooSoon, ResumeForgets, StopApart,
  StopLeavesReports, HopsRestart, ReadsHeld, ResumeForgetsHeld, StopLeavesHeld

Chats == {"P", "C"}
Parent == [P |-> "none", C |-> "P"]
Max(a, b) == IF a > b THEN a ELSE b

VARIABLES
  sent,      \* the rows, in order: from, to, kind, hop, state (held, pending, delivered, dropped), and for a
             \* report what its chat had read when it was written
  admits,    \* by row: how many times its chat took it in
  seen,      \* by row: how many times its agent read it
  made,      \* the chats that exist
  busy,      \* the chats with a run
  stopping,  \* those whose run a saved cancellation covers
  spoke,     \* those that sent something since their agent last read something new
  level,     \* by chat: how far its agent is from a person's message
  owes,      \* the subagents that owe their parent a report
  unwritten, \* ReportApart: the runs that ended and whose report is not written
  call,      \* by chat: its call that waits for a report: none, open, answered (read, its result not saved)
  armed,     \* the chats whose delivery job is on, in memory
  person,    \* watching, stopped (P), wrote (to P again)
  halted,    \* StopApart: P is stopped and its subagents are not yet
  crashes,
  cut        \* the person has stopped C

vars == <<sent, admits, seen, made, busy, stopping, spoke, level, owes, unwritten, call, armed, person, halted,
          crashes, cut>>

Rows == DOMAIN sent
Pending(c) == {i \in Rows : sent[i].to = c /\ sent[i].state = "pending"}
Held(c) == {i \in Rows : sent[i].to = c /\ sent[i].state = "held"}
ReadBy(c) == {i \in Rows : sent[i].to = c /\ seen[i] > 0}
Tasks(c) == {i \in Rows : sent[i].to = c /\ sent[i].from = Parent[c] /\ sent[i].kind = "task"}

Init ==
  /\ sent = <<>> /\ admits = <<>> /\ seen = <<>>
  /\ made = {"P"} /\ busy = {"P"} /\ stopping = {} /\ spoke = {}
  /\ level = [c \in Chats |-> 0]
  /\ owes = {} /\ unwritten = {} /\ call = [c \in Chats |-> "none"] /\ armed = {}
  /\ person = "watching" /\ halted = FALSE /\ crashes = 0 /\ cut = FALSE

Row(from, to, kind, read) ==
  [from |-> from, to |-> to, kind |-> kind, state |-> "pending", read |-> read,
   hop |-> IF HopsRestart /\ kind = "report" THEN 0 ELSE level[from] + 1]

---- \* An agent's tools

\* send(): the row, and that its chat owes a report when it is a subagent of the sender's. One send for each
\* time the agent read something new stands for any number.
Send(from, to) ==
  /\ call[from] = "none" /\ from \in busy \ (stopping \cup spoke)
  /\ level[from] < Cap /\ Len(sent) < MaxSent
  /\ Parent[to] = from \/ (Parent[from] = to)
  /\ sent' = Append(sent, Row(from, to, IF Parent[to] = from THEN "task" ELSE "message", {}))
  /\ admits' = Append(admits, 0) /\ seen' = Append(seen, 0)
  /\ made' = made \cup {to}
  /\ owes' = IF Parent[to] = from THEN owes \cup {to} ELSE owes
  /\ spoke' = spoke \cup {from}
  /\ armed' = armed \cup {to}
  /\ \E waits \in IF to \in made THEN {"none"} ELSE {"none", "open"} : call' = [call EXCEPT ![from] = waits]
  /\ UNCHANGED <<busy, stopping, level, unwritten, person, halted, crashes, cut>>

\* The report an open call waits for: the first one of the subagent it made.
Awaited(i) == call[sent[i].to] # "none" /\ sent[i].kind = "report"

\* The call has the report, in memory ...
CallReads(i) ==
  /\ call[sent[i].to] = "open" /\ sent[i].to \in busy \ stopping /\ Awaited(i)
  /\ sent[i].state = "pending" \/ (ReadsHeld /\ sent[i].state = "held")
  /\ call' = [call EXCEPT ![sent[i].to] = "answered"]
  /\ sent' = IF MarkedEarly THEN [sent EXCEPT ![i].state = "delivered"] ELSE sent
  /\ UNCHANGED <<admits, seen, made, busy, stopping, spoke, level, owes, unwritten, armed, person, halted, crashes, cut>>

\* ... and its result is saved with it.
CallEnds(i) ==
  /\ call[sent[i].to] = "answered" /\ sent[i].to \in busy \ stopping /\ Awaited(i) /\ sent[i].state # "dropped"
  /\ call' = [call EXCEPT ![sent[i].to] = "none"]
  /\ seen' = [seen EXCEPT ![i] = @ + 1]
  /\ spoke' = spoke \ {sent[i].to}
  /\ level' = [level EXCEPT ![sent[i].to] = Max(@, sent[i].hop)]
  /\ UNCHANGED <<sent, admits, made, busy, stopping, owes, unwritten, armed, person, halted, crashes, cut>>

\* The person writes while the call waits, so it returns without the report, which comes as a message then (letGo). What
\* they write changes nothing else here.
LetGo(c) ==
  /\ call[c] = "open" /\ c \in busy \ stopping
  /\ call' = [call EXCEPT ![c] = "none"]
  /\ UNCHANGED <<sent, admits, seen, made, busy, stopping, spoke, level, owes, unwritten, armed, person, halted, crashes,
                 cut>>

---- \* The delivery job of the chat a row is for

\* admitMessage(): the message is saved and its row marked, as one write. It starts a run or joins the one that is on,
\* and the agent reads it with that, or never does because a stop came first. Both are one step here: Inputs.tla has
\* what lies between.
Admit(i) ==
  LET to == sent[i].to IN
  /\ to \in armed /\ sent[i].state = "pending"
  /\ to \notin stopping /\ (Awaited(i) => JobTakesAwaited)
  /\ admits[i] = 0 => (seen[i] = 0 \/ JobTakesAwaited)
  /\ admits' = [admits EXCEPT ![i] = @ + 1]
  /\ seen' = [seen EXCEPT ![i] = @ + 1]
  /\ busy' = busy \cup {to}
  /\ spoke' = spoke \ {to}
  /\ level' = [level EXCEPT ![to] = Max(@, sent[i].hop)]
  /\ sent' = IF MarkedApart THEN sent ELSE [sent EXCEPT ![i].state = "delivered"]
  /\ UNCHANGED <<made, stopping, owes, unwritten, call, armed, person, halted, crashes, cut>>

\* One that a call's result holds is only marked.
Mark(i) ==
  /\ sent[i].to \in armed /\ sent[i].state = "pending" /\ admits[i] + seen[i] > 0
  /\ sent' = [sent EXCEPT ![i].state = "delivered"]
  /\ UNCHANGED <<admits, seen, made, busy, stopping, spoke, level, owes, unwritten, call, armed, person, halted,
                 crashes, cut>>

---- \* The handover job of the chat a held report is for

\* release(): the commits were brought, or could not be.
HandOver(i) ==
  /\ sent[i].to \in armed /\ sent[i].state = "held"
  /\ sent' = [sent EXCEPT ![i].state = "pending"]
  /\ UNCHANGED <<admits, seen, made, busy, stopping, spoke, level, owes, unwritten, call, armed, person, halted,
                 crashes, cut>>

---- \* The end of a run

\* taskEnded(): whether the report is due now, or another run will come and end.
IsDue(c) ==
  /\ c \in owes
  /\ ReportsTooSoon \/ {i \in Pending(c) : admits[i] + seen[i] = 0} = {}

\* It is held for a subagent with a sandbox of its own, and not for one that works in P's. Both are tried each time.
Report(c) ==
  /\ \E state \in {"held", "pending"} :
       sent' = Append(sent, [Row(c, Parent[c], "report", ReadBy(c)) EXCEPT !.state = state])
  /\ admits' = Append(admits, 0) /\ seen' = Append(seen, 0)
  /\ owes' = owes \ {c}
  /\ armed' = armed \cup {Parent[c]}

End(c) ==
  /\ c \in busy \ stopping /\ call[c] = "none"
  /\ busy' = busy \ {c}
  /\ IF IsDue(c) /\ ~ReportApart
       THEN Report(c) /\ UNCHANGED unwritten
       ELSE /\ unwritten' = IF IsDue(c) THEN unwritten \cup {c} ELSE unwritten
            /\ UNCHANGED <<sent, admits, seen, owes, armed>>
  /\ UNCHANGED <<made, stopping, spoke, level, call, person, halted, crashes, cut>>

ReportLater(c) ==
  /\ c \in unwritten
  /\ unwritten' = unwritten \ {c}
  /\ Report(c)
  /\ UNCHANGED <<made, busy, stopping, spoke, level, call, person, halted, crashes, cut>>

---- \* The person

\* The subagents a stop of P ends: those at work on a task.
AtWork == owes

\* closeTask() for each: they owe nothing, their runs are cancelled, and nothing between one and its parent arrives.
\* A subagent that has reported goes on, if the person talks to it, but its report is taken back when it is not read.
Close(ends) ==
  LET closed == IF StopLeavesReports THEN AtWork ELSE AtWork \cup {"C"}
      IsOpen(i) == sent[i].state = "pending" \/ (sent[i].state = "held" /\ ~StopLeavesHeld)
      Between(i) == {sent[i].from, sent[i].to} \in {{c, Parent[c]} : c \in closed}
  IN
  /\ sent' = [i \in Rows |->
       IF IsOpen(i) /\ admits[i] = 0 /\ Between(i) THEN [sent[i] EXCEPT !.state = "dropped"] ELSE sent[i]]
  /\ stopping' = stopping \cup (busy \cap (ends \cup AtWork))
  /\ owes' = owes \ AtWork

\* While P has a run, or only waits for a subagent or for its commits. One write with the end of its tasks.
Stop ==
  /\ person = "watching" /\ ("P" \in busy \/ "C" \in owes \/ Held("P") # {})
  /\ person' = "stopped"
  /\ halted' = StopApart
  /\ IF StopApart
       THEN stopping' = stopping \cup (busy \cap {"P"}) /\ UNCHANGED <<sent, owes>>
       ELSE Close({"P"})
  /\ UNCHANGED <<admits, seen, made, busy, spoke, level, unwritten, call, armed, crashes, cut>>

StopLater ==
  /\ halted
  /\ halted' = FALSE
  /\ Close({})
  /\ UNCHANGED <<admits, seen, made, busy, spoke, level, unwritten, call, armed, person, crashes, cut>>

\* The person stops C. Its report is written with the end of its run.
StopChild ==
  /\ person = "watching" /\ ~cut /\ "C" \in busy \ stopping
  /\ cut' = TRUE
  /\ stopping' = stopping \cup {"C"}
  /\ UNCHANGED <<sent, admits, seen, made, busy, spoke, level, owes, unwritten, call, armed, person, halted, crashes>>

\* The runner ends a run that a saved cancellation covers, also after a restart.
EndStopped(c) ==
  /\ c \in stopping
  /\ stopping' = stopping \ {c} /\ busy' = busy \ {c}
  /\ call' = [call EXCEPT ![c] = "none"]
  /\ IF IsDue(c) THEN Report(c) ELSE UNCHANGED <<sent, admits, seen, owes, armed>>
  /\ UNCHANGED <<made, spoke, level, unwritten, person, halted, crashes, cut>>

Write ==
  /\ person = "stopped" /\ "P" \notin stopping
  /\ person' = "wrote"
  /\ busy' = busy \cup {"P"} /\ spoke' = spoke \ {"P"}
  /\ level' = [level EXCEPT !["P"] = 0]
  /\ UNCHANGED <<sent, admits, seen, made, stopping, owes, unwritten, call, armed, halted, crashes, cut>>

---- \* The server restarts: what was in memory is gone. At its start it goes on with every chat that has a run or
---- \* something on its way to it. A call runs again, or is cut off when its tool may not.

Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ armed' = IF ResumeForgets THEN busy ELSE busy \cup {c \in Chats : Pending(c) # {} \/ (Held(c) # {} /\ ~ResumeForgetsHeld)}
  /\ unwritten' = {}
  /\ \E again \in {"open", "none"} : call' = [c \in Chats |-> IF call[c] = "none" THEN "none" ELSE again]
  /\ UNCHANGED <<sent, admits, seen, made, busy, stopping, spoke, level, owes, person, halted, cut>>

----

\* What the server does by itself, and the agent's last word.
Work ==
  \/ \E i \in Rows : CallReads(i) \/ CallEnds(i) \/ Admit(i) \/ Mark(i) \/ HandOver(i)
  \/ \E c \in Chats : End(c) \/ ReportLater(c) \/ EndStopped(c)
  \/ StopLater

Next == Work \/ (\E c \in Chats : LetGo(c)) \/ (\E from, to \in Chats : Send(from, to)) \/ Stop \/ StopChild \/ Write \/ Crash

\* Work goes on while there is any. What an agent sends and what a person does need not happen.
Fairness == WF_vars(Work)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ Len(admits) = Len(sent) /\ Len(seen) = Len(sent)
  /\ made \subseteq Chats /\ busy \subseteq made /\ stopping \subseteq busy /\ owes \subseteq made \ {"P"}
  /\ call \in [Chats -> {"none", "open", "answered"}] /\ person \in {"watching", "stopped", "wrote"}

AdmitOnce == \A i \in Rows : admits[i] <= 1
SeenOnce == \A i \in Rows : seen[i] <= 1

HopsEnd ==
  /\ \A i \in Rows : sent[i].kind # "report" => sent[i].hop <= Cap
  /\ Len(sent) < MaxSent

StopHolds == person = "stopped" => "P" \notin busy \ stopping

HeldUnseen == \A i \in Rows : sent[i].state = "held" => admits[i] + seen[i] = 0

\* What C read counts as answered only by a report written after it.
Answered(i) ==
  \/ sent[i].state = "dropped"
  \/ \E j \in Rows : sent[j].from = sent[i].to /\ sent[j].kind = "report" /\ i \in sent[j].read

Done ==
  /\ busy = {} /\ owes = {} /\ \A c \in Chats : call[c] = "none"
  /\ \A i \in Rows : sent[i].state = "dropped" \/ (sent[i].state = "delivered" /\ seen[i] = 1)
  /\ person = "watching" => \A i \in Tasks("C") : Answered(i)

Settles == <>[]Done
====
