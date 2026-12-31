---- MODULE Sandboxes ----
(*
  A model of what the app server knows of a chat's sandboxes, while answers get lost, the server restarts, the provider
  loses a sandbox and the chat is deleted.

  The cast: one chat, with its first sandbox (1) and the two that may replace it (2 and 3), and one subagent, which gets
  a copy of the chat's sandbox (4). The provider has at most one sandbox for each of these numbers (Room.tla). Asked for
  one that is gone, our own server makes none, and a provider in the cloud makes it anew. A call to make one may act long after nobody waits
  for its answer any more.

  Promises:
    OneSandbox    a chat never has two sandboxes that may both be used
    OneLives      in the end only one of them is there
    SetUp         no tool uses a chat's first sandbox, or a copy, before its set-up came to its end
    NotGone       a chat never moves to a sandbox that the provider doesn't have
    NotTaken      while a try for a sandbox goes on, only the provider can lose it, or whoever deletes its chat
    NotWasted     a message to a chat whose sandbox is known to be gone gets another one, and no second set-up
    AllDeleted    in the end nothing is left of a deleted chat

  Code it stands for:
    server/src/sandboxes/provision.ts         make, ensure, admitReplacement
    server/src/sandboxes/lifecycle.ts         isMade, ready, replace, copy
    server/src/sandboxes/store.ts             adoptWorkspace, heldProvisioning, releaseSession
    server/src/sandboxes/sweep.ts             sweepSandboxes
    server/src/sessions/workspace-ready.ts    replaceWorkspace
    server/src/sessions/create.ts             copyFor, begin

  What one step is. Each call to the provider is two: it acts, and its answer comes. What is written between two calls is
  one step, though it may be several transactions: a stop between those loses no more than one before the first. All that
  goes on is in the server's memory (`at work`), so a restart ends it. What survives are the rows, the holds (a sandbox
  was asked for, or isn't set up) and the note of what replaces what.

  Each switch has a .cfg that sets it alone and must fail. AdoptReleases ends the hold with the row and not with the
  set-up, so a restart in between leaves a sandbox that counts as done. HoldsLapse lets the hold of one with a row end
  after a day too. GivesGone hands out a replacement without a look at whether that is gone as well. ForgetsReplacement
  makes another replacement for each message. AdoptsForDeleted gives a sandbox that was made for a deleted chat the row
  of one in use. SweepsYoung takes a sandbox without a row for an orphan at once. SetsUpGone goes on with the set-up of a
  sandbox that is known to be gone.

  Left out: sleep, as one that sleeps is there and nothing about it is lost (at Boat its files can go back: see
  Variables.tla). Waiting for room, and how a second try finds what the first one made (Room.tla). Subagents that share
  the chat's sandbox and move with it in the same transaction. A chat nobody touched for weeks whose next try begins in
  the very seconds in which the sweep deletes what an old try left: it loses an empty sandbox and gets another. A sandbox
  that a provider makes anew though a row names the one before: no row names the new one, so the sweep takes it as an orphan. A
  set-up that ends with a part undone, as when the repository can't be cloned: it counts as ended.

  Run it: bun run verify

  Last confirmed against the code on 2027-01-01. That a creation notes whether a script began the chat changes no step.
  Putting attached files into a parent before it is copied changes no row of a sandbox. Looking at a subagent's model
  before its sandbox is made writes nothing. That a plan has too few starts left for a copy is found inside `copy`,
  after the last one was deleted: a refusal like any other. InstaBox keeps the key of a create whose sandbox is gone, so
  `make` asks once more with another key, which is the provider making it anew. Starting a Boat save early or sharing one
  save across parallel copies in `lifecycle.ts` and `create.ts` changes no sandbox row, hold, creation, or deletion step.
  Sleeping with Effect in provision.ts and removing the vm provider from store.ts and lifecycle.ts change no step.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxCrashes, MaxLost, MaxGone,
  AdoptReleases, HoldsLapse, GivesGone, ForgetsReplacement, AdoptsForDeleted, SweepsYoung, SetsUpGone

VARIABLES
  chat,     \* "live" or "deleted"
  helper,   \* the subagent: "none", "live" or "deleted"
  at,       \* the sandbox that the chat's row names
  row,      \* each sandbox's row: "none", "there", "deleting" or "deleted"
  hold,     \* "no", "yes", or "old" once it is older than a day
  box,      \* what the provider has: "none", "there" or "gone"
  ready,    \* whether its set-up came to its end
  asked,    \* the calls to make one that haven't acted yet
  work,     \* what the server does about it: "nothing", "look", "make", "wait", "set up", "write" or "give back"
  left      \* how often the server may still restart, an answer get lost, and a sandbox go

vars == <<chat, helper, at, row, hold, box, ready, asked, work, left>>

Copy == 4
Own == 1..3
Boxes == Own \cup {Copy}

Init ==
  /\ chat = "live"
  /\ helper = "none"
  /\ at = 1
  /\ row = [b \in Boxes |-> "none"]
  /\ hold = [b \in Boxes |-> IF b = 1 THEN "yes" ELSE "no"]
  /\ box = [b \in Boxes |-> "none"]
  /\ ready = [b \in Boxes |-> FALSE]
  /\ asked = {}
  /\ work = [b \in Boxes |-> "nothing"]
  /\ left = [crashes |-> MaxCrashes, lost |-> MaxLost, gone |-> MaxGone]

IsGone(b) == row[b] \in {"deleting", "deleted"}
Held(b) == hold[b] = "yes" \/ (hold[b] = "old" /\ row[b] # "none" /\ ~HoldsLapse)
IsMade(b) == row[b] # "none" /\ work[b] = "nothing" /\ ((IsGone(b) /\ ~SetsUpGone) \/ ~Held(b))
ChatOf(b) == IF b = Copy THEN helper ELSE chat

(* The server begins to make b, or goes on with it. *)
Begin(b) ==
  /\ hold' = [hold EXCEPT ![b] = IF row[b] = "none" THEN "yes" ELSE @]
  /\ work' = [work EXCEPT ![b] = IF row[b] = "none" THEN "look" ELSE "wait"]

(* Workspaces.made and start: the chat's first sandbox isn't done, and something needs it. *)
MakeFirst ==
  /\ chat = "live" /\ at = 1
  /\ work[1] = "nothing" /\ ~IsMade(1)
  /\ Begin(1)
  /\ UNCHANGED <<chat, helper, at, row, box, ready, asked, left>>

(* Workspaces.recover, after a restart. *)
Recover ==
  /\ chat = "live" /\ hold[1] = "yes" /\ work[1] = "nothing"
  /\ Begin(1)
  /\ UNCHANGED <<chat, helper, at, row, box, ready, asked, left>>

(* What replaces b: the one that was noted for it, or what replaced that if it is gone as well. *)
Replacement(b) ==
  IF ForgetsReplacement THEN {c \in Own : c > b /\ row[c] = "none" /\ work[c] = "nothing" /\ box[c] = "none"}
  ELSE {c \in Own : c > b /\ (\A d \in (b + 1)..(c - 1) : IsGone(d)) /\ (IsGone(c) => GivesGone)}

(* A message finds that the chat's sandbox is gone (Workspaces.ready, then replace). *)
Replace ==
  /\ chat = "live" /\ IsGone(at) /\ IsMade(at)
  /\ \A b \in Own : work[b] = "nothing"
  /\ \E b \in Replacement(at) : Begin(b)
  /\ UNCHANGED <<chat, helper, at, row, box, ready, asked, left>>

(* Provisioner.create: findWorkspace, then createWorkspace. *)
Look(b) ==
  /\ work[b] = "look"
  /\ IF box[b] = "there" THEN work' = [work EXCEPT ![b] = "wait"] /\ UNCHANGED asked
     ELSE work' = [work EXCEPT ![b] = "make"] /\ asked' = asked \cup {b}
  /\ UNCHANGED <<chat, helper, at, row, hold, box, ready, left>>

(* The provider makes it, unless it is there. One that is gone it may make anew. *)
Acts(b) ==
  /\ b \in asked
  /\ asked' = asked \ {b}
  /\ \/ box' = [box EXCEPT ![b] = IF @ = "none" THEN "there" ELSE @]
     \/ box[b] = "gone" /\ row[b] = "none" /\ box' = [box EXCEPT ![b] = "there"]
  /\ UNCHANGED <<chat, helper, at, row, hold, ready, work, left>>

Answer(b) ==
  /\ work[b] = "make" /\ b \notin asked
  /\ IF box[b] = "there" THEN
       /\ work' = [work EXCEPT ![b] = IF b = Copy THEN "set up" ELSE "wait"]
       /\ UNCHANGED <<row, hold>>
     ELSE
       \* It was there for an earlier try, and is gone. A copy never gets a row then.
       /\ work' = [work EXCEPT ![b] = "nothing"]
       /\ row' = IF b = Copy THEN row ELSE [row EXCEPT ![b] = "deleted"]
       /\ hold' = [hold EXCEPT ![b] = "no"]
  /\ UNCHANGED <<chat, helper, at, box, ready, asked, left>>

(* The provider surely made none, as when it has no room. *)
Refused(b) ==
  /\ work[b] \in {"look", "make"} /\ b \notin asked /\ box[b] = "none"
  /\ work' = [work EXCEPT ![b] = "nothing"]
  /\ hold' = [hold EXCEPT ![b] = "no"]
  /\ UNCHANGED <<chat, helper, at, row, box, ready, asked, left>>

(* An answer gets lost, or a call fails. The hold stays, and the next need tries again. *)
Fails(b) ==
  /\ left.lost > 0
  /\ work[b] # "nothing"
  /\ left' = [left EXCEPT !.lost = @ - 1]
  /\ work' = [work EXCEPT ![b] = IF b = Copy /\ @ # "give back" THEN "give back" ELSE "nothing"]
  /\ UNCHANGED <<chat, helper, at, row, hold, box, ready, asked>>

(* It runs, and gets its row (adoptWorkspace). A first one is then set up. A replacement is looked at once more. *)
Adopt(b) ==
  /\ work[b] = "wait" /\ box[b] = "there" /\ row[b] = "none"
  /\ row' = [row EXCEPT ![b] = IF chat = "live" \/ AdoptsForDeleted THEN "there" ELSE "deleting"]
  /\ hold' = [hold EXCEPT ![b] = IF b = 1 /\ ~AdoptReleases THEN @ ELSE "no"]
  /\ work' = [work EXCEPT ![b] = IF b = 1 THEN "set up" ELSE "wait"]
  /\ UNCHANGED <<chat, helper, at, box, ready, asked, left>>

(* A later try goes on with the first one, which has a row (Provisioner.runsAgain). *)
GoesOn ==
  /\ work[1] = "wait" /\ row[1] # "none"
  /\ IF box[1] = "there" /\ ~IsGone(1) THEN work' = [work EXCEPT ![1] = "set up"] /\ UNCHANGED hold
     ELSE work' = [work EXCEPT ![1] = "nothing"] /\ hold' = [hold EXCEPT ![1] = "no"]
  /\ UNCHANGED <<chat, helper, at, row, box, ready, asked, left>>

(* It never came up, and has no row. *)
NotUp(b) ==
  /\ work[b] = "wait" /\ row[b] = "none" /\ box[b] # "there"
  /\ work' = [work EXCEPT ![b] = "nothing"]
  /\ UNCHANGED <<chat, helper, at, row, hold, box, ready, asked, left>>

(* Provisioner.ensure ends, and replaceWorkspace moves the chat, unless the replacement is gone too. *)
Move(b) ==
  /\ b \in Own \ {1}
  /\ work[b] = "wait" /\ row[b] # "none"
  /\ work' = [work EXCEPT ![b] = "nothing"]
  /\ row' = [row EXCEPT ![b] = IF @ = "there" /\ box[b] # "there" THEN "deleted" ELSE @]
  /\ at' = IF chat = "live" /\ (row'[b] = "there" \/ GivesGone) THEN b ELSE at
  /\ UNCHANGED <<chat, helper, hold, box, ready, asked, left>>

SetsUp(b) ==
  /\ work[b] = "set up" /\ box[b] = "there"
  /\ ready' = [ready EXCEPT ![b] = TRUE]
  /\ hold' = [hold EXCEPT ![b] = "no"]
  /\ work' = [work EXCEPT ![b] = IF b = Copy THEN "write" ELSE "nothing"]
  /\ UNCHANGED <<chat, helper, at, row, box, asked, left>>

CannotSetUp(b) ==
  /\ work[b] = "set up" /\ box[b] # "there"
  /\ work' = [work EXCEPT ![b] = IF b = Copy THEN "give back" ELSE "nothing"]
  /\ UNCHANGED <<chat, helper, at, row, hold, box, ready, asked, left>>

(* delegate_task, also when a restart makes the call again: the copy has the same number then (idsOf). *)
AskCopy ==
  /\ chat = "live" /\ helper = "none"
  /\ IsMade(at) /\ row[at] = "there" /\ box[at] = "there"
  /\ work[Copy] = "nothing"
  /\ work' = [work EXCEPT ![Copy] = "make"]
  /\ asked' = asked \cup {Copy}
  /\ UNCHANGED <<chat, helper, at, row, hold, box, ready, left>>

(* writeSubagent: the subagent and its sandbox's row, as one write. Not once the chat is deleted. *)
Write ==
  /\ work[Copy] = "write"
  /\ IF chat = "live" THEN
       /\ helper' = "live"
       /\ row' = [row EXCEPT ![Copy] = "there"]
       /\ work' = [work EXCEPT ![Copy] = "nothing"]
     ELSE work' = [work EXCEPT ![Copy] = "give back"] /\ UNCHANGED <<helper, row>>
  /\ UNCHANGED <<chat, at, hold, box, ready, asked, left>>

(* Workspaces.discard. A copy that is still on its way isn't there to be deleted. *)
GiveBack ==
  /\ work[Copy] = "give back"
  /\ box' = [box EXCEPT ![Copy] = IF @ = "there" THEN "gone" ELSE @]
  /\ work' = [work EXCEPT ![Copy] = "nothing"]
  /\ UNCHANGED <<chat, helper, at, row, hold, ready, asked, left>>

(* The provider loses it, or somebody deletes it there. *)
Goes(b) ==
  /\ left.gone > 0
  /\ box[b] = "there"
  /\ left' = [left EXCEPT !.gone = @ - 1]
  /\ box' = [box EXCEPT ![b] = "gone"]
  /\ UNCHANGED <<chat, helper, at, row, hold, ready, asked, work>>

(* A look at a sandbox that has a row (Workspaces.look). *)
Finds(b) ==
  /\ row[b] = "there" /\ work[b] = "nothing" /\ box[b] = "gone"
  /\ row' = [row EXCEPT ![b] = "deleted"]
  /\ UNCHANGED <<chat, helper, at, hold, box, ready, asked, work, left>>

(* Nothing takes as long as a day. *)
AtRest == asked = {} /\ \A b \in Boxes : work[b] = "nothing"
Aged == [b \in Boxes |-> IF hold[b] = "yes" THEN "old" ELSE hold[b]]

DayPasses ==
  /\ AtRest
  /\ hold' = Aged
  /\ UNCHANGED <<chat, helper, at, row, box, ready, asked, work, left>>

(* The sweep claims one that nobody has used for weeks. *)
Unused(b) ==
  /\ left.gone > 0
  /\ AtRest
  /\ row[b] = "there"
  /\ left' = [left EXCEPT !.gone = @ - 1]
  /\ row' = [row EXCEPT ![b] = "deleting"]
  /\ hold' = Aged
  /\ UNCHANGED <<chat, helper, at, box, ready, asked, work>>

SweepDeletes(b) ==
  /\ row[b] = "deleting" /\ box[b] = "there"
  /\ box' = [box EXCEPT ![b] = "gone"]
  /\ UNCHANGED <<chat, helper, at, row, hold, ready, asked, work, left>>

SweepNotes(b) ==
  /\ row[b] = "deleting" /\ box[b] # "there"
  /\ row' = [row EXCEPT ![b] = "deleted"]
  /\ UNCHANGED <<chat, helper, at, hold, box, ready, asked, work, left>>

(* A try for it goes on, or may go on by itself after a restart. *)
Tried(b) == hold[b] = "yes" \/ work[b] # "nothing" \/ b \in asked

(* sweepOrphans: no row names it, and it is weeks old, which no try is. *)
Orphan(b) ==
  /\ row[b] = "none" /\ box[b] = "there"
  /\ SweepsYoung \/ ~Tried(b)
  /\ box' = [box EXCEPT ![b] = "gone"]
  /\ UNCHANGED <<chat, helper, at, row, hold, ready, asked, work, left>>

(* releaseSession *)
DeleteChat ==
  /\ chat = "live"
  /\ chat' = "deleted"
  /\ row' = [b \in Boxes |-> IF b \in Own /\ row[b] = "there" THEN "deleting" ELSE row[b]]
  /\ UNCHANGED <<helper, at, hold, box, ready, asked, work, left>>

DeleteHelper ==
  /\ helper = "live"
  /\ helper' = "deleted"
  /\ row' = [row EXCEPT ![Copy] = IF @ = "there" THEN "deleting" ELSE @]
  /\ UNCHANGED <<chat, at, hold, box, ready, asked, work, left>>

Restart ==
  /\ left.crashes > 0
  /\ left' = [left EXCEPT !.crashes = @ - 1]
  /\ work' = [b \in Boxes |-> "nothing"]
  /\ UNCHANGED <<chat, helper, at, row, hold, box, ready, asked>>

(* What the server or the provider does by itself. *)
Works(b) ==
  \/ Look(b) \/ Acts(b) \/ Answer(b) \/ Adopt(b) \/ NotUp(b) \/ Move(b) \/ SetsUp(b) \/ CannotSetUp(b)
  \/ SweepDeletes(b) \/ SweepNotes(b) \/ Orphan(b)
  \/ (b = 1 /\ GoesOn) \/ (b = Copy /\ (Write \/ GiveBack))

Next ==
  \/ MakeFirst \/ Recover \/ Replace \/ AskCopy \/ DayPasses \/ DeleteChat \/ DeleteHelper \/ Restart
  \/ \E b \in Boxes : Works(b) \/ Refused(b) \/ Fails(b) \/ Goes(b) \/ Finds(b) \/ Unused(b)

Spec == Init /\ [][Next]_vars /\ WF_vars(DayPasses) /\ \A b \in Boxes : WF_vars(Works(b))

TypeOK ==
  /\ chat \in {"live", "deleted"} /\ helper \in {"none", "live", "deleted"} /\ at \in Own
  /\ row \in [Boxes -> {"none", "there", "deleting", "deleted"}]
  /\ hold \in [Boxes -> {"no", "yes", "old"}]
  /\ box \in [Boxes -> {"none", "there", "gone"}]
  /\ work \in [Boxes -> {"nothing", "look", "make", "wait", "set up", "write", "give back"}]
  /\ row[Copy] # "none" <=> helper # "none"

There(b) == box[b] = "there"
OneSandbox == Cardinality({b \in Own : row[b] = "there"}) <= 1
OneLives == <>[](Cardinality({b \in Own : There(b)}) <= 1)
SetUp == \A b \in {1, Copy} : IsMade(b) /\ row[b] = "there" /\ There(b) => ready[b]
NotGone == [][at' # at => There(at')]_vars
NotTaken == [][\A b \in Boxes :
  There(b) /\ ~There(b)' /\ left' = left /\ ~IsGone(b) => work[b] \in {"nothing", "give back"} /\ hold[b] # "yes"]_vars
NotWasted == [][MakeFirst => ~IsGone(1)]_vars
AllDeleted == <>[](/\ chat = "deleted" => \A b \in Own : ~There(b)
                   /\ helper = "deleted" => ~There(Copy))
====
