---- MODULE Delegation ----
(*
  A model of what chats send each other: a task to a subagent, a message, and the report that comes back.

  The cast: P, the chat of a person; C, a subagent it can make; G, a subagent C can make. An agent sends
  while its run is on. A chat that makes a subagent either goes on, or its call waits for the report. The person
  may stop P, and may write to it once more, or may stop C once, whose parent then hears of that.

  Promises:
    AdmitOnce   a chat takes in what was sent to it at most once, whatever restarts
    SeenOnce    an agent reads it at most once: a report is a message or the answer of the call that waited
                for it, never both
    Settles     everything sent is read or was withdrawn by a stop, every task has a report that was written
                after the subagent read it and heard from its own subagents, and then all of it ends
    HopsEnd     agents can't go on among themselves: nothing they send is more than Cap steps from the last
                message of a person, and at some point they have sent all they will
    StopHolds   a chat the person stopped does not run again until they write to it

  Code it stands for:
    server/src/harness/threads.ts        send, arriving, take, firstReport, taskEnded, closeTask
    server/src/harness/orchestrator.ts   the tools: a task, a message, waiting for a report
    server/src/harness/runner.ts         the writes that end a run
    server/src/sessions/create.ts        createSubagent
    server/src/sessions/messages.ts      admitMessage, which takes a row in
    server/src/sessions/controller.ts    takeArrivals, the delivery job; stopTask
    server/src/sessions/cancellation.ts  a stop, which covers a chat and its subagents, and reports when no run's end does

  What one step is. The server is one process and SQLite answers it synchronously, so each write
  transaction is one step, and nothing else happens inside it. The server can stop between any two.
  What was saved survives that: see CommitLost in Commands.tla.

  A subagent owes a report from when something is sent to it by its parent until the report is written.
  The report is part of the write that ends its run, and is put off while something is on its way to it or a
  subagent of its own still owes one: each of those starts another run, which ends too.

  Each switch has a .cfg that sets it alone and must fail. MarkedApart takes a message in and marks its row in two
  writes. JobTakesAwaited delivers a report that an open call waits for. MarkedEarly marks a report when the
  call has it, before its result is saved. ReportApart writes the report
  after the run's end, in a write of its own. ReportsTooSoon doesn't look at what is still on its way.
  ResumeForgets starts only the chats with a run after a restart. StopApart stops the subagents after their
  parent, in a write of its own. StopLeavesReports ends only the tasks that have no report yet. StopTellsNobody
  stops a subagent that only waits without a report. HopsRestart counts a report as a new beginning.

  Left out: a run that fails, which reports like any other end; rewind and archiving, which close tasks as a
  stop does; a subagent its parent stops, which is a stop of C's family without a report; a command that a chat is
  to be woken for, which puts off its report as a subagent does (Wakes.tla); messages between two chats of a person, which are like C's to P without a report, and which a
  stop doesn't take back; and the sandbox cap. A subagent's sandbox is admitted like any other chat's (SandboxCap.tla).

  Run it: bun run verify

  Last confirmed against the code on 2026-12-24. A script can stop waiting for a report before it ends (disown in
  threads.ts). The report then comes as a message, as it does when a crash ends the call that waits.
*)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Cap,             \* the most steps from a person's message at which an agent may still send
  MaxSent,         \* more rows than agents can write before the cap ends it
  MaxCrashes,
  MarkedApart, JobTakesAwaited, MarkedEarly, ReportApart, ReportsTooSoon, ResumeForgets, StopApart,
  StopLeavesReports, StopTellsNobody, HopsRestart

Chats == {"P", "C", "G"}
Parent == [c \in Chats |-> CASE c = "C" -> "P" [] c = "G" -> "C" [] OTHER -> "none"]
Max(a, b) == IF a > b THEN a ELSE b

VARIABLES
  sent,      \* the rows, in order: from, to, kind, hop, state (pending, delivered, dropped), and for a report what
             \* its chat had read when it was written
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
  /\ call[sent[i].to] = "open" /\ sent[i].to \in busy \ stopping /\ Awaited(i) /\ sent[i].state = "pending"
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

---- \* The end of a run

