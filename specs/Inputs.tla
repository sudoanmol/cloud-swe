---- MODULE Inputs ----
(*
  A model of how input reaches the agent while a run is busy, and how a cancel takes it back.

  The cast: a run that is already working, which may end in a failure; U, a message the user
  queues behind it; A, the user's answer to a question the agent asked, which the server
  delivers as a message of its own; and one cancel, of the run or of one waiting input.

  Promises:
    AdmitOnce         an operation is taken in at most once, whatever is retried
    TruthfulRunState  the session reads running only while there is a run that will take its waiting
                      inputs; never while they wait behind a run that failed
    AnswerReaches     an answer the user gave ends up in front of the agent, as a message or as
                      the notice a cancel leaves behind, whether or not anyone cancels again, or
                      waits in plain view behind a run that failed
    TextKept          text the user queued is either seen by the agent or handed back to the editor,
                      unless the user was told the cancel is unconfirmed and left it there, or it
                      waits in plain view behind a run that failed
    RestoredUnseen    text handed back to the editor never reached the agent
    Unstuck           the session does not stay unable to take messages

  Code it stands for:
    server/src/sessions/messages.ts      admitMessage, refusal
    server/src/sessions/cancellation.ts  admitCancellation, executeCancellation
    server/src/sessions/run-state.ts     runState
    server/src/harness/inputs.ts         place, placeSteers, placeNext, settle
    server/src/harness/runner.ts         the end of an answer, a failure and a cancelled run
    server/src/harness/follow-ups.ts     deliver, deliverAll (the delivery job)

  What one step is. The server is one process and SQLite answers it synchronously, so each write
  transaction is one step, and nothing else happens inside it. The server can stop between any two.
  What was saved survives that, a power cut included: see CommitLost in Commands.tla. An answer to
  a request can be lost with it, and then the client has not heard.

  TextKept needs a client to retry, with the same operation ID, a cancel it got no answer to
  (protocol/README.md, "Admission and recovery rules"). ClientForgetsCancel lets a client break
  that, which the app must never do. A cancel that was answered "unconfirmed" is different: trying
  again is the user's choice, so no promise but TextKept may lean on it.

  Each switch has a .cfg that sets it alone and must fail. NoticeAfterStop keeps a withdrawn answer
  only once the commands are confirmed stopped, so a cancel that cannot confirm it loses the
  answer. QueuedReadsRunning reports the oldest waiting input as the running one, so an input behind
  a failed run reads running for good and the failure never shows. PlacedApart ends a run and
  starts the next in two writes, so a server that stops in between leaves the inputs waiting for
  nothing.

  Left out: rewind, compaction, attachments, the queue limit and more than one of each input. Modes
  are left out too: A joins a run at its next step and U at its final answer, and here either may
  join at any time.

  Run it: bun run verify

  Last confirmed against the code on 2027-01-01. A message takes its attached files over in the write that admits it, and
  one that is handed back has them still. The runner reads what to do from the database before
  each step, and ends a run whose cancellation is saved before anything else, also after a restart. A
  summary is a step of the run before its next request, whatever its effort, so it adds no order of its own.
  What another chat sends is taken in like A, and a cancel of a run stops its subagents in the same write: both are in
  Delegation.tla.
  Asking for the last request again, to keep its prompt cache while a command runs, changes no input.
  Neither does logging a run's start and end or a lost prompt cache, nor preparing a copy's save early while streaming
  and releasing it when calls end or stop, nor a call that waits for the edits asked for
  before it: one that is stopped meanwhile never begins. The answer to a question unsettles the chat in
  the write that saves it.
  A stop by the chat's parent is left out: it withdraws nothing of the person's, and the end of the run starts what waits.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxCrashes,          \* server restarts allowed in one behaviour
  MaxFails,            \* times the cancel's command interruption may fail to confirm
  ClientForgetsCancel, \* the client stops retrying a cancel it never got an answer to
  NoticeAfterStop,     \* the cancel keeps a withdrawn answer only once the commands stopped
  QueuedReadsRunning,  \* with no run, a waiting input reads running
  PlacedApart          \* a run's end and the start of the next are two writes

Msgs == {"U", "A"}

VARIABLES
  status,     \* the input's row: none, queued, running, done, cancelled
  seen,       \* the input was placed in the transcript, in front of the agent
  admits,     \* how many times it was taken in
  sender,     \* the client that sends U: start, sent, done
  busy,       \* the earlier run's own input is still running
  placing,    \* PlacedApart: a run has ended, and the next has yet to be started
  answered,   \* the user answered the question
  delivered,  \* the answer's record is marked delivered
  cancel,     \* the stored cancellation: none, prepared, accepted
  scope,      \* what it covers: inputs, and "R" for the earlier run
  restored,   \* the inputs among them still queued then: the ones it withdraws
  step,       \* where its execution is: idle, stop, interrupt, accept
  canceller,  \* the client that cancels: start, sent, told (unconfirmed), done, gaveUp
  command,    \* a command of the cancelled run may still be going on
  notice,     \* the withdrawn answer was written into the conversation as a notice
  editor,     \* U's text was handed back to the client's editor
  failedRun,  \* the last run failed, and none started since
  crashes, fails

vars == <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored, step,
          canceller, command, notice, editor, failedRun, crashes, fails>>

Running == {m \in Msgs : status[m] = "running"}
Queued == {m \in Msgs : status[m] = "queued"}
Run == busy \/ Running # {}

\* A saved cancellation covers the run, which the runner has yet to end.
Cancelling == cancel = "prepared" /\ ((busy /\ "R" \in scope) \/ Running \cap scope # {})

\* refusal(): session_settling. A repeated operation ID is answered before it.
Refused == Cancelling \/ command

Stalled == ~Run /\ ~placing /\ Queued # {}
ReadsRunning == Run \/ (QueuedReadsRunning /\ Queued # {})

\* The session shows m waiting behind the failed run: the person decides what comes next.
WaitsVisibly(m) == failedRun /\ ~Run /\ ~ReadsRunning /\ status[m] = "queued"

\* placeNext(): a new run takes what waits.
Placed(rows) == [m \in Msgs |-> IF rows[m] = "queued" THEN "running" ELSE rows[m]]
SeenIn(rows) == [m \in Msgs |-> seen[m] \/ rows[m] = "running"]

Init ==
  /\ status = [m \in Msgs |-> "none"] /\ seen = [m \in Msgs |-> FALSE] /\ admits = [m \in Msgs |-> 0]
  /\ sender = "start" /\ busy = TRUE /\ placing = FALSE /\ answered = FALSE /\ delivered = FALSE
  /\ cancel = "none" /\ scope = {} /\ restored = {} /\ step = "idle" /\ canceller = "start"
  /\ command = FALSE /\ notice = FALSE /\ editor = FALSE /\ failedRun = FALSE /\ crashes = 0 /\ fails = 0

---- \* The people

Send ==
  /\ sender = "start"
  /\ sender' = "sent"
  /\ UNCHANGED <<status, seen, admits, busy, placing, answered, delivered, cancel, scope, restored, step,
                 canceller, command, notice, editor, failedRun, crashes, fails>>

\* decide(): the decision is saved, and the delivery job is armed.
Answer ==
  /\ ~answered
  /\ answered' = TRUE
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, delivered, cancel, scope, restored, step,
                 canceller, command, notice, editor, failedRun, crashes, fails>>

\* The first cancel, or another try after one that was answered "unconfirmed". Nothing makes them.
PressCancel ==
  /\ (canceller = "start" /\ (Run \/ Queued # {})) \/ canceller = "told"
  /\ canceller' = "sent"
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored,
                 step, command, notice, editor, failedRun, crashes, fails>>

CancellerGivesUp ==
  /\ ClientForgetsCancel
  /\ canceller = "sent"
  /\ canceller' = "gaveUp"
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored,
                 step, command, notice, editor, failedRun, crashes, fails>>

---- \* admitMessage()

Wanted(m) == IF m = "U" THEN sender = "sent" ELSE answered /\ ~delivered

\* Whoever sent m hears that it was taken in, or the server stops first and they ask again.
Told(m) ==
  \E heard \in BOOLEAN :
    /\ sender' = IF m = "U" /\ heard THEN "done" ELSE sender
    /\ delivered' = (delivered \/ (m = "A" /\ heard))

Admit(m) ==
  /\ Wanted(m) /\ status[m] = "none" /\ ~Refused
  /\ LET added == [status EXCEPT ![m] = "queued"]
         rows == IF Run THEN added ELSE Placed(added)
     IN status' = rows /\ seen' = SeenIn(rows) /\ failedRun' = (failedRun /\ Run)
  /\ admits' = [admits EXCEPT ![m] = @ + 1]
  /\ Told(m)
  /\ UNCHANGED <<busy, placing, answered, cancel, scope, restored, step, canceller, command, notice, editor,
                 crashes, fails>>

\* repeatedMessage(): the receipt again, and nothing else.
AdmitRepeat(m) ==
  /\ Wanted(m) /\ status[m] # "none"
  /\ Told(m)
  /\ UNCHANGED <<status, seen, admits, busy, placing, answered, cancel, scope, restored, step, canceller,
                 command, notice, editor, failedRun, crashes, fails>>

---- \* The runner

\* The run takes a waiting input: a steer at its next step.
Join(m) ==
  /\ Run /\ ~Cancelling /\ status[m] = "queued"
  /\ status' = [status EXCEPT ![m] = "running"]
  /\ seen' = [seen EXCEPT ![m] = TRUE]
  /\ UNCHANGED <<admits, sender, busy, placing, answered, delivered, cancel, scope, restored, step, canceller,
                 command, notice, editor, failedRun, crashes, fails>>

Settled(end) == [m \in Msgs |-> IF status[m] = "running" THEN end ELSE status[m]]

\* A final answer ends the run and starts the next with what waits, as one write.
RunAnswers ==
  /\ Run /\ ~Cancelling
  /\ LET rows == IF PlacedApart THEN Settled("done") ELSE Placed(Settled("done"))
     IN status' = rows /\ seen' = SeenIn(rows)
  /\ busy' = FALSE
  /\ placing' = PlacedApart
  /\ failedRun' = FALSE
  /\ UNCHANGED <<admits, sender, answered, delivered, cancel, scope, restored, step, canceller, command, notice,
                 editor, crashes, fails>>

PlaceLater ==
  /\ placing
  /\ placing' = FALSE
  /\ status' = Placed(status) /\ seen' = SeenIn(Placed(status))
  /\ UNCHANGED <<admits, sender, busy, answered, delivered, cancel, scope, restored, step, canceller, command,
                 notice, editor, failedRun, crashes, fails>>

\* A model error ends the run, and what waits behind it stays. A failure, so it has no fairness. Only
\* the earlier run fails here.
RunFails ==
  /\ busy /\ ~Cancelling
  /\ status' = Settled("done")
  /\ busy' = FALSE
  /\ failedRun' = TRUE
  /\ UNCHANGED <<seen, admits, sender, placing, answered, delivered, cancel, scope, restored, step, canceller,
                 command, notice, editor, crashes, fails>>

\* The runner, stopped by the cancel or started again after a restart, ends the run a saved cancellation covers.
\* A command the run started may still be going on.
EndCancelled ==
  /\ Cancelling /\ step \in {"idle", "stop"}
  /\ status' = Settled("cancelled")
  /\ busy' = FALSE
  /\ command' = TRUE
  /\ step' = IF step = "stop" THEN "interrupt" ELSE step
  /\ UNCHANGED <<seen, admits, sender, placing, answered, delivered, cancel, scope, restored, canceller, notice,
                 editor, failedRun, crashes, fails>>

---- \* admitCancellation(), one write, and then executeCancellation()

Withdraw(covered) ==
  /\ cancel' = "prepared"
  /\ scope' = covered
  /\ restored' = covered \cap Queued
  /\ status' = [m \in Msgs |-> IF m \in covered \cap Queued THEN "cancelled" ELSE status[m]]
  /\ notice' = (notice \/ (~NoticeAfterStop /\ "A" \in covered \cap Queued))
  /\ step' = "stop"

\* A cancel that names the run covers it and everything behind it. With no run to stop, the client is answered
\* run_not_active: a run that failed is over, and the inputs waiting behind it stay where they are.
CancelRun ==
  /\ canceller = "sent" /\ cancel = "none"
  /\ IF Run
       THEN Withdraw((IF busy THEN {"R"} ELSE {}) \cup Running \cup Queued) /\ UNCHANGED canceller
       ELSE canceller' = "done" /\ UNCHANGED <<status, cancel, scope, restored, notice, step>>
  /\ UNCHANGED <<seen, admits, sender, busy, placing, answered, delivered, command, editor, failedRun, crashes,
                 fails>>

\* A cancel that names a waiting input withdraws it alone, and the run goes on. Which one the person names is
\* their choice, so it has no fairness.
CancelQueued(m) ==
  /\ canceller = "sent" /\ cancel = "none" /\ status[m] = "queued"
  /\ Withdraw({m})
  /\ UNCHANGED <<seen, admits, sender, busy, placing, answered, delivered, canceller, command, editor, failedRun,
                 crashes, fails>>

\* A retry of a cancellation that did not finish executes it again.
CancelRetry ==
  /\ canceller = "sent" /\ cancel = "prepared" /\ step = "idle"
  /\ step' = "stop"
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored,
                 canceller, command, notice, editor, failedRun, crashes, fails>>

\* There is no run of the cancellation's to stop, or no more.
CancelStopped ==
  /\ step = "stop" /\ ~Cancelling
  /\ step' = "interrupt"
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored,
                 canceller, command, notice, editor, failedRun, crashes, fails>>

\* interruptCommands() confirms that the run's commands stopped.
CancelInterrupted ==
  /\ step = "interrupt"
  /\ command' = FALSE
  /\ notice' = (notice \/ "A" \in restored)
  /\ step' = "accept"
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored,
                 canceller, editor, failedRun, crashes, fails>>

\* ... or cannot: the client is told cancel_unconfirmed, and the cancellation stays prepared.
CancelUnconfirmed ==
  /\ step = "interrupt" /\ command /\ fails < MaxFails
  /\ step' = "idle"
  /\ canceller' = IF canceller = "sent" THEN "told" ELSE canceller
  /\ fails' = fails + 1
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored,
                 command, notice, editor, failedRun, crashes>>

\* The cancellation is accepted, and its receipt hands the withdrawn text back, if the client still listens.
CancelAccept ==
  /\ step = "accept" \/ (step = "idle" /\ canceller = "sent" /\ cancel = "accepted")
  /\ cancel' = "accepted"
  /\ step' = "idle"
  /\ \E heard \in BOOLEAN :
       /\ canceller' = IF canceller = "sent" /\ heard THEN "done" ELSE canceller
       /\ editor' = (editor \/ (canceller = "sent" /\ heard /\ "U" \in restored))
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, scope, restored, command,
                 notice, failedRun, crashes, fails>>

\* The reconciler stops the commands nobody waits for, also after a restart.
Reconcile ==
  /\ command /\ step = "idle"
  /\ command' = FALSE
  /\ UNCHANGED <<status, seen, admits, sender, busy, placing, answered, delivered, cancel, scope, restored, step,
                 canceller, notice, editor, failedRun, crashes, fails>>

---- \* The server restarts: what was in memory is gone. At its start it goes on with every session that
---- \* has a run, an open command or an outcome to deliver.

Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ step' = "idle" /\ placing' = FALSE
  /\ UNCHANGED <<status, seen, admits, sender, busy, answered, delivered, cancel, scope, restored, canceller,
                 command, notice, editor, failedRun, fails>>

----

Next ==
  \/ Send \/ Answer \/ PressCancel \/ CancellerGivesUp
  \/ \E m \in Msgs : Admit(m) \/ AdmitRepeat(m) \/ Join(m) \/ CancelQueued(m)
  \/ RunAnswers \/ PlaceLater \/ RunFails \/ EndCancelled
  \/ CancelRun \/ CancelRetry \/ CancelStopped \/ CancelInterrupted \/ CancelUnconfirmed \/ CancelAccept
  \/ Reconcile \/ Crash

\* Everything that is not a failure or a person changing their mind keeps happening, and an answer that is asked for
\* again and again is heard at last.
Fairness ==
  /\ \A m \in Msgs : SF_vars(Admit(m)) /\ SF_vars(AdmitRepeat(m) /\ (sender' # sender \/ delivered' # delivered))
  /\ WF_vars(Send) /\ WF_vars(RunAnswers) /\ WF_vars(PlaceLater) /\ WF_vars(EndCancelled) /\ WF_vars(Reconcile)
  /\ SF_vars(CancelRun) /\ SF_vars(CancelRetry) /\ WF_vars(CancelStopped) /\ WF_vars(CancelInterrupted)
  /\ WF_vars(CancelAccept) /\ SF_vars(CancelAccept /\ canceller' # canceller)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ status \in [Msgs -> {"none", "queued", "running", "done", "cancelled"}]
  /\ seen \in [Msgs -> BOOLEAN] /\ admits \in [Msgs -> 0..2]
  /\ sender \in {"start", "sent", "done"} /\ canceller \in {"start", "sent", "told", "done", "gaveUp"}
  /\ busy \in BOOLEAN /\ placing \in BOOLEAN /\ answered \in BOOLEAN /\ delivered \in BOOLEAN
  /\ cancel \in {"none", "prepared", "accepted"} /\ step \in {"idle", "stop", "interrupt", "accept"}
  /\ scope \subseteq Msgs \cup {"R"} /\ restored \subseteq scope \cap Msgs
  /\ command \in BOOLEAN /\ notice \in BOOLEAN /\ editor \in BOOLEAN /\ failedRun \in BOOLEAN
  /\ crashes \in 0..MaxCrashes /\ fails \in 0..MaxFails

AdmitOnce == \A m \in Msgs : admits[m] <= 1

TruthfulRunState == ReadsRunning => ~Stalled

RestoredUnseen == editor => ~seen["U"]

AnswerReaches == answered ~> (seen["A"] \/ notice \/ WaitsVisibly("A"))

TextKept == (status["U"] # "none") ~> (seen["U"] \/ editor \/ canceller = "told" \/ WaitsVisibly("U"))

Unstuck == []<>(~Refused)
====
