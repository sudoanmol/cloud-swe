---- MODULE Wakes ----
(*
  A model of a command that takes long: its call hands it over and returns, the agent may end its turn, and is
  woken when the command ends.

  The cast: one chat, which is a subagent and owes its parent a report, one command, and the person. The agent runs
  the command, and may then read its output, stop it, or end its turn. The person may send a message into the run,
  may stop the chat, also while it only waits, and may write to it once more. The
  command may hang.

  Promises:
    StartsOnce   the command is started once, whatever restarts
    HeardOnce    the agent hears of the end once: as the result of the call that ran it or read it, or as a message
    StopHolds    a chat the person stopped does not run again until they write to it
    StopsIt      a command that is to stop does stop, also one that hangs
    ReportKnows  the report to the parent is written after the agent heard of the end it was promised
    SteerRead    a message sent into the run is read, also while a call waits for a command that hangs
    Settles      the agent hears of an end it was promised, unless someone stopped the command or the agent was told
                 that it isn't woken for it again, and the report is written, also when the command hangs

  Code it stands for:
    server/src/commands/run.ts           runCommand: the wait
    server/src/commands/background.ts    handOver, awaitEnd, move, requestStop
    server/src/commands/background-requests.ts  carryOutStops
    server/src/commands/wakes.ts         withWake, readBy, heard, forget, dismissCommands
    server/src/commands/reconciler.ts    the job that looks at commands that owe a wake
    server/src/harness/runner.ts         the writes that end a run
    server/src/harness/threads.ts        arriving, take, unwake, taskEnded
    server/src/sessions/cancellation.ts  a stop
    server/src/sessions/registry.ts      start: which chats go on after a restart

  What one step is. The server is one process and SQLite answers it synchronously, so each write transaction is one
  step, and nothing else happens inside it. The server can stop between any two. What was saved survives that.

  A message is read when it is taken in, as in Delegation.tla, which has the order of deliveries. One that is taken in
  and waits for the agent's next step counts as still on its way: a call that shows the end takes it back from there
  as well (unwake).

  A run ends in one way here, whether the agent is done, the model fails or gives no answer. After each the chat is
  woken and can be stopped alike.

  Each switch has a .cfg that sets it alone and must fail. HandoverApart saves the background command first and closes
  the call's own record in a write of its own. HandoverForgets removes the call's record. EndApart marks the command
  ended and writes the message after it. ReadLeavesMessage returns the end from a call and leaves a message that is on
  its way. TellsWhileRead takes that message in while such a call is open. StopLeavesWake stops the run alone.
  ReportsTooSoon doesn't look at the wake. ResumeForgets starts the job only for a chat with a run after a restart.
  WaitIgnoresSteer lets a call wait on after a message from the person. GiveUpForgets ends a run whose model gives no
  answer without a look at the report. ReadDropsWake takes a promised wake back when a call reads that the command
  still runs. ResumeForgetsStop leaves a command alone after a restart that was to stop before it. LetGoInSilence
  stops watching a command without a word to the agent. ReadDropsLast has a call that reads that the command still runs
  take back that word too.

  Left out: silence and a deleted sandbox, which are ends like any other for the chat that finds them. One found by
  another chat in the same sandbox wakes this one too (sessions/workspace-ready.ts, shared-sandbox.test.ts); how a command is stopped (Commands.tla); a
  rewind, which takes the wake back as a stop does; `bash` with `background`, whose command begins where a handed over one is
  after the handover; and the requests that keep the model's cache while the chat waits (runner.ts, #warmWhileWaiting),
  which read whether it is to be woken, write nothing but their cost, and end before a run starts.

  Run it: bun run verify

  Last confirmed against the code on 2027-01-01. The files that a stop gives back change no step. Where a sandbox keeps the records of its commands, and
  how a subagent's sandbox is made, change no step. A settled chat takes its message in once it is unsettled.
  A stop by the chat's parent takes back all that is here, as one by the person does, and leaves only what they wrote.
  Neither logging that a prompt cache was lost, nor the effort of a summary, nor starting a copy's save early in
  runner.ts or reading uncommitted files beside a copy in registry.ts changes a step. Routing timeout signals
  through one helper, taking a command check's time from the same clock as its timers, and making the time that a command
  gets past its limit a setting change no step.
*)
EXTENDS Naturals

