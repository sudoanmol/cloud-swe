---- MODULE Inputs ----
(*
  A model of how input reaches the agent while a run is busy, and how a cancel takes it back.

  The cast: a run that is already working, which may end in a failure; U, a message the user
  queues behind it; A, the user's answer to a question the agent asked, which the server
  delivers as a message of its own; and one cancel, of the run or of one waiting input.

  Promises:
    SubmitOnce        an operation is handed to Pi at most once, whatever is retried
    ReceiptIsTrue     a message's receipt says accepted only when Pi holds the message
    TruthfulRunState  the session reads running only while Pi has a run that will take its waiting
                      inputs; never while they wait behind a run that failed
    AnswerReaches     an answer the user gave ends up in front of the agent, as a message or as
                      the notice a cancel leaves behind, whether or not anyone cancels again, or
                      waits in plain view behind a run that failed
    TextKept          text the user queued is either seen by the agent or handed back to the editor,
                      unless the user was told the cancel is unconfirmed and left it there, or it
                      waits in plain view behind a run that failed
    Unstuck           the session does not stay unable to take messages

  Code it stands for:
    server/src/sessions/messages.ts      submitMessage, messageState, admissionRefusal
    server/src/sessions/cancellation.ts  admitCancellation, executeCancellation
    server/src/follow-ups.ts             send, deliverAll (the delivery job)
    server/src/sessions/thread.ts        admit, cancel, deliverFollowUp and the admission gate
    server/src/thread-store.ts           the stored intents

  What one step is. Admission runs under the Thread's gate, so nothing else is admitted until
  it ends, but the Thread can still restart in the middle. Pi is modelled only by what this code
  relies on: an input is queued, then placed in front of the agent, then done, and it can be
  aborted until it is done. A run that fails with a model error settles the inputs it placed and
  leaves the ones queued behind it waiting (Pi's default `afterFailedRun: 'keep'`): nothing places
  them until the next input is admitted, which places them with it. Only the earlier run fails here.

  The last four promises need a client to retry, with the same operation ID, a request it got
  no answer to (protocol/README.md, "Admission and recovery rules"). ClientForgetsMessage and
  ClientForgetsCancel each let one client break that, and each has a .cfg that must fail: they
  are what the app must never do. A cancel that was answered "unconfirmed" is different: trying
  again is the user's choice, so no promise but TextKept may lean on it.

  NoticeAfterStop is the order the code had until 2026-11-30: the withdrawn answer was written
  only after the commands were confirmed stopped, so a cancel that could not confirm it lost
  the answer. RestoredUnseen is a wish the code does not grant. Both are .cfg files that must fail.

  QueuedReadsRunning is the projection the code had until 2026-12-14: with nothing placed, the
  oldest waiting input was reported as the running one, so an input stranded behind a failed run
  read running for good, the failure never showed, and a `reject` message was refused as busy. It
  is a .cfg that must fail.

  Left out: rewind, compaction, attachments, the queue limit, more than one of each input, and
  a model change. A cancel of a waiting input that Pi places before the cancel reaches it aborts
  that input's whole run in the code; here it aborts the input alone. Modes are left out too: U and A are never refused as busy (A is a steer). So is
  the way out of a message refused on a retry: a stored intent that Pi refuses as busy (a `reject`
  message), whose upload is gone, or whose conversation has no usable model is withdrawn or
  refused, and the client sends it again as a new message. A notice write admitted behind a
  failed run would also place the waiting inputs, as an input does. A retry is matched by its
  operation and request alone (since 2026-12-02): until then submitMessage also compared the model
  saved with the message to the session's current one, so a PATCH of the model between a message
  and its retry made the retry a conflict, breaking the promise that retrying the same request
  finds its receipt. This model has no model step and could not see that; messages.test.ts
  replays it.

  Run it: bun run verify

  Last confirmed against the code on 2026-12-20: replaced `currentMessage` pointer with `unresolvedMessage`
  (cleared on acceptMessage and withdrawMessage), matching `Uncertain` here directly; split RunState `uncertain`
  with `cause: 'admission' | 'command'` so admitCancellation checks `cause === 'command'` instead of probing
  Pi; and replaced `MessageOperation.system` with structured `followUp`. No step, order or guard in this model
  changed. Earlier (2026-12-15): a cancel names a run ID, and admitCancellation finds its target
  among the pending inputs. A target Pi placed, or the earlier run, takes every pending input with it (CancelAdmit); a
  waiting target is withdrawn alone (CancelQueued, cancellationScope); a run that failed is no target, so its cancel
  is refused as run_not_active and the inputs behind it stay. Until this date CancelAdmit froze every pending input
  whenever any was pending, which let a cancel take the inputs waiting behind a failed run. A refused message's images
  go back among the unsent uploads on any attempt, outside this model. Earlier (2026-12-14): messageState reads Pi's
  run (LiveDoc.run) with its retry, and with nothing placed reports a waiting input as running only while that run
  exists, else the run that ended (ReadsRunning); with no current-message pointer it still reports that ended run.
  RunFails models a failed run's queued inputs, which ended-run.test.ts replays. Admission refuses an operation ID a
  cancel or rewind took before waking the sandbox, which is the same refusal earlier. Earlier (2026-12-12): the
  title, the steer mark and the ended run read or write only fields no guard here reads.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxCrashes,           \* Thread restarts allowed in one behaviour
  MaxFails,             \* times the cancel's command interruption may fail to confirm
  ClientForgetsMessage, \* the client stops retrying a message it never got a receipt for
  ClientForgetsCancel,  \* the client stops retrying a cancel it never got an answer to
  NoticeAfterStop,      \* the cancel writes a withdrawn answer only once the commands stopped
  QueuedReadsRunning    \* with nothing placed, a waiting input reads running whether or not a run exists

Msgs == {"U", "A"}

VARIABLES
  intent,     \* the Thread's stored intent per message: none, prepared, accepted
  pi,         \* Pi's own record of the input: none, queued, placed, done, aborted
  seen,       \* the agent has had the input in front of it
  submits,    \* how many times the input was handed to Pi
  gate,       \* whose admission holds the gate: free, U, A
  phase,      \* how far that admission got: none, prepared, submitted
  sender,     \* the client that sends U: start, sent, done, gaveUp
  busy,       \* the earlier run is still working
  answered,   \* the user answered the question
  delivered,  \* the answer's record is marked delivered
  admitted,   \* the delivery got its admission back and has yet to mark the record
  cancel,     \* the stored cancellation: none, prepared, accepted
  scope,      \* what it froze at admission: inputs, and "R" when it stops the run
  restored,   \* the inputs among them still queued then: the ones it withdraws
  step,       \* where its execution is: idle, abort, note, interrupt, accept
  canceller,  \* the client that cancels: start, sent, told (unconfirmed), done, gaveUp
  notice,     \* the withdrawn answer was written into the conversation as a notice
  editor,     \* U's text was handed back to the client's editor
  failedRun,  \* Pi's last run failed, and no input was admitted since
  crashes, fails

vars == <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
          cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

Pending(m) == pi[m] \in {"queued", "placed"}
Active == busy \/ \E m \in Msgs : Pending(m)

\* A run a cancel can stop: the earlier one, or one that placed an input.
Stoppable == busy \/ \E m \in Msgs : pi[m] = "placed"

\* messageState(): a stored intent Pi does not hold, with nobody admitting it right now.
Uncertain == \E m \in Msgs : intent[m] = "prepared" /\ pi[m] = "none" /\ gate # m

\* messageState(): a cancellation that has not finished with the run it froze.
Cancelling == cancel = "prepared" /\ (("R" \in scope /\ busy) \/ \E m \in scope \cap Msgs : pi[m] = "placed")

\* admissionRefusal(): session_settling. It runs only for a new message, so it never refuses a retry
\* of a stored intent (the refusals a retry can still meet are under Left out).
Refused(m) == intent[m] = "none" /\ (Uncertain \/ Cancelling)

\* Pi's LiveDoc.run: the earlier run, a run with a placed input, or one Pi starts for a queued
\* input in the commit that admits it or that ends the run before it. None after a failed run.
LiveRun == busy \/ (\E m \in Msgs : pi[m] = "placed") \/ (~failedRun /\ \E m \in Msgs : pi[m] = "queued")

\* Inputs wait behind a run that failed, and nothing will place them until the next input.
Stalled == failedRun /\ \E m \in Msgs : pi[m] = "queued"

\* messageState(): running (or retrying, or cancelling) rather than the run that ended.
ReadsRunning == LiveRun \/ (QueuedReadsRunning /\ \E m \in Msgs : pi[m] = "queued")

\* The session shows m waiting behind the failed run: the person decides what comes next.
WaitsVisibly(m) == Stalled /\ ~ReadsRunning /\ pi[m] = "queued"

Init ==
  /\ intent = [m \in Msgs |-> "none"] /\ pi = [m \in Msgs |-> "none"]
  /\ seen = [m \in Msgs |-> FALSE] /\ submits = [m \in Msgs |-> 0]
  /\ gate = "free" /\ phase = "none" /\ sender = "start" /\ busy = TRUE
  /\ answered = FALSE /\ delivered = FALSE /\ admitted = FALSE
  /\ cancel = "none" /\ scope = {} /\ restored = {} /\ step = "idle" /\ canceller = "start"
  /\ notice = FALSE /\ editor = FALSE /\ crashes = 0 /\ fails = 0 /\ failedRun = FALSE

---- \* The people

Send ==
  /\ sender = "start"
  /\ sender' = "sent"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

SenderGivesUp ==
  /\ ClientForgetsMessage
  /\ sender = "sent"
  /\ sender' = "gaveUp"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

\* answerQuestion(): the decision is saved, and the delivery job is armed before it.
Answer ==
  /\ ~answered
  /\ answered' = TRUE
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

PressCancel ==
  /\ canceller = "start"
  /\ Active
  /\ canceller' = "sent"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, notice, editor, crashes, fails, failedRun>>

\* The user was told the cancel is unconfirmed and presses it again. Nothing makes them.
PressAgain ==
  /\ canceller = "told"
  /\ canceller' = "sent"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, notice, editor, crashes, fails, failedRun>>

CancellerGivesUp ==
  /\ ClientForgetsCancel
  /\ canceller = "sent"
  /\ canceller' = "gaveUp"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, notice, editor, crashes, fails, failedRun>>

---- \* submitMessage(), under the gate

Wanted(m) == IF m = "U" THEN sender = "sent" ELSE answered /\ ~delivered /\ ~admitted

\* The request is told it was admitted. If the client gave up and another request recovered it,
\* the client stays gaveUp.
Told(m) ==
  /\ sender' = IF m = "U" /\ sender = "sent" THEN "done" ELSE sender
  /\ admitted' = IF m = "A" /\ answered /\ ~delivered THEN TRUE ELSE admitted

\* resolveUnresolvedMessage(): when another request arrives while an earlier intent is still
\* prepared and Pi never got it, the server finishes handing the earlier intent to Pi first. The code
\* runs it on every admission, retries and the server's deliveries included; here only a new
\* message triggers it, and the retry of the intent itself finishes it through AdmitSubmit.
AdmitRecover(other, m) ==
  /\ gate = "free" /\ Wanted(other) /\ intent[other] = "none"
  /\ m # other /\ intent[m] = "prepared" /\ pi[m] = "none"
  /\ gate' = m
  /\ phase' = "prepared"
  /\ UNCHANGED <<intent, pi, seen, submits, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

\* A retry of an input Pi already holds gets its receipt and nothing else.
AdmitRetry(m) ==
  /\ gate = "free" /\ Wanted(m)
  /\ intent[m] = "accepted" \/ pi[m] # "none"
  /\ intent' = [intent EXCEPT ![m] = "accepted"]
  /\ Told(m)
  /\ UNCHANGED <<pi, seen, submits, gate, phase, busy, answered, delivered,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

\* admitMessage(): the intent is stored first.
AdmitPrepare(m) ==
  /\ gate = "free" /\ Wanted(m)
  /\ intent[m] # "accepted" /\ pi[m] = "none"
  /\ ~Refused(m)
  /\ intent' = [intent EXCEPT ![m] = "prepared"]
  /\ gate' = m
  /\ phase' = "prepared"
  /\ UNCHANGED <<pi, seen, submits, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

\* harness.submit(). An input admitted while no run exists runs a boundary that places the inputs
\* waiting behind a failed run along with it.
AdmitSubmit(m) ==
  /\ gate = m /\ phase = "prepared"
  /\ pi' = [pi EXCEPT ![m] = "queued"]
  /\ submits' = [submits EXCEPT ![m] = @ + 1]
  /\ phase' = "submitted"
  /\ failedRun' = FALSE
  /\ UNCHANGED <<intent, seen, gate, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails>>

\* acceptMessage()
AdmitAccept(m) ==
  /\ gate = m /\ phase = "submitted"
  /\ intent' = [intent EXCEPT ![m] = "accepted"]
  /\ gate' = "free"
  /\ phase' = "none"
  /\ Told(m)
  /\ UNCHANGED <<pi, seen, submits, busy, answered, delivered,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

\* follow-ups.ts send(): the record is marked once the message was admitted.
MarkDelivered ==
  /\ admitted
  /\ delivered' = TRUE
  /\ admitted' = FALSE
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

---- \* Pi

\* A run places a queued input at a boundary; none does while they wait behind a failed run.
Place(m) ==
  /\ pi[m] = "queued"
  /\ ~failedRun
  /\ pi' = [pi EXCEPT ![m] = "placed"]
  /\ seen' = [seen EXCEPT ![m] = TRUE]
  /\ UNCHANGED <<intent, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

Finish(m) ==
  /\ pi[m] = "placed"
  /\ pi' = [pi EXCEPT ![m] = "done"]
  /\ UNCHANGED <<intent, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

RunEnds ==
  /\ busy
  /\ busy' = FALSE
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

\* A model error ends the run: the inputs it placed are settled (unanswered, shown here as done),
\* and the ones queued behind it stay queued. A failure, so it has no fairness.
RunFails ==
  /\ busy
  /\ busy' = FALSE
  /\ failedRun' = TRUE
  /\ pi' = [m \in Msgs |-> IF pi[m] = "placed" THEN "done" ELSE pi[m]]
  /\ UNCHANGED <<intent, seen, submits, gate, phase, sender, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails>>

---- \* admitCancellation() under the gate, then executeCancellation() outside it

\* A cancel that names the run. With a run to stop, the scope is frozen: the run and every pending
\* input. With none, the client is answered run_not_active: a run that failed is over, and the
\* inputs waiting behind it stay where they are.
CancelAdmit ==
  /\ gate = "free" /\ canceller = "sent" /\ cancel = "none"
  /\ IF Stoppable
       THEN /\ cancel' = "prepared"
            /\ scope' = {"R"} \cup {m \in Msgs : Pending(m)}
            /\ restored' = {m \in Msgs : pi[m] = "queued"}
            /\ step' = "abort"
            /\ UNCHANGED canceller
       ELSE /\ canceller' = "done"
            /\ UNCHANGED <<cancel, scope, restored, step>>
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 notice, editor, crashes, fails, failedRun>>

\* A cancel that names a waiting input instead (cancellationScope): it is withdrawn alone, and the
\* run, if there is one, goes on. This is also what a cancel does in the moment before Pi places the
\* first input of a new run, when the session shows that input's run. Which one the person names is
\* their choice, so it has no fairness.
CancelQueued(m) ==
  /\ gate = "free" /\ canceller = "sent" /\ cancel = "none"
  /\ pi[m] = "queued"
  /\ cancel' = "prepared"
  /\ scope' = {m}
  /\ restored' = {m}
  /\ step' = "abort"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 canceller, notice, editor, crashes, fails, failedRun>>

\* A retry of a cancellation that did not finish executes it again.
CancelRetry ==
  /\ gate = "free" /\ canceller = "sent" /\ cancel = "prepared" /\ step = "idle"
  /\ step' = "abort"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, canceller, notice, editor, crashes, fails, failedRun>>

\* abortInput(): a queued input is withdrawn, a placed one is aborted with its task.
CancelAbort(m) ==
  /\ step = "abort" /\ m \in scope /\ Pending(m)
  /\ pi' = [pi EXCEPT ![m] = "aborted"]
  /\ UNCHANGED <<intent, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, step, canceller, notice, editor, crashes, fails, failedRun>>

CancelAborted ==
  /\ step = "abort" /\ \A m \in scope \cap Msgs : ~Pending(m)
  /\ busy' = (busy /\ "R" \notin scope)
  /\ step' = IF NoticeAfterStop THEN "interrupt" ELSE "note"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, answered, delivered, admitted,
                 cancel, scope, restored, canceller, notice, editor, crashes, fails, failedRun>>

\* The withdrawn answer is kept in the conversation as a notice.
CancelNoted ==
  /\ step = "note"
  /\ notice' = (notice \/ "A" \in restored)
  /\ step' = IF NoticeAfterStop THEN "accept" ELSE "interrupt"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, canceller, editor, crashes, fails, failedRun>>

\* interruptCommands() confirms the run's remote commands stopped.
CancelInterrupted ==
  /\ step = "interrupt"
  /\ step' = IF NoticeAfterStop THEN "note" ELSE "accept"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, canceller, notice, editor, crashes, fails, failedRun>>

\* ... or cannot: the client is told cancel_unconfirmed, and the cancellation stays prepared.
CancelUnconfirmed ==
  /\ step = "interrupt" /\ fails < MaxFails
  /\ step' = "idle"
  /\ canceller' = "told"
  /\ fails' = fails + 1
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 cancel, scope, restored, notice, editor, crashes, failedRun>>

\* The cancellation is accepted, and its receipt hands the queued text back.
CancelAccept ==
  /\ step = "accept"
  /\ editor' = (editor \/ "U" \in restored)
  /\ cancel' = "accepted"
  /\ step' = "idle"
  /\ canceller' = "done"
  /\ UNCHANGED <<intent, pi, seen, submits, gate, phase, sender, busy, answered, delivered, admitted,
                 scope, restored, notice, crashes, fails, failedRun>>

---- \* The Thread restarts: what was in memory is gone.

Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ gate' = "free" /\ phase' = "none" /\ step' = "idle" /\ admitted' = FALSE
  /\ UNCHANGED <<intent, pi, seen, submits, sender, busy, answered, delivered,
                 cancel, scope, restored, canceller, notice, editor, fails, failedRun>>

----

Next ==
  \/ Send \/ SenderGivesUp \/ Answer \/ PressCancel \/ PressAgain \/ CancellerGivesUp
  \/ \E m \in Msgs : AdmitRetry(m) \/ AdmitPrepare(m) \/ AdmitSubmit(m) \/ AdmitAccept(m)
  \/ \E other \in Msgs : \E m \in Msgs : AdmitRecover(other, m)
  \/ MarkDelivered
  \/ \E m \in Msgs : Place(m) \/ Finish(m)
  \/ RunEnds \/ RunFails
  \/ CancelAdmit \/ CancelRetry \/ (\E m \in Msgs : CancelQueued(m) \/ CancelAbort(m)) \/ CancelAborted
  \/ CancelNoted \/ CancelInterrupted \/ CancelUnconfirmed \/ CancelAccept
  \/ Crash

\* Everything that is not a failure or a person changing their mind keeps happening.
Fairness ==
  /\ \A m \in Msgs :
       /\ SF_vars(AdmitRetry(m)) /\ SF_vars(AdmitPrepare(m))
       /\ WF_vars(AdmitSubmit(m)) /\ WF_vars(AdmitAccept(m))
       /\ WF_vars(Place(m)) /\ WF_vars(Finish(m)) /\ WF_vars(CancelAbort(m))
  /\ \A other \in Msgs : \A m \in Msgs : WF_vars(AdmitRecover(other, m))
  /\ WF_vars(Send) /\ WF_vars(MarkDelivered) /\ WF_vars(RunEnds)
  /\ SF_vars(CancelAdmit) /\ SF_vars(CancelRetry)
  /\ WF_vars(CancelAborted) /\ WF_vars(CancelNoted) /\ WF_vars(CancelInterrupted) /\ WF_vars(CancelAccept)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ intent \in [Msgs -> {"none", "prepared", "accepted"}]
  /\ pi \in [Msgs -> {"none", "queued", "placed", "done", "aborted"}]
  /\ seen \in [Msgs -> BOOLEAN] /\ submits \in [Msgs -> 0..2]
  /\ gate \in {"free"} \cup Msgs /\ phase \in {"none", "prepared", "submitted"}
  /\ sender \in {"start", "sent", "done", "gaveUp"}
  /\ canceller \in {"start", "sent", "told", "done", "gaveUp"}
  /\ busy \in BOOLEAN /\ answered \in BOOLEAN /\ delivered \in BOOLEAN /\ admitted \in BOOLEAN
  /\ cancel \in {"none", "prepared", "accepted"}
  /\ scope \subseteq Msgs \cup {"R"} /\ restored \subseteq scope \cap Msgs
  /\ step \in {"idle", "abort", "note", "interrupt", "accept"}
  /\ notice \in BOOLEAN /\ editor \in BOOLEAN
  /\ crashes \in 0..MaxCrashes /\ fails \in 0..MaxFails /\ failedRun \in BOOLEAN

SubmitOnce == \A m \in Msgs : submits[m] <= 1

ReceiptIsTrue == \A m \in Msgs : intent[m] = "accepted" => pi[m] # "none"

TruthfulRunState == ReadsRunning => ~Stalled

AnswerReaches == answered ~> (seen["A"] \/ notice \/ WaitsVisibly("A"))

TextKept == (intent["U"] # "none") ~> (seen["U"] \/ editor \/ canceller = "told" \/ WaitsVisibly("U"))

Unstuck == <>[](~Uncertain)

\* Not granted: text handed back to the editor may already have reached the agent.
RestoredUnseen == editor => ~seen["U"]
====