\* taskEnded(): whether the report is due now, or another run will come and end.
IsDue(c) ==
  /\ c \in owes
  /\ ReportsTooSoon \/ ({i \in Pending(c) : admits[i] + seen[i] = 0} = {} /\ \A d \in owes : Parent[d] # c)

Report(c) ==
  /\ sent' = Append(sent, Row(c, Parent[c], "report", ReadBy(c)))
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

\* The subagents a stop of P ends: those at work on a task, and those of them.
AtWork == IF "C" \in owes THEN {"C"} \cup ({"G"} \cap owes) ELSE {}

\* closeTask() for each: they owe nothing, their runs are cancelled, and nothing between one and its parent arrives.
\* A subagent that has reported goes on, if the person talks to it, but its report is taken back when it is not read.
Close(ends) ==
  LET closed == IF StopLeavesReports THEN AtWork ELSE AtWork \cup {"C"}
      Between(i) == {sent[i].from, sent[i].to} \in {{c, Parent[c]} : c \in closed}
  IN
  /\ sent' = [i \in Rows |->
       IF sent[i].state = "pending" /\ admits[i] = 0 /\ Between(i) THEN [sent[i] EXCEPT !.state = "dropped"] ELSE sent[i]]
  /\ stopping' = stopping \cup (busy \cap (ends \cup AtWork))
  /\ owes' = owes \ AtWork

\* While P has a run, or only waits for a subagent. One write with the end of its tasks.
Stop ==
  /\ person = "watching" /\ ("P" \in busy \/ "C" \in owes)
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

\* The person stops C, while it has a run or only waits for G. What is between C and G ends, and C's report is written
\* with the end of its run, or here when it has none.
StopChild ==
  LET Between(i) == {sent[i].from, sent[i].to} = {"C", "G"}
      left == [i \in Rows |->
        IF sent[i].state = "pending" /\ admits[i] = 0 /\ Between(i) THEN [sent[i] EXCEPT !.state = "dropped"] ELSE sent[i]]
      isDue == "C" \in owes \ busy /\ {i \in Rows : left[i].to = "C" /\ left[i].state = "pending"} = {}
  IN
  /\ person = "watching" /\ ~cut /\ ("C" \in busy \/ "G" \in owes) /\ "C" \notin stopping
  /\ cut' = TRUE
  /\ stopping' = stopping \cup (busy \cap {"C", "G"})
  /\ IF isDue /\ ~StopTellsNobody
       THEN /\ sent' = Append(left, Row("C", "P", "report", ReadBy("C")))
            /\ admits' = Append(admits, 0) /\ seen' = Append(seen, 0)
            /\ owes' = owes \ {"C", "G"} /\ armed' = armed \cup {"P"}
       ELSE sent' = left /\ owes' = owes \ {"G"} /\ UNCHANGED <<admits, seen, armed>>
  /\ UNCHANGED <<made, busy, spoke, level, unwritten, call, person, halted, crashes>>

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
---- \* something on its way to it. A call runs again when it is a tool that may, and is cut off when it is a script.

Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ armed' = IF ResumeForgets THEN busy ELSE busy \cup {c \in Chats : Pending(c) # {}}
  /\ unwritten' = {}
  /\ \E again \in {"open", "none"} : call' = [c \in Chats |-> IF call[c] = "none" THEN "none" ELSE again]
  /\ UNCHANGED <<sent, admits, seen, made, busy, stopping, spoke, level, owes, person, halted, cut>>

----

\* What the server does by itself, and the agent's last word.
Work ==
  \/ \E i \in Rows : CallReads(i) \/ CallEnds(i) \/ Admit(i) \/ Mark(i)
  \/ \E c \in Chats : End(c) \/ ReportLater(c) \/ EndStopped(c)
  \/ StopLater

Next == Work \/ (\E from, to \in Chats : Send(from, to)) \/ Stop \/ StopChild \/ Write \/ Crash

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

\* What C read counts as answered only by a report written after it.
Answered(i) ==
  \/ sent[i].state = "dropped"
  \/ \E j \in Rows : sent[j].from = sent[i].to /\ sent[j].kind = "report" /\ i \in sent[j].read

Done ==
  /\ busy = {} /\ owes = {} /\ \A c \in Chats : call[c] = "none"
  /\ \A i \in Rows : sent[i].state = "dropped" \/ (sent[i].state = "delivered" /\ seen[i] = 1)
  /\ person = "watching" =>
       /\ \A c \in made \ (IF cut THEN {"P", "G"} ELSE {"P"}) : \A i \in Tasks(c) : Answered(i)
       /\ \A i \in Rows : sent[i].from = "G" /\ sent[i].kind = "report" => Answered(i)

Settles == <>[]Done
====