CONSTANTS
  MaxCrashes,
  HandoverApart, HandoverForgets, EndApart, ReadLeavesMessage, TellsWhileRead, StopLeavesWake, ReportsTooSoon,
  ResumeForgets, WaitIgnoresSteer, GiveUpForgets, ReadDropsWake, ResumeForgetsStop,
  LetGoInSilence, ReadDropsLast

VARIABLES
  proc,      \* the process: never, running, done
  starts,    \* how many times it was started
  record,    \* the call's own record of it: none, open, handed, ended
  back,      \* the background command: none, open, ended
  owed,      \* the agent is to be woken
  promised,  \* it was told so
  message,   \* the message on its way: none, still (it runs after half an hour), last (so does it when it is let go), end
  untold,    \* EndApart: the end is marked and its message not written, in memory
  busy,      \* the chat has a run
  call,      \* its open call: none, bash, read, ended (read, with the end in memory)
  job,       \* the job that looks at the command is on, in memory
  heard,     \* how many times the agent heard of the end
  dropped,   \* somebody stopped the command, so no end is due
  stopping,  \* a saved cancellation covers the run
  person,    \* watching, stopped, wrote
  report,    \* owed, written
  early,     \* the report was written while the agent was still to hear
  reminded, crashes,
  steer,     \* a message the person sends into the run: none, sent, read
  hangs,     \* the command never ends by itself
  asked,     \* it is to stop, which is saved with whatever asked for it
  sending    \* the stop is on its way to the sandbox, in memory

vars == <<proc, starts, record, back, owed, promised, message, untold, busy, call, job, heard, dropped, stopping,
          person, report, early, reminded, crashes, steer, hangs, asked, sending>>

Init ==
  /\ proc = "never" /\ starts = 0 /\ record = "none" /\ back = "none"
  /\ owed = FALSE /\ promised = FALSE /\ message = "none" /\ untold = FALSE
  /\ busy = TRUE /\ call = "none" /\ job = FALSE /\ heard = 0 /\ dropped = FALSE
  /\ stopping = FALSE /\ person = "watching" /\ report = "owed" /\ early = FALSE
  /\ reminded = FALSE /\ crashes = 0
  /\ steer = "none" /\ hangs \in BOOLEAN /\ asked = FALSE /\ sending = FALSE

Awake == busy /\ ~stopping

\* Whatever is to stop: marked as part of the write that asks for it, then sent.
AskStop(is) == asked' = (asked \/ is) /\ sending' = (sending \/ is)

---- \* The call that runs it

