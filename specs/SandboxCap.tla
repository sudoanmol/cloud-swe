---- MODULE SandboxCap ----
(*
  A model of the MAX_SANDBOXES cap.

  Promise: E2B never runs more than Max of this server's sandboxes at once. Our own sandbox server and Boat
  decide themselves: their sandboxes are never counted (runningCount), so none of them is a box here.

  Code it stands for:
    server/src/sessions/create.ts      the admission of a session's sandbox
    server/src/sandboxes/provision.ts  a replacement's admission, provisioning, the provisioning marker
    server/src/sandboxes/lifecycle.ts  inspect, resume, keep-alive, client activity
    server/src/sandboxes/sweep.ts      the delete sweep
    server/src/sandboxes/store.ts      runningCount (what the cap counts), changeWorkspace, adoptWorkspace

  What one step is. The server is one process, and SQLite answers it synchronously, so nothing else
  runs in the code between two provider calls: that code is one step here. A provider call is always
  two: the provider acts, then the server hears about it. Anything may happen in between, a restart
  of the server included (Restart), which forgets every call in flight and keeps every row.

  Left out:
    - Time. "Idle for 7 days" and "a marker a day old" are steps that may happen whenever their
      other conditions hold.
    - A replacement sandbox. It is admitted like a creation, so a spare box stands for it.
    - A create that lands after the next attempt looked for it (SANDBOX_LANDING_MS and E2B's late list),
      making a second sandbox for one creation. The orphan sweep deletes it.
    - The orphan sweep, the 15 s state cache, and an inspect that fails (it writes nothing).
    - A session's deletion, which hands its sandbox to the sweep whatever is in flight. A resume or a
      create under way at that moment may land, and the sandbox then runs uncounted until the sweep that
      follows deletes it.
    - The provider's `starting` state. inspect() writes it as running with no cap check, and wake()
      skips claim() for it; here it is live = running, which a resume reads the same way.

  The first five switches each bring back a bug this model found and the code has since fixed. LateRequests and RenewResumes are guesses about the provider that the cap
  depends on; the E2B live test checks that setTimeout leaves a paused sandbox paused.
  SandboxCallResumes is true of E2B and not fixed: there the cap can still be passed by one for
  each sandbox that pauses under a run's own call, under an app read of background output that
  found it running a moment before, or between client activity's wake and its read. Each switch
  has a .cfg that sets it alone, which `bun run verify` expects to fail, so the check is known to bite.

  Run it: bun run verify
  SandboxCap.cfg takes about half a minute with two boxes (12 million states). Three boxes with
  Max = 2 take far longer; run them by hand.

  Last confirmed against the code on 2026-12-25. Workspaces.sleep(), after a subagent's commits were taken, is an
  AutoStop that the server asks for, and then an inspect. A copy is made only at our own server and at Boat, which have limits of their own, so it is no box. The lines that chats wait in,
  and the starts kept at Boat, only make an ask later or not at all. A message only looks at its sandbox (InspectRead); the
  first tool that needs it is what resumes it. A keep-alive tick of a run resumes a box stored stopped only
  while a tool call waits for a command in it, or one is to wake the agent, which is fewer steps than here. ResumeApply checks the cap for a resume that read the
  box stopped only when its entry is stored stopped, as takeSlot() does. RenewSend also covers a
  run's final keep-alive tick, which can still find the box paused since it looked.
  Provisioning is Provisioner.provision(): the intent and its marker are written in the admission's
  transaction, then come holdSlot(), the provider's create and adoptWorkspace(). A session's first sandbox
  is made in the background, and a subagent's is admitted the same way. A message, a tool call, an app read, a repeated creation or the server's next
  start tries again, which is Admit after a refusal and RetryLost after a lost answer, both through
  holdSlot(). While the row is absent a message takes no other slot and a keep-alive tick does nothing.
  A stored `deleting` is `deleted` here: neither counts, and neither comes back.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Boxes,                 \* sandboxes, one per session
  Max,                   \* MAX_SANDBOXES
  KeepAliveUncapped,     \* bug: a keep-alive tick resumes a sandbox the server saw stop, with no cap check
  SweptResumeGoesOn,     \* bug: a resume goes to the provider though the sweep claimed its entry meanwhile
  ExpiredMarkerTrusted,  \* bug: a retry skips the cap check because of a marker too old to count
  StaleInspectWrites,    \* bug: an inspect writes `stopped` though a resume overlapped it
  ResumeCountsUnchecked, \* bug: a resume that read `running` counts a stopped entry again with no cap check
  LateRequests,          \* guess: a resume the server gave up on may still land at the provider
  SandboxCallResumes,    \* E2B: a run's or an app read's call resumes its paused sandbox, unasked
  RenewResumes           \* guess: a deadline renew resumes a paused sandbox, as connecting does

VARIABLES
  live,    \* the provider's truth: none, running, stopped (paused), deleted
  stored,  \* the sandbox's row: absent, running, stopped, deleted (or deleting)
  marker,  \* the provisioning marker: none, held, expired (the key is there but no longer counts)
  create,  \* where a creation is: idle, calling, landed, lost, done
  resume,  \* where a resume is: idle, inspect, read, room, roomRunning, await, failInspect, failRead
  rsnap,   \* the entry state the resume started from
  rseen,   \* what the resume's inspect read at the provider
  req,     \* the resume request at the provider: none, flying, ok, expired
  keep,    \* an active keep-alive tick: idle, flying, ok, expired
  probe,   \* an inspect from a state read or a full cap: idle, read
  psnap,   \* the entry state that inspect started from
  pseen,   \* what it read at the provider
  sweep,   \* the delete sweep on this box: idle, deleting
  renew    \* client activity's deadline renew: idle, flying

vars == <<live, stored, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep, renew>>

\* runningCount(): entries stored as running, plus markers younger than a day.
CountedIn(st, b) == st[b] = "running" \/ marker[b] = "held"

\* atCapacity(db, env, except)
FullIn(st, except) == Cardinality({b \in Boxes \ except : CountedIn(st, b)}) >= Max
Full(except) == FullIn(stored, except)

\* changeWorkspace(): a deleted entry never comes back.
Put(st, b, s) == IF st[b] = "deleted" THEN st ELSE [st EXCEPT ![b] = s]

\* takeSlot(): a stopped entry gave its slot up, so it counts again only while the cap has room.
NoSlot(st, b) == st[b] = "stopped" /\ FullIn(st, {b}) /\ ~ResumeCountsUnchecked
TakeSlot(st, b) == IF NoSlot(st, b) THEN st ELSE Put(st, b, "running")

\* While a resume is waking a sandbox, state() answers "starting" and a full cap skips it.
Waking(b) == resume[b] \in {"room", "await", "failInspect", "failRead"}

\* resumeAtProvider(): a provider resume is in flight, from wake() or from a keep-alive tick.
Open(b) == resume[b] = "await" \/ keep[b] # "idle"

\* A flight started or ended while an inspect held `stopped`: inspect() will not write it.
Overlapped(v) == IF v = "stopped" /\ ~StaleInspectWrites THEN "stoppedStale" ELSE v
TouchProbe(b) == [pseen EXCEPT ![b] = IF probe[b] = "read" THEN Overlapped(@) ELSE @]
TouchResume(b) == [rseen EXCEPT ![b] = IF resume[b] \in {"read", "failRead"} THEN Overlapped(@) ELSE @]

\* What inspect() returns, and whether it writes it.
Live(v) == IF v = "stoppedStale" THEN "stopped" ELSE v
Writes(v, b) == v # "stoppedStale" /\ (StaleInspectWrites \/ v # "stopped" \/ ~Open(b))

Init ==
  /\ live = [b \in Boxes |-> "none"]
  /\ stored = [b \in Boxes |-> "absent"]
  /\ marker = [b \in Boxes |-> "none"]
  /\ create = [b \in Boxes |-> "idle"]
  /\ resume = [b \in Boxes |-> "idle"]
  /\ rsnap = [b \in Boxes |-> "absent"]
  /\ rseen = [b \in Boxes |-> "none"]
  /\ req = [b \in Boxes |-> "none"]
  /\ keep = [b \in Boxes |-> "idle"]
  /\ probe = [b \in Boxes |-> "idle"]
  /\ psnap = [b \in Boxes |-> "absent"]
  /\ pseen = [b \in Boxes |-> "none"]
  /\ sweep = [b \in Boxes |-> "idle"]
  /\ renew = [b \in Boxes |-> "idle"]

---- \* Creation: create.ts and provision.ts

\* admitCreation() writes the intent and its marker together; provision() re-checks after a refusal.
Admit(b) ==
  /\ create[b] = "idle"
  /\ ~Full({})
  /\ marker' = [marker EXCEPT ![b] = "held"]
  /\ create' = [create EXCEPT ![b] = "calling"]
  /\ UNCHANGED <<renew, live, stored, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* The provider makes the sandbox.
CreateLands(b) ==
  /\ create[b] = "calling"
  /\ live' = [live EXCEPT ![b] = "running"]
  /\ create' = [create EXCEPT ![b] = "landed"]
  /\ UNCHANGED <<renew, stored, marker, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* adoptWorkspace(): the entry replaces the marker in one transaction.
CreateOk(b) ==
  /\ create[b] = "landed"
  /\ stored' = [stored EXCEPT ![b] = "running"]
  /\ marker' = [marker EXCEPT ![b] = "none"]
  /\ create' = [create EXCEPT ![b] = "done"]
  /\ UNCHANGED <<renew, live, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* A definite refusal made nothing: releaseProvisioning().
CreateRefused(b) ==
  /\ create[b] = "calling"
  /\ marker' = [marker EXCEPT ![b] = "none"]
  /\ create' = [create EXCEPT ![b] = "idle"]
  /\ UNCHANGED <<renew, live, stored, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* A timeout or 5xx: a sandbox may exist, so the marker keeps its slot.
CreateLost(b) ==
  /\ create[b] \in {"calling", "landed"}
  /\ create' = [create EXCEPT ![b] = "lost"]
  /\ UNCHANGED <<renew, live, stored, marker, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* A retry of a lost creation: provision() again. A marker that still counts lets it skip the cap
\* check; one past its day must win a slot again. It adopts the sandbox found by metadata, or
\* creates one.
RetryLost(b) ==
  /\ create[b] = "lost"
  /\ LET trusted == marker[b] = "held" \/ ExpiredMarkerTrusted
         kept == IF trusted THEN marker[b] ELSE "held" IN
       /\ trusted \/ ~Full({})
       /\ IF live[b] \in {"none", "deleted"}
            THEN /\ create' = [create EXCEPT ![b] = "calling"]
                 /\ marker' = [marker EXCEPT ![b] = kept]
                 /\ UNCHANGED stored
            ELSE /\ stored' = [stored EXCEPT ![b] = "running"]
                 /\ marker' = [marker EXCEPT ![b] = "none"]
                 /\ create' = [create EXCEPT ![b] = "done"]
  /\ UNCHANGED <<renew, live, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* PROVISIONING_MS: after a day the marker stops counting. By then its sandbox, if any, has paused.
MarkerExpires(b) ==
  /\ create[b] = "lost"
  /\ marker[b] = "held"
  /\ live[b] # "running"
  /\ marker' = [marker EXCEPT ![b] = "expired"]
  /\ UNCHANGED <<renew, live, stored, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

---- \* The provider on its own

\* The sandbox reaches its deadline and pauses.
AutoStop(b) ==
  /\ live[b] = "running"
  /\ live' = [live EXCEPT ![b] = "stopped"]
  /\ UNCHANGED <<renew, stored, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* A paused sandbox's saved disk expires.
Expire(b) ==
  /\ live[b] = "stopped"
  /\ live' = [live EXCEPT ![b] = "deleted"]
  /\ UNCHANGED <<renew, stored, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* openSandbox(): every call connects, and connecting resumes. The server makes these calls for a
\* run's tools and command polls, with a binding it got while the sandbox ran, and for the app's
\* reads: background output right after a fresh look found it running, and files and
\* changes right after client activity woke it. The step needs no run, so it covers an idle
\* session's read too.
SandboxCall(b) ==
  /\ SandboxCallResumes
  /\ stored[b] \in {"running", "stopped"}
  /\ live[b] = "stopped"
  /\ live' = [live EXCEPT ![b] = "running"]
  /\ UNCHANGED <<renew, stored, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

---- \* inspect(), from state() or from hasRoom() on a full cap

InspectRead(b) ==
  /\ probe[b] = "idle"
  /\ stored[b] \in {"running", "stopped"}
  /\ ~Waking(b)
  /\ probe' = [probe EXCEPT ![b] = "read"]
  /\ psnap' = [psnap EXCEPT ![b] = stored[b]]
  /\ pseen' = [pseen EXCEPT ![b] = live[b]]
  /\ UNCHANGED <<renew, live, stored, marker, create, resume, rsnap, rseen, req, keep, sweep>>

\* inspect() writes the live state when it differs from the entry it was called with.
InspectApply(b) ==
  /\ probe[b] = "read"
  /\ stored' = IF Writes(pseen[b], b) /\ pseen[b] # psnap[b] THEN Put(stored, b, pseen[b]) ELSE stored
  /\ probe' = [probe EXCEPT ![b] = "idle"]
  /\ psnap' = [psnap EXCEPT ![b] = "absent"]
  /\ pseen' = [pseen EXCEPT ![b] = "none"]
  /\ UNCHANGED <<renew, live, marker, create, resume, rsnap, rseen, req, keep, sweep>>

---- \* resume(), startResume() and wake()

ResumeStart(b) ==
  /\ resume[b] = "idle"
  /\ stored[b] \in {"running", "stopped"}
  /\ resume' = [resume EXCEPT ![b] = "inspect"]
  /\ rsnap' = [rsnap EXCEPT ![b] = stored[b]]
  /\ UNCHANGED <<renew, live, stored, marker, create, rseen, req, keep, probe, psnap, pseen, sweep>>

ResumeRead(b) ==
  /\ resume[b] = "inspect"
  /\ resume' = [resume EXCEPT ![b] = "read"]
  /\ rseen' = [rseen EXCEPT ![b] = live[b]]
  /\ UNCHANGED <<renew, live, stored, marker, create, rsnap, req, keep, probe, psnap, pseen, sweep>>

\* claim() took the slot; now the provider resume call. A claimed entry is not resumed: wake() gives up.
SendResume(st, b) ==
  IF st[b] = "deleted" /\ ~SweptResumeGoesOn
    THEN /\ stored' = st
         /\ resume' = [resume EXCEPT ![b] = "idle"]
         /\ UNCHANGED <<renew, req, pseen>>
    ELSE /\ stored' = Put(st, b, "running")
         /\ req' = [req EXCEPT ![b] = "flying"]
         /\ resume' = [resume EXCEPT ![b] = "await"]
         /\ pseen' = TouchProbe(b)

\* The inspect's answer arrives: its correction, then startResume()'s branch on the live state.
ResumeApply(b) ==
  /\ resume[b] = "read"
  /\ LET seen == Live(rseen[b])
         corrected == IF Writes(rseen[b], b) /\ seen # rsnap[b] THEN Put(stored, b, seen) ELSE stored IN
       CASE seen = "running" ->
              \* claim(): on a full cap, hasRoom() goes to the provider before a second try.
              /\ stored' = TakeSlot(corrected, b)
              /\ resume' = [resume EXCEPT ![b] = IF NoSlot(corrected, b) THEN "roomRunning" ELSE "idle"]
              /\ UNCHANGED <<renew, req, pseen>>
         \* takeSlot() checks the cap only for an entry stored as stopped: one stored as running holds its slot.
         [] seen = "stopped" /\ ~(corrected[b] = "stopped" /\ FullIn(corrected, {b})) -> SendResume(corrected, b)
         [] seen = "stopped" /\ corrected[b] = "stopped" /\ FullIn(corrected, {b}) ->
              \* hasRoom() goes to the provider to correct the count before it refuses.
              /\ stored' = corrected
              /\ resume' = [resume EXCEPT ![b] = "room"]
              /\ UNCHANGED <<renew, req, pseen>>
         [] OTHER ->
              /\ stored' = corrected
              /\ resume' = [resume EXCEPT ![b] = "idle"]
              /\ UNCHANGED <<renew, req, pseen>>
  /\ UNCHANGED <<renew, live, marker, create, rsnap, rseen, keep, probe, psnap, sweep>>

\* hasRoom()'s second look, after its inspects.
ResumeRoom(b) ==
  /\ resume[b] = "room"
  /\ IF ~Full({b})
       THEN SendResume(stored, b)
       ELSE /\ resume' = [resume EXCEPT ![b] = "idle"]
            /\ UNCHANGED <<renew, stored, req, pseen>>
  /\ UNCHANGED <<renew, live, marker, create, rsnap, rseen, keep, probe, psnap, sweep>>

\* claim()'s second try for a sandbox read as running: it counts again if there is room now.
ResumeRoomRunning(b) ==
  /\ resume[b] = "roomRunning"
  /\ stored' = TakeSlot(stored, b)
  /\ resume' = [resume EXCEPT ![b] = "idle"]
  /\ UNCHANGED <<renew, live, marker, create, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* The provider handles the resume request. Nobody hears the answer of one that was given up on.
ReqLands(b) ==
  /\ req[b] = "flying"
  /\ live' = [live EXCEPT ![b] = IF @ = "stopped" THEN "running" ELSE @]
  /\ req' = [req EXCEPT ![b] =
       IF resume[b] # "await" THEN "none" ELSE IF live[b] = "deleted" THEN "expired" ELSE "ok"]
  /\ UNCHANGED <<renew, stored, marker, create, resume, rsnap, rseen, keep, probe, psnap, pseen, sweep>>

ResumeOk(b) ==
  /\ resume[b] = "await"
  /\ req[b] = "ok"
  /\ resume' = [resume EXCEPT ![b] = "idle"]
  /\ req' = [req EXCEPT ![b] = "none"]
  /\ pseen' = TouchProbe(b)
  /\ UNCHANGED <<renew, live, stored, marker, create, rsnap, rseen, keep, probe, psnap, sweep>>

ResumeExpired(b) ==
  /\ resume[b] = "await"
  /\ req[b] = "expired"
  /\ stored' = Put(stored, b, "deleted")
  /\ resume' = [resume EXCEPT ![b] = "idle"]
  /\ req' = [req EXCEPT ![b] = "none"]
  /\ pseen' = TouchProbe(b)
  /\ UNCHANGED <<renew, live, marker, create, rsnap, rseen, keep, probe, psnap, sweep>>

\* The resume call fails with an unknown outcome, so wake() inspects before it stops counting.
ResumeFails(b) ==
  /\ resume[b] = "await"
  /\ req[b] # "none"
  /\ resume' = [resume EXCEPT ![b] = "failInspect"]
  /\ req' = [req EXCEPT ![b] = IF @ = "flying" /\ LateRequests THEN "flying" ELSE "none"]
  /\ pseen' = TouchProbe(b)
  /\ UNCHANGED <<renew, live, stored, marker, create, rsnap, rseen, keep, probe, psnap, sweep>>

FailRead(b) ==
  /\ resume[b] = "failInspect"
  /\ resume' = [resume EXCEPT ![b] = "failRead"]
  /\ rseen' = [rseen EXCEPT ![b] = live[b]]
  /\ UNCHANGED <<renew, live, stored, marker, create, rsnap, req, keep, probe, psnap, pseen, sweep>>

\* inspect({ ...entry, state: 'running' }): only a live state other than running is written.
FailApply(b) ==
  /\ resume[b] = "failRead"
  /\ stored' = IF Writes(rseen[b], b) /\ rseen[b] # "running" THEN Put(stored, b, rseen[b]) ELSE stored
  /\ resume' = [resume EXCEPT ![b] = "idle"]
  /\ UNCHANGED <<renew, live, marker, create, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

---- \* keepAlive(entry, 'active')

\* An entry stored as running is resumed at the provider directly: it holds a slot. One stored as
\* stopped goes through resume() instead, which is ResumeStart above.
KeepSend(b) ==
  /\ keep[b] = "idle"
  /\ stored[b] = "running" \/ (KeepAliveUncapped /\ stored[b] = "stopped")
  /\ keep' = [keep EXCEPT ![b] = "flying"]
  /\ pseen' = TouchProbe(b)
  /\ rseen' = TouchResume(b)
  /\ UNCHANGED <<renew, live, stored, marker, create, resume, rsnap, req, probe, psnap, sweep>>

KeepLands(b) ==
  /\ keep[b] = "flying"
  /\ live' = [live EXCEPT ![b] = IF @ = "stopped" THEN "running" ELSE @]
  /\ keep' = [keep EXCEPT ![b] = IF live[b] = "deleted" THEN "expired" ELSE "ok"]
  /\ UNCHANGED <<renew, stored, marker, create, resume, rsnap, rseen, req, probe, psnap, pseen, sweep>>

\* takeSlot()
KeepOk(b) ==
  /\ keep[b] = "ok"
  /\ stored' = TakeSlot(stored, b)
  /\ keep' = [keep EXCEPT ![b] = "idle"]
  /\ pseen' = TouchProbe(b)
  /\ rseen' = TouchResume(b)
  /\ UNCHANGED <<renew, live, marker, create, resume, rsnap, req, probe, psnap, sweep>>

\* The call or its answer is lost; the tick throws and the job retries later.
KeepFails(b) ==
  /\ keep[b] # "idle"
  /\ keep' = [keep EXCEPT ![b] = "idle"]
  /\ pseen' = TouchProbe(b)
  /\ rseen' = TouchResume(b)
  /\ UNCHANGED <<renew, live, stored, marker, create, resume, rsnap, req, probe, psnap, sweep>>

---- \* whileActive(): the app reads files or changes

\* Its resume() is ResumeStart and the steps after it, as for a message: a stopped entry comes back
\* only under the cap, and no run starts. The read runs (a SandboxCall) and then sets the deadline to
\* the idle TTL with E2B's setTimeout. Nothing holds the box in between: it may pause, an inspect may
\* give its slot away and another box may take it before the renew lands. A run's final keep-alive
\* tick (keepAlive 'finished') sends the same renew, and the box can have paused since the tick looked.
RenewSend(b) ==
  /\ renew[b] = "idle"
  /\ stored[b] \in {"running", "stopped"}
  /\ resume[b] = "idle"
  /\ renew' = [renew EXCEPT ![b] = "flying"]
  /\ UNCHANGED <<live, stored, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

\* setTimeout moves a paused sandbox's deadline and leaves it paused. RenewResumes is the guess
\* that it resumes it, as connecting does: then the renew passes the cap like SandboxCall.
RenewLands(b) ==
  /\ renew[b] = "flying"
  /\ live' = [live EXCEPT ![b] = IF @ = "stopped" /\ RenewResumes THEN "running" ELSE @]
  /\ renew' = [renew EXCEPT ![b] = "idle"]
  /\ UNCHANGED <<stored, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen, sweep>>

---- \* sweepSandboxes(): claims the entry as deleting, then deletes at the provider

\* A sandbox idle past the limit has long since paused, and nothing has marked it active lately.
SweepClaim(b) ==
  /\ sweep[b] = "idle"
  /\ stored[b] \in {"running", "stopped"}
  /\ live[b] # "running"
  /\ resume[b] \notin {"await", "failInspect", "failRead"}
  /\ keep[b] = "idle"
  /\ stored' = [stored EXCEPT ![b] = "deleted"]
  /\ sweep' = [sweep EXCEPT ![b] = "deleting"]
  /\ UNCHANGED <<renew, live, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen>>

SweepLands(b) ==
  /\ sweep[b] = "deleting"
  /\ live' = [live EXCEPT ![b] = "deleted"]
  /\ sweep' = [sweep EXCEPT ![b] = "idle"]
  /\ UNCHANGED <<renew, stored, marker, create, resume, rsnap, rseen, req, keep, probe, psnap, pseen>>

---- \* The server restarts

\* Every call in flight is forgotten, and every row stays. A creation under way kept its marker, so its
\* retry is RetryLost. A claimed delete is stored as `deleting`, so the next sweep does it: SweepLands. A
\* resume had its entry written as running before the call went out, so it is counted either way.
Restart ==
  /\ create' = [b \in Boxes |-> IF create[b] \in {"calling", "landed"} THEN "lost" ELSE create[b]]
  /\ resume' = [b \in Boxes |-> "idle"]
  /\ rsnap' = [b \in Boxes |-> "absent"]
  /\ rseen' = [b \in Boxes |-> "none"]
  /\ req' = [b \in Boxes |-> IF req[b] = "flying" /\ LateRequests THEN "flying" ELSE "none"]
  /\ keep' = [b \in Boxes |-> "idle"]
  /\ probe' = [b \in Boxes |-> "idle"]
  /\ psnap' = [b \in Boxes |-> "absent"]
  /\ pseen' = [b \in Boxes |-> "none"]
  /\ renew' = [b \in Boxes |-> "idle"]
  /\ UNCHANGED <<live, stored, marker, sweep>>

----

Next ==
  \/ Restart
  \/ \E b \in Boxes :
      \/ Admit(b) \/ CreateLands(b) \/ CreateOk(b) \/ CreateRefused(b) \/ CreateLost(b)
      \/ RetryLost(b) \/ MarkerExpires(b)
      \/ AutoStop(b) \/ Expire(b) \/ SandboxCall(b)
      \/ InspectRead(b) \/ InspectApply(b)
      \/ ResumeStart(b) \/ ResumeRead(b) \/ ResumeApply(b) \/ ResumeRoom(b) \/ ResumeRoomRunning(b)
      \/ ReqLands(b)
      \/ ResumeOk(b) \/ ResumeExpired(b) \/ ResumeFails(b) \/ FailRead(b) \/ FailApply(b)
      \/ KeepSend(b) \/ KeepLands(b) \/ KeepOk(b) \/ KeepFails(b)
      \/ SweepClaim(b) \/ SweepLands(b)
      \/ RenewSend(b) \/ RenewLands(b)

Spec == Init /\ [][Next]_vars

Seen == {"none", "running", "stopped", "stoppedStale", "deleted"}

TypeOK ==
  /\ live \in [Boxes -> {"none", "running", "stopped", "deleted"}]
  /\ stored \in [Boxes -> {"absent", "running", "stopped", "deleted"}]
  /\ marker \in [Boxes -> {"none", "held", "expired"}]
  /\ create \in [Boxes -> {"idle", "calling", "landed", "lost", "done"}]
  /\ resume \in
       [Boxes -> {"idle", "inspect", "read", "room", "roomRunning", "await", "failInspect", "failRead"}]
  /\ rsnap \in [Boxes -> {"absent", "running", "stopped"}]
  /\ rseen \in [Boxes -> Seen]
  /\ req \in [Boxes -> {"none", "flying", "ok", "expired"}]
  /\ keep \in [Boxes -> {"idle", "flying", "ok", "expired"}]
  /\ probe \in [Boxes -> {"idle", "read"}]
  /\ psnap \in [Boxes -> {"absent", "running", "stopped"}]
  /\ pseen \in [Boxes -> Seen]
  /\ sweep \in [Boxes -> {"idle", "deleting"}]
  /\ renew \in [Boxes -> {"idle", "flying"}]

\* The promise.
CapHolds == Cardinality({b \in Boxes : live[b] = "running"}) <= Max

\* "A deleted entry never comes back."
DeletedStays == [][\A b \in Boxes : stored[b] = "deleted" => stored'[b] = "deleted"]_vars
====