\* The record and the dispatch: Commands.tla has what lies between. A call that comes again finds the record.
Run ==
  /\ Awake /\ record = "none" /\ call \in {"none", "bash"} /\ (call = "none" => starts = 0 /\ steer # "sent")
  /\ call' = "bash" /\ record' = "open"
  /\ starts' = starts + 1 /\ proc' = "running"
  /\ UNCHANGED <<back, owed, promised, message, untold, busy, job, heard, dropped, stopping, person, report, early,
                 reminded, crashes, steer, hangs, asked, sending>>

ProcEnds ==
  /\ proc = "running" /\ ~hangs
  /\ proc' = "done"
  /\ UNCHANGED <<starts, record, back, owed, promised, message, untold, busy, call, job, heard, dropped, stopping,
                 person, report, early, reminded, crashes, steer, hangs, asked, sending>>

\* The supervisor stops it, which Commands.tla has.
SendStop ==
  /\ sending
  /\ sending' = FALSE /\ proc' = "done"
  /\ UNCHANGED <<starts, record, back, owed, promised, message, untold, busy, call, job, heard, dropped, stopping,
                 person, report, early, reminded, crashes, steer, hangs, asked>>

\* It ended while the call waited.
CallSeesEnd ==
  /\ Awake /\ call = "bash" /\ record = "open" /\ proc = "done"
  /\ record' = "ended"
  /\ UNCHANGED <<proc, starts, back, owed, promised, message, untold, busy, call, job, heard, dropped, stopping,
                 person, report, early, reminded, crashes, steer, hangs, asked, sending>>

\* It has waited long enough: one write.
HandOver ==
  /\ Awake /\ call = "bash" /\ record = "open" /\ back = "none"
  /\ record' = IF HandoverForgets THEN "none" ELSE IF HandoverApart THEN "open" ELSE "handed"
  /\ back' = "open"
  /\ owed' = TRUE /\ promised' = TRUE /\ job' = TRUE
  /\ call' = IF HandoverForgets THEN "handed" ELSE call
  /\ UNCHANGED <<proc, starts, message, untold, busy, heard, dropped, stopping, person, report, early, reminded,
                 crashes, steer, hangs, asked, sending>>

HandOverLater ==
  /\ HandoverApart /\ Awake /\ call = "bash" /\ record = "open" /\ back # "none"
  /\ record' = "handed"
  /\ UNCHANGED <<proc, starts, back, owed, promised, message, untold, busy, call, job, heard, dropped, stopping,
                 person, report, early, reminded, crashes, steer, hangs, asked, sending>>

\* The result is saved: how it ended, or that it goes on.
CallReturns ==
  /\ Awake
  /\ \/ call = "bash" /\ record = "ended" /\ heard' = heard + 1
     \/ call = "bash" /\ record = "handed" /\ UNCHANGED heard
     \/ call = "handed" /\ UNCHANGED heard
  /\ call' = "none"
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, busy, job, dropped, stopping, person,
                 report, early, reminded, crashes, steer, hangs, asked, sending>>

---- \* The background command

\* move(): whoever looks finds that it ended. The message is part of that write.
Look ==
  /\ job /\ owed /\ back = "open" /\ proc = "done"
  /\ back' = "ended" /\ owed' = FALSE
  /\ IF EndApart THEN untold' = TRUE /\ UNCHANGED message ELSE message' = "end" /\ UNCHANGED untold
  /\ UNCHANGED <<proc, starts, record, promised, busy, call, job, heard, dropped, stopping, person, report, early,
                 reminded, crashes, steer, hangs, asked, sending>>

Tell ==
  /\ untold
  /\ untold' = FALSE /\ message' = "end"
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, busy, call, job, heard, dropped, stopping, person,
                 report, early, reminded, crashes, steer, hangs, asked, sending>>

\* Half an hour has passed. Once stands for any number.
Remind ==
  /\ job /\ owed /\ back = "open" /\ ~reminded
  /\ reminded' = TRUE /\ message' = "still"
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, untold, busy, call, job, heard, dropped, stopping,
                 person, report, early, crashes, steer, hangs, asked, sending>>

\* It was reminded often enough, and the command has run for a day: nobody looks at it any more. The agent is told, so
\* that a run ends and the report is written.
LetGo ==
  /\ job /\ owed /\ back = "open" /\ reminded
  /\ owed' = FALSE /\ message' = IF LetGoInSilence THEN "none" ELSE "last"
  /\ UNCHANGED <<proc, starts, record, back, promised, untold, busy, call, job, heard, dropped, stopping, person, report, early,
                 reminded, crashes, steer, hangs, asked, sending>>

\* bash_output. Reading an end again later is the agent's own wish.
Read ==
  /\ Awake /\ call = "none" /\ steer # "sent" /\ back # "none" /\ heard = 0 /\ ~dropped
  /\ call' = "read"
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, busy, job, heard, dropped, stopping,
                 person, report, early, reminded, crashes, steer, hangs, asked, sending>>

\* It finds the end, in the write that takes the wake back ...
ReadsEnd ==
  /\ Awake /\ call = "read" /\ (proc = "done" \/ back = "ended")
  /\ call' = "ended" /\ back' = "ended" /\ owed' = FALSE /\ untold' = FALSE
  /\ message' = IF ReadLeavesMessage THEN message ELSE "none"
  /\ UNCHANGED <<proc, starts, record, promised, busy, job, heard, dropped, stopping, person, report, early,
                 reminded, crashes, steer, hangs, asked, sending>>

\* ... and its result is saved.
ReadReturns ==
  /\ Awake /\ call = "ended"
  /\ call' = "none" /\ heard' = heard + 1
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, busy, job, dropped, stopping, person,
                 report, early, reminded, crashes, steer, hangs, asked, sending>>

\* It still runs, which the agent now knows. It doesn't know that it was let go meanwhile.
ReadsOn ==
  /\ Awake /\ call = "read" /\ back = "open"
  /\ call' = "none" /\ owed' = (owed /\ ~ReadDropsWake)
  /\ message' = IF message = "last" /\ ~ReadDropsLast THEN message ELSE "none"
  /\ UNCHANGED <<proc, starts, record, back, promised, untold, busy, job, heard, dropped, stopping, person,
                 report, early, reminded, crashes, steer, hangs, asked, sending>>

\* bash_stop. Again changes nothing.
AgentStops ==
  /\ Awake /\ call = "none" /\ steer # "sent" /\ back = "open" /\ heard = 0 /\ ~asked
  /\ owed' = FALSE /\ message' = "none" /\ dropped' = TRUE /\ AskStop(TRUE)
  /\ UNCHANGED <<proc, starts, record, back, promised, untold, busy, call, job, heard, stopping, person, report,
                 early, reminded, crashes, steer, hangs>>

---- \* The chat

\* The message is taken in, into the run or as a new one. Not while a call is open that reads the output.
Admit ==
  /\ message # "none" /\ ~stopping
  /\ call \in {"read", "ended"} => TellsWhileRead
  /\ message' = "none" /\ busy' = TRUE
  /\ heard' = IF message = "end" THEN heard + 1 ELSE heard
  /\ promised' = (promised /\ message # "last")
  /\ UNCHANGED <<proc, starts, record, back, owed, untold, call, job, dropped, stopping, person, report,
                 early, reminded, crashes, steer, hangs, asked, sending>>

Writes(told) ==
  /\ report' = "written"
  /\ early' = (~told /\ promised /\ ~dropped /\ heard = 0)

End ==
  /\ Awake /\ call = "none" /\ steer # "sent"
  /\ busy' = FALSE
  /\ \/ /\ report = "owed" /\ (ReportsTooSoon \/ (message = "none" /\ ~owed /\ ~untold))
        /\ Writes(FALSE)
     \/ /\ GiveUpForgets \/ report = "written" \/ ~(ReportsTooSoon \/ (message = "none" /\ ~owed /\ ~untold))
        /\ UNCHANGED <<report, early>>
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, call, job, heard, dropped, stopping,
                 person, reminded, crashes, steer, hangs, asked, sending>>

\* What a stop takes back: every wake, and what was handed over is to stop. It also cuts off a call that was about to
\* tell of the end.
Dismiss ==
  /\ owed' = FALSE /\ message' = "none" /\ untold' = FALSE /\ dropped' = TRUE
  /\ AskStop(back = "open" /\ proc = "running")

\* One write: the run is cancelled, no wake comes, and what was handed over is to stop. With no run there is none
\* whose end would write the report.
Stop ==
  /\ person = "watching" /\ (busy \/ owed \/ message # "none")
  /\ person' = "stopped" /\ stopping' = busy
  /\ IF StopLeavesWake THEN UNCHANGED <<owed, message, untold, dropped, asked, sending>> ELSE Dismiss
  /\ IF busy \/ report = "written" THEN UNCHANGED <<report, early>> ELSE Writes(TRUE)
  /\ steer' = "none" \* It goes back to where it was written.
  /\ UNCHANGED <<proc, starts, record, back, promised, busy, call, job, heard, reminded, crashes, hangs>>

EndStopped ==
  /\ stopping
  /\ stopping' = FALSE /\ busy' = FALSE /\ call' = "none"
  /\ IF report = "written" THEN UNCHANGED <<report, early>> ELSE Writes(TRUE)
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, job, heard, dropped, person, reminded,
                 crashes, steer, hangs, asked, sending>>

\* A message sent while the agent works. It is read before the agent's next step, so not while a
\* call is open.
Steer ==
  /\ person = "watching" /\ Awake /\ steer = "none"
  /\ steer' = "sent"
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, busy, call, job, heard, dropped, stopping,
                 person, report, early, reminded, crashes, hangs, asked, sending>>

ReadSteer ==
  /\ Awake /\ steer = "sent" /\ call = "none"
  /\ steer' = "read"
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, busy, call, job, heard, dropped, stopping,
                 person, report, early, reminded, crashes, hangs, asked, sending>>

Write ==
  /\ person = "stopped" /\ ~busy
  /\ person' = "wrote" /\ busy' = TRUE
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, untold, call, job, heard, dropped, stopping,
                 report, early, reminded, crashes, steer, hangs, asked, sending>>

\* What was in memory is gone. A call that is open runs again.
Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ untold' = FALSE
  /\ job' = IF ResumeForgets THEN busy ELSE owed
  /\ sending' = (asked /\ proc = "running" /\ ~ResumeForgetsStop)
  /\ call' = CASE call = "ended" -> "read" [] call = "handed" -> "bash" [] OTHER -> call
  /\ UNCHANGED <<proc, starts, record, back, owed, promised, message, busy, heard, dropped, stopping, person, report,
                 early, reminded, steer, hangs, asked>>

----

Work ==
  \/ ProcEnds \/ CallSeesEnd \/ HandOverLater \/ CallReturns \/ Look \/ Tell \/ ReadsEnd \/ ReadReturns
  \/ Admit \/ End \/ EndStopped \/ SendStop
  \* A call that a restart cut off runs again.
  \/ (call = "bash" /\ Run)
  \* A call that waits for the command returns early for a message.
  \/ (steer = "sent" /\ ~WaitIgnoresSteer /\ (HandOver \/ ReadsOn))
  \/ ReadSteer

Next == Work \/ Run \/ HandOver \/ Remind \/ LetGo \/ Read \/ ReadsOn \/ AgentStops \/ Stop \/ Steer \/ Write \/ Crash

\* Work goes on while there is any. What the agent and the person choose need not happen. Time passes: a call returns
\* from a command that hangs, and the command is let go. A message of the person's must not need that time. An agent
\* that can end its turn does so some day.
Fairness ==
  /\ WF_vars(Work)
  /\ WF_vars(hangs /\ steer # "sent" /\ HandOver) /\ WF_vars(hangs /\ steer # "sent" /\ ReadsOn)
  /\ WF_vars(hangs /\ Remind) /\ WF_vars(hangs /\ LetGo)
  /\ SF_vars(End)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ proc \in {"never", "running", "done"} /\ record \in {"none", "open", "handed", "ended"}
  /\ back \in {"none", "open", "ended"} /\ message \in {"none", "still", "last", "end"}
  /\ call \in {"none", "bash", "handed", "read", "ended"} /\ person \in {"watching", "stopped", "wrote"}

StartsOnce == starts <= 1
HeardOnce == heard <= 1
StopHolds == person = "stopped" => (~busy \/ stopping)
ReportKnows == ~early

Settles == <>[](~busy /\ message = "none" /\ report = "written" /\ (promised /\ ~dropped => heard = 1))

StopsIt == <>[](asked => proc = "done")

SteerRead == steer = "sent" ~> steer # "sent"
====
