---- MODULE SandboxHost ----
(*
  A model of how our sandbox server puts VMs to sleep, wakes them and makes room for them.

  Promises:
    - The memory of a sandbox continues from any moment at most once, and only on the disk it was saved with
      (ContinuesOnce). Otherwise work the agent did is done again, or the file system breaks.
    - A disk has one VM at most (OneVM).
    - A sandbox that is working isn't put to sleep to make room (WorkingStaysAwake).
    - VMs that may still grow all fit (Fits).
    - The image a VM runs from stays on disk (ImageKept), and a parent is awake while it is copied (ParentAwake).
    - Every resume and copy gets an answer, and no VM stays frozen (Answered, CopyEnds, Thaws).
    - Once a delete has its answer, the sandbox is gone, also one whose creation was under way (Deleted).
    - A sandbox that is stopped keeps no image but the one of its next wake (NothingLeft).

  Code it stands for:
    sandbox-host/host/host.go   create, resume, delete, start
    sandbox-host/host/sleep.go  sleep, wake
    sandbox-host/host/recover.go what a restart settles
    sandbox-host/host/room.go   memory, and who sleeps for whom
    sandbox-host/host/store.go  the records, and the conditions on their changes

  What one step is. A change of the database is one step, and it is on disk when it ends. So is each call to a VM's
  process, and each change of its files. The service can die between any two steps (Crash): the VMs go on. The whole
  server can lose power (PowerLoss): the VMs are gone too, and so is every image that wasn't flushed.

  A `point` is a moment at which a sandbox was frozen. Points of one sandbox are numbered. A VM that is frozen, and an
  image, always hold the newest one.

  Left out:
    - Time. The working mark ends, and an idle sandbox falls asleep, whenever they may.
    - Sizes. A VM takes one of Cap places from its start until it turns out to be light (Settles), because it uses
      little a while after its start, or because its file caches were cleared. Clearing holds nothing, waits for nobody
      and may fail, so it is no step of its own. That a light VM grows later is for the swap to catch.
    - Who waits longest for a lock. Go serves them in turn, and here the calls are few.
    - That a copy which can't start is taken back. Here it stays, stopped.
    - A creation, which is a copy without a parent, and the calls about files and commands: no sleep begins during a
      short one, and it cuts the long ones.
    - A shutdown of the server. No start begins any more, those under way end, and then each sandbox sleeps as it
      always does. Where that fails, it is a PowerLoss.
    - A new host kernel and a full disk, which drop images. DropImage stands for both.
    - A VM that can't be ended after a failed start. As after a sleep (EndFails), its image stays until SettleAgain.

  Each switch takes one guard away and has a .cfg that sets it alone, which `bun run verify` expects to fail.

  Run it: bun run verify

  Last confirmed against the code on 2026-12-25. Its log, its proxy, and the chat a sandbox is for, change no step.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Boxes, None,
  Cap,              \* VMs that fit
  Points,           \* sleeps per sandbox
  Stops,            \* crashes, power losses and VMs that die
  Calls,            \* resumes, copies and deletions
  RecordLate,       \* bug: a wake records that the image is used only once the VM runs
  RecordUnflushed,  \* bug: a sleep is recorded before the image is flushed
  RecordBlind,      \* bug: a sleep is recorded without looking at the working mark again
  SleeperWaits,     \* bug: making room waits for a sandbox somebody else holds
  StartsUncounted,  \* bug: making room doesn't count sandboxes that are starting
  LaunchUnproven,   \* bug: a start doesn't make sure that the old VM is gone, and a restart leaves it
  ForgottenFirst,   \* bug: a start that boots after all forgets the image before it ends the VM that reads it
  UsedImageDeleted, \* bug: a restart deletes every image that isn't a sandbox's next one
  ParentFree,       \* bug: a copy doesn't hold its parent
  FrozenForgotten,  \* bug: a restart leaves a frozen VM as it is
  InsertBlind,      \* bug: a creation is recorded without looking at the deleted IDs
  DeleteLooksFirst, \* bug: a delete looks for the sandbox before it notes the ID as deleted
  ImagesLeft        \* bug: the used image stays when a VM ends by itself or can't start

VARIABLES
  \* The database.
  st,       \* none, creating, starting, running, stopped, deleting
  next,     \* the image the next wake continues, 0 for a boot from the disk
  used,     \* the image its VM started from, 0 for none
  working,  \* the working mark
  light,    \* it uses little memory, and has had its time to grow
  gone,     \* a delete: no, begun, answered. Its ID counts as deleted from the first step on, and for good
  \* The server.
  vm,       \* none, loading (a process without a VM in it), frozen, running
  files,    \* the images on disk
  torn,     \* those that a power loss would ruin, or has
  from,     \* the image its VM last loaded, which that VM reads for as long as it lives, 0 for none
  last,     \* the newest point
  passed,   \* the newest point its memory went on from, or that a boot from the disk left behind
  \* The service's own memory.
  pc,       \* what holds the sandbox: idle, recover, a step of a sleep, a step of a start
  load,     \* the image a start continues
  parent,   \* the sandbox a copy is made from, which it holds
  room,     \* who is making room
  victim,   \* who is put to sleep for it
  tried,    \* who was already
  asked,    \* a resume waits for its answer
  \* Bookkeeping.
  stops, calls,
  broken    \* the promises that a step broke

db == <<st, next, used, working, light, gone>>
server == <<vm, files, torn, from, last, passed>>
service == <<pc, load, parent, room, victim, tried, asked>>
vars == <<db, server, service, stops, calls, broken>>

TypeOK ==
  /\ st \in [Boxes -> {"none", "creating", "starting", "running", "stopped", "deleting"}]
  /\ next \in [Boxes -> 0..Points] /\ used \in [Boxes -> 0..Points] /\ load \in [Boxes -> 0..Points]
  /\ from \in [Boxes -> 0..Points] /\ last \in [Boxes -> 0..Points] /\ passed \in [Boxes -> 0..Points]
  /\ working \in [Boxes -> BOOLEAN] /\ asked \in [Boxes -> BOOLEAN]
  /\ vm \in [Boxes -> {"none", "loading", "frozen", "running"}]
  /\ files \in [Boxes -> SUBSET (1..Points)] /\ torn \in [Boxes -> SUBSET (1..Points)]
  /\ pc \in [Boxes -> {"idle", "recover", "freeze", "write", "flush", "record", "end", "tidy", "thaw",
                       "queue", "make", "clone", "giveup", "forget", "launch", "load", "go", "tell"}]
  /\ parent \in [Boxes -> Boxes \cup {None}]
  /\ room \in Boxes \cup {None} /\ victim \in Boxes \cup {None} /\ tried \in SUBSET Boxes
  /\ light \in [Boxes -> BOOLEAN] /\ gone \in [Boxes -> {"no", "begun", "answered"}]
  /\ stops \in 0..Stops /\ calls \in 0..Calls
  /\ broken \in SUBSET {"ContinuesOnce", "OneVM", "WorkingStaysAwake", "ParentAwake"}

Init ==
  \* One sandbox doesn't exist yet, to be made as a copy. The others are awake.
  /\ \E child \in Boxes : st = [b \in Boxes |-> IF b = child THEN "none" ELSE "running"]
  /\ vm = [b \in Boxes |-> IF st[b] = "none" THEN "none" ELSE "running"]
  /\ next = [b \in Boxes |-> 0] /\ used = [b \in Boxes |-> 0] /\ load = [b \in Boxes |-> 0]
  /\ from = [b \in Boxes |-> 0] /\ last = [b \in Boxes |-> 0] /\ passed = [b \in Boxes |-> 0]
  /\ working = [b \in Boxes |-> FALSE] /\ asked = [b \in Boxes |-> FALSE]
  /\ files = [b \in Boxes |-> {}] /\ torn = [b \in Boxes |-> {}]
  /\ pc = [b \in Boxes |-> "idle"]
  /\ parent = [b \in Boxes |-> None]
  /\ room = None /\ victim = None /\ tried = {}
  /\ light = [b \in Boxes |-> FALSE] /\ gone = [b \in Boxes |-> "no"]
  /\ stops = 0 /\ calls = 0 /\ broken = {}

Held(b) == pc[b] # "idle" \/ (~ParentFree /\ \E c \in Boxes : parent[c] = b)
Gone(b) == gone[b] = "answered" \/ (gone[b] = "begun" /\ ~DeleteLooksFirst)
Go(b, step) == pc' = [pc EXCEPT ![b] = step]
Break(what, when) == broken' = IF when THEN broken \cup {what} ELSE broken

\* A frozen VM goes on, by the process that froze or loaded it.
Continue(b) ==
  /\ vm' = [vm EXCEPT ![b] = "running"]
  /\ passed' = [passed EXCEPT ![b] = last[b]]
  /\ Break("ContinuesOnce", last[b] > 0 /\ passed[b] >= last[b])

----
\* Sleep. sleep() runs these while it holds the sandbox.

MaySleep(b) == st[b] = "running" /\ vm[b] = "running" /\ ~working[b] /\ last[b] < Points

FallAsleep(b) ==
  /\ MaySleep(b) /\ ~Held(b)
  /\ Go(b, "freeze")
  /\ UNCHANGED <<db, server, load, parent, room, victim, tried, asked, stops, broken, calls>>

Freeze(b) ==
  /\ pc[b] = "freeze"
  /\ IF vm[b] = "running"
     THEN /\ vm' = [vm EXCEPT ![b] = "frozen"]
          /\ last' = [last EXCEPT ![b] = @ + 1]
          /\ Go(b, "write")
     ELSE Go(b, "idle") /\ UNCHANGED <<vm, last>>
  /\ UNCHANGED <<db, files, torn, from, passed, load, parent, room, victim, tried, asked, stops, broken, calls>>

Write(b) ==
  /\ pc[b] = "write"
  /\ files' = [files EXCEPT ![b] = @ \cup {last[b]}]
  /\ torn' = [torn EXCEPT ![b] = @ \cup {last[b]}]
  /\ Go(b, IF RecordUnflushed THEN "record" ELSE "flush")
  /\ UNCHANGED <<db, vm, from, last, passed, load, parent, room, victim, tried, asked, stops, broken, calls>>

Flush(b) ==
  /\ pc[b] = "flush"
  /\ torn' = [torn EXCEPT ![b] = @ \ {last[b]}]
  /\ Go(b, "record")
  /\ UNCHANGED <<db, vm, files, from, last, passed, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* The disk is full, or the VM's process answers with an error.
SleepFails(b) ==
  /\ pc[b] \in {"write", "flush"}
  /\ Go(b, "thaw")
  /\ UNCHANGED <<db, server, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* One statement: it counts as asleep if it is still running, and nobody marked it as working since.
Record(b) ==
  /\ pc[b] = "record"
  /\ IF st[b] = "running" /\ (~working[b] \/ RecordBlind)
     THEN /\ st' = [st EXCEPT ![b] = "stopped"]
          /\ next' = [next EXCEPT ![b] = last[b]]
          /\ Go(b, "end")
          /\ Break("WorkingStaysAwake", working[b])
     ELSE Go(b, "thaw") /\ UNCHANGED <<st, next, broken>>
  /\ UNCHANGED <<used, working, light, gone, server, load, parent, room, victim, tried, asked, stops, calls>>

\* One that is being deleted stays frozen, for FinishDelete.
Thaw(b) ==
  /\ pc[b] = "thaw"
  /\ IF vm[b] = "frozen" /\ st[b] # "deleting" THEN Continue(b) ELSE UNCHANGED <<vm, passed, broken>>
  /\ Go(b, "tidy")
  /\ UNCHANGED <<db, files, torn, from, last, load, parent, room, victim, tried, asked, stops, calls>>

\* It can't go on, so it is ended. Its files stay.
ThawFails(b) ==
  /\ pc[b] = "thaw"
  /\ stops < Stops /\ stops' = stops + 1
  /\ st' = IF st[b] = "running" THEN [st EXCEPT ![b] = "stopped"] ELSE st
  /\ Go(b, "end")
  /\ UNCHANGED <<next, used, working, light, gone, server, load, parent, room, victim, tried, asked, broken, calls>>

End(b) ==
  /\ pc[b] = "end"
  /\ vm' = [vm EXCEPT ![b] = "none"] /\ from' = [from EXCEPT ![b] = 0]
  /\ Go(b, "tidy")
  /\ UNCHANGED <<db, files, torn, last, passed, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* The disk is so busy that the VM's process doesn't end in time.
EndFails(b) ==
  /\ pc[b] = "end" /\ vm[b] # "none"
  /\ stops < Stops /\ stops' = stops + 1
  /\ Go(b, "idle")
  /\ UNCHANGED <<db, server, load, parent, room, victim, tried, asked, broken, calls>>

SettleAgain(b) ==
  /\ st[b] = "stopped" /\ vm[b] # "none" /\ ~Held(b)
  /\ Go(b, "end")
  /\ UNCHANGED <<db, server, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* tidy(): only the image of the next wake stays, and the one a VM runs from.
Kept(b) == {next[b]} \cup (IF vm[b] = "none" \/ UsedImageDeleted THEN {} ELSE {used[b]})

Tidy(b) ==
  /\ pc[b] = "tidy"
  /\ files' = [files EXCEPT ![b] = @ \cap Kept(b)]
  /\ torn' = [torn EXCEPT ![b] = @ \cap Kept(b)]
  /\ Go(b, "idle")
  /\ UNCHANGED <<db, vm, from, last, passed, load, parent, room, victim, tried, asked, stops, broken, calls>>

----
\* Resume and wake.

\* resume() marks it as working and reads its state in one statement. Awake, it has its answer.
Ask(b) ==
  /\ st[b] \in {"starting", "running", "stopped"} /\ ~asked[b]
  /\ working' = [working EXCEPT ![b] = TRUE]
  /\ asked' = [asked EXCEPT ![b] = st[b] # "running"]
  /\ calls < Calls /\ calls' = calls + 1
  /\ UNCHANGED <<st, next, used, light, gone, server, pc, load, parent, room, victim, tried, stops, broken>>

WorkEnds(b) ==
  /\ working[b]
  /\ working' = [working EXCEPT ![b] = FALSE]
  /\ UNCHANGED <<st, next, used, light, gone, server, service, stops, broken, calls>>

Settles(b) ==
  /\ st[b] = "running" /\ vm[b] = "running" /\ pc[b] = "idle" /\ ~light[b]
  /\ light' = [light EXCEPT ![b] = TRUE]
  /\ UNCHANGED <<st, next, used, working, gone, server, service, stops, calls, broken>>

\* An old VM that didn't end in time is ended before the start is recorded, and its image goes.
Serve(b) ==
  /\ asked[b] /\ ~Held(b)
  /\ IF st[b] = "stopped"
     THEN /\ Go(b, "queue") /\ UNCHANGED asked
          /\ IF LaunchUnproven \/ vm[b] = "none"
             THEN UNCHANGED <<vm, from, files, torn>>
             ELSE /\ vm' = [vm EXCEPT ![b] = "none"] /\ from' = [from EXCEPT ![b] = 0]
                  /\ files' = [files EXCEPT ![b] = @ \cap {next[b]}]
                  /\ torn' = [torn EXCEPT ![b] = @ \cap {next[b]}]
     ELSE asked' = [asked EXCEPT ![b] = FALSE] /\ UNCHANGED <<pc, vm, from, files, torn>>
  /\ UNCHANGED <<db, last, passed, load, parent, room, victim, tried, stops, broken, calls>>

\* copy() holds the parent first, and then waits for room.
Copy(c, p) ==
  /\ st[c] = "none" /\ ~Held(c) /\ ~Gone(c)
  /\ st[p] = "running" /\ ~Held(p) /\ p # c
  /\ parent' = [parent EXCEPT ![c] = p]
  /\ Go(c, "queue")
  /\ calls < Calls /\ calls' = calls + 1
  /\ UNCHANGED <<db, server, load, room, victim, tried, asked, stops, broken>>

----
\* Room. One decision at a time.

Queue(b) ==
  /\ pc[b] = "queue" /\ room = None
  /\ room' = b /\ tried' = {}
  /\ Go(b, "make")
  /\ UNCHANGED <<db, server, load, parent, victim, asked, stops, broken, calls>>

\* A start counts until it ends, also when its sandbox is deleted meanwhile.
Starts(b) == st[b] \in {"creating", "starting"} \/ pc[b] \in {"clone", "giveup", "forget", "launch", "load", "go", "tell"}
Taken == {b \in Boxes : (vm[b] # "none" /\ ~light[b]) \/ (~StartsUncounted /\ Starts(b))}

\* insert() refuses a deleted ID in the statement that records the sandbox, and setStarting() one that isn't stopped.
MayStart(b) == st[b] = "stopped" \/ (st[b] = "none" /\ (InsertBlind \/ ~Gone(b)))

Admit(b) ==
  /\ pc[b] = "make" /\ victim = None
  /\ Cardinality(Taken) < Cap
  /\ MayStart(b)
  /\ room' = None
  /\ load' = [load EXCEPT ![b] = next[b]]
  /\ IF parent[b] # None
     THEN /\ st' = [st EXCEPT ![b] = "creating"]
          /\ Go(b, "clone")
          /\ UNCHANGED <<next, used>>
     ELSE /\ st' = [st EXCEPT ![b] = "starting"]
          /\ next' = IF RecordLate THEN next ELSE [next EXCEPT ![b] = 0]
          /\ used' = [used EXCEPT ![b] = next[b]]
          /\ Go(b, "launch")
  /\ light' = [light EXCEPT ![b] = FALSE]
  /\ UNCHANGED <<working, gone, server, parent, victim, tried, asked, stops, broken, calls>>

\* The parent of a copy is held, so it is no candidate.
Candidates == {v \in Boxes \ tried : MaySleep(v) /\ (SleeperWaits \/ ~Held(v))}

Sleeping(v) == pc[v] \in {"freeze", "write", "flush", "record", "end", "tidy", "thaw"}

\* One is falling asleep already, whoever began it. Slept goes on when that has ended.
Wait(b, v) ==
  /\ ~SleeperWaits
  /\ pc[b] = "make" /\ victim = None
  /\ Cardinality(Taken) >= Cap
  /\ Sleeping(v)
  /\ victim' = v
  /\ UNCHANGED <<db, server, pc, load, parent, room, tried, asked, stops, broken, calls>>

Pick(b, v) ==
  /\ pc[b] = "make" /\ victim = None
  /\ Cardinality(Taken) >= Cap
  /\ SleeperWaits \/ \A other \in Boxes : ~Sleeping(other)
  /\ st[b] \in {"none", "stopped"}
  /\ v \in Candidates
  /\ victim' = v /\ tried' = tried \cup {v}
  \* With SleeperWaits it may be held: then PickHeld goes on once it is free.
  /\ IF Held(v) THEN UNCHANGED pc ELSE Go(v, "freeze")
  /\ UNCHANGED <<db, server, load, parent, room, asked, stops, broken, calls>>

PickHeld(b) ==
  /\ SleeperWaits
  /\ pc[b] = "make" /\ victim # None
  /\ ~Held(victim)
  /\ IF MaySleep(victim) /\ Cardinality(Taken) >= Cap
     THEN Go(victim, "freeze") /\ UNCHANGED victim
     ELSE victim' = None /\ UNCHANGED pc
  /\ UNCHANGED <<db, server, load, parent, room, tried, asked, stops, broken, calls>>

\* The call that put it to sleep has ended. Somebody else may hold it by now.
Slept(b) ==
  /\ ~SleeperWaits
  /\ pc[b] = "make" /\ victim # None
  /\ ~Sleeping(victim)
  /\ victim' = None
  /\ UNCHANGED <<db, server, pc, load, parent, room, tried, asked, stops, broken, calls>>

\* No room, or it was deleted meanwhile.
Refuse(b) ==
  /\ pc[b] = "make" /\ victim = None
  /\ \/ Cardinality(Taken) >= Cap /\ Candidates = {} /\ \A other \in Boxes : ~Sleeping(other)
     \/ ~MayStart(b)
  /\ room' = None
  /\ parent' = [parent EXCEPT ![b] = None]
  /\ asked' = [asked EXCEPT ![b] = FALSE]
  /\ Go(b, "idle")
  /\ UNCHANGED <<db, server, load, victim, tried, stops, broken, calls>>

----
\* Start.

Clone(c) ==
  /\ pc[c] = "clone"
  /\ Break("ParentAwake", vm[parent[c]] # "running" /\ st[parent[c]] = "stopped")
  /\ parent' = [parent EXCEPT ![c] = None]
  /\ st' = IF st[c] = "creating" THEN [st EXCEPT ![c] = "starting"] ELSE st
  /\ Go(c, "launch")
  /\ UNCHANGED <<next, used, working, light, gone, server, load, room, victim, tried, asked, stops, calls>>

\* launch() ends what is left of an earlier VM, and starts an empty process.
Launch(b) ==
  /\ pc[b] = "launch"
  /\ vm' = [vm EXCEPT ![b] = "loading"]
  /\ Break("OneVM", LaunchUnproven /\ vm[b] # "none")
  /\ Go(b, "load")
  /\ UNCHANGED <<db, files, torn, from, last, passed, load, parent, room, victim, tried, asked, stops, calls>>

\* From the image. The VM is frozen until it is told to go on.
Load(b) ==
  /\ pc[b] = "load" /\ load[b] # 0
  /\ vm' = [vm EXCEPT ![b] = "frozen"]
  /\ from' = [from EXCEPT ![b] = load[b]]
  /\ Break("ContinuesOnce", load[b] # last[b] \/ load[b] \notin files[b] \/ load[b] \in torn[b])
  /\ Go(b, "go")
  /\ UNCHANGED <<db, files, torn, last, passed, load, parent, room, victim, tried, asked, stops, calls>>

GoOn(b) ==
  /\ pc[b] = "go"
  /\ Continue(b)
  /\ Go(b, "tell")
  /\ UNCHANGED <<db, files, torn, from, last, load, parent, room, victim, tried, asked, stops, calls>>

\* From the disk. What memory held is gone.
Boot(b) ==
  /\ pc[b] = "load" /\ load[b] = 0
  /\ vm' = [vm EXCEPT ![b] = "running"]
  /\ from' = [from EXCEPT ![b] = 0]
  /\ passed' = [passed EXCEPT ![b] = last[b]]
  /\ Go(b, "tell")
  /\ UNCHANGED <<db, files, torn, last, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* The image can't be loaded, or the VM doesn't go on: start again, from the disk.
LoadFails(b) ==
  /\ (pc[b] = "load" /\ load[b] # 0) \/ pc[b] = "go"
  /\ Go(b, IF ForgottenFirst THEN "forget" ELSE "giveup")
  /\ UNCHANGED <<db, server, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* The VM may still be there, and may still go on.
GiveUp(b) ==
  /\ pc[b] = "giveup"
  /\ vm' = [vm EXCEPT ![b] = "none"] /\ from' = [from EXCEPT ![b] = 0]
  /\ Go(b, IF ForgottenFirst THEN "launch" ELSE "forget")
  /\ UNCHANGED <<db, files, torn, last, passed, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* setBooted()
ForgetImage(b) ==
  /\ pc[b] = "forget"
  /\ used' = [used EXCEPT ![b] = 0]
  /\ load' = [load EXCEPT ![b] = 0]
  /\ Go(b, IF ForgottenFirst THEN "giveup" ELSE "launch")
  /\ UNCHANGED <<st, next, working, light, gone, server, parent, room, victim, tried, asked, stops, broken, calls>>

\* restart(): not from the disk either. It is ended, and stays stopped for another try.
StartFails(b) ==
  /\ pc[b] = "load" /\ load[b] = 0
  /\ stops < Stops /\ stops' = stops + 1
  /\ vm' = [vm EXCEPT ![b] = "none"] /\ from' = [from EXCEPT ![b] = 0]
  /\ st' = IF st[b] = "starting" THEN [st EXCEPT ![b] = "stopped"] ELSE st
  /\ asked' = [asked EXCEPT ![b] = FALSE]
  /\ Go(b, IF ImagesLeft THEN "idle" ELSE "tidy")
  /\ UNCHANGED <<next, used, working, light, gone, files, torn, last, passed, load, parent, room, victim, tried, broken, calls>>

\* started() tidies first.
Tell(b) ==
  /\ pc[b] = "tell"
  /\ files' = [files EXCEPT ![b] = @ \cap Kept(b)]
  /\ torn' = [torn EXCEPT ![b] = @ \cap Kept(b)]
  /\ IF st[b] = "starting" THEN st' = [st EXCEPT ![b] = "running"] ELSE UNCHANGED st
  /\ next' = [next EXCEPT ![b] = 0]
  /\ asked' = [asked EXCEPT ![b] = FALSE]
  /\ Go(b, "idle")
  /\ UNCHANGED <<used, working, light, gone, vm, from, last, passed, load, parent, room, victim, tried, stops, broken, calls>>

----
\* What else happens.

\* The agent turns its VM off, or it dies. watch() hears of it, and ended() records it.
Dies(b) ==
  /\ vm[b] = "running" /\ pc[b] = "idle"
  /\ stops < Stops /\ stops' = stops + 1
  /\ vm' = [vm EXCEPT ![b] = "none"] /\ from' = [from EXCEPT ![b] = 0]
  /\ UNCHANGED <<db, files, torn, last, passed, service, broken, calls>>

Noticed(b) ==
  /\ st[b] = "running" /\ vm[b] = "none" /\ ~Held(b)
  /\ st' = [st EXCEPT ![b] = "stopped"]
  /\ Go(b, IF ImagesLeft THEN "idle" ELSE "tidy")
  /\ UNCHANGED <<next, used, working, light, gone, server, load, parent, room, victim, tried, asked, stops, broken, calls>>

DropImage(b) ==
  /\ st[b] = "stopped" /\ ~Held(b) /\ next[b] # 0
  /\ next' = [next EXCEPT ![b] = 0]
  /\ Go(b, "tidy")
  /\ UNCHANGED <<st, used, working, light, gone, server, load, parent, room, victim, tried, asked, stops, broken, calls>>

\* delete() notes the ID, also one it doesn't know: its creation may still be on the way.
Doomed(b) == IF st[b] = "none" THEN st ELSE [st EXCEPT ![b] = "deleting"]

Delete(b) ==
  /\ gone[b] = "no"
  /\ gone' = [gone EXCEPT ![b] = "begun"]
  /\ st' = IF DeleteLooksFirst THEN Doomed(b) ELSE st
  /\ calls < Calls /\ calls' = calls + 1
  /\ UNCHANGED <<next, used, working, light, server, service, stops, broken>>

\* And then it looks whether there is a sandbox. After a crash the app server asks again, which is this step too.
DeleteLooks(b) ==
  /\ gone[b] = "begun"
  /\ gone' = [gone EXCEPT ![b] = "answered"]
  /\ st' = IF DeleteLooksFirst THEN st ELSE Doomed(b)
  /\ UNCHANGED <<next, used, working, light, server, service, stops, broken, calls>>

FinishDelete(b) ==
  /\ st[b] = "deleting" /\ ~Held(b)
  /\ st' = [st EXCEPT ![b] = "none"]
  /\ next' = [next EXCEPT ![b] = 0] /\ used' = [used EXCEPT ![b] = 0]
  /\ working' = [working EXCEPT ![b] = FALSE]
  /\ asked' = [asked EXCEPT ![b] = FALSE]
  /\ vm' = [vm EXCEPT ![b] = "none"] /\ from' = [from EXCEPT ![b] = 0]
  /\ files' = [files EXCEPT ![b] = {}] /\ torn' = [torn EXCEPT ![b] = {}]
  /\ UNCHANGED <<light, gone, last, passed, pc, load, parent, room, victim, tried, stops, broken, calls>>

----
\* Crashes, and what recover() makes of them. Until it has, it holds the sandbox.

Forget ==
  /\ stops < Stops /\ stops' = stops + 1
  /\ pc' = [b \in Boxes |-> "recover"]
  /\ load' = [b \in Boxes |-> 0]
  /\ parent' = [b \in Boxes |-> None]
  /\ room' = None /\ victim' = None /\ tried' = {}
  /\ asked' = [b \in Boxes |-> FALSE]
  /\ UNCHANGED <<db, last, passed, broken, calls>>

Crash == Forget /\ UNCHANGED <<vm, from, files, torn>>

\* Torn images stay torn: `files` can't tell.
PowerLoss == Forget /\ vm' = [b \in Boxes |-> "none"] /\ from' = [b \in Boxes |-> 0] /\ UNCHANGED <<files, torn>>

Recover(b) ==
  /\ pc[b] = "recover"
  /\ \/ \* Halfway through going to sleep: it goes on.
        /\ st[b] = "running" /\ vm[b] = "frozen" /\ ~FrozenForgotten
        /\ Continue(b) /\ Go(b, "tidy")
        /\ UNCHANGED <<st, next>>
     \/ /\ st[b] = "running" /\ (vm[b] = "running" \/ (vm[b] = "frozen" /\ FrozenForgotten))
        /\ Go(b, "tidy")
        /\ UNCHANGED <<st, next, vm, passed, broken>>
     \/ /\ st[b] = "running" /\ vm[b] \in {"none", "loading"}
        /\ st' = [st EXCEPT ![b] = "stopped"]
        /\ Go(b, "end")
        /\ UNCHANGED <<next, vm, passed, broken>>
     \/ /\ st[b] = "stopped"
        /\ Go(b, IF LaunchUnproven THEN "idle" ELSE "end")
        /\ UNCHANGED <<st, next, vm, passed, broken>>
     \/ \* A start that got as far as a VM is taken over.
        /\ st[b] = "starting" /\ vm[b] \in {"frozen", "running"}
        /\ Go(b, IF vm[b] = "frozen" THEN "go" ELSE "tell")
        /\ UNCHANGED <<st, next, vm, passed, broken>>
     \/ /\ st[b] = "starting" /\ vm[b] \in {"none", "loading"}
        /\ Go(b, IF RecordLate THEN "launch" ELSE IF ForgottenFirst THEN "forget" ELSE "giveup")
        /\ UNCHANGED <<st, next, vm, passed, broken>>
     \/ \* Half its files are worth nothing, and nobody heard of it.
        /\ st[b] = "creating"
        /\ st' = [st EXCEPT ![b] = "deleting"] /\ Go(b, "idle")
        /\ UNCHANGED <<next, vm, passed, broken>>
     \/ /\ st[b] \in {"none", "deleting"}
        /\ Go(b, "idle")
        /\ UNCHANGED <<st, next, vm, passed, broken>>
  /\ load' = [load EXCEPT ![b] = IF RecordLate /\ st[b] = "starting" THEN next[b] ELSE 0]
  /\ UNCHANGED <<used, working, light, gone, files, torn, from, last, parent, room, victim, tried, asked, stops, calls>>

----
\* What the service does by itself once it can.
Work(b) ==
  \/ Freeze(b) \/ Write(b) \/ Flush(b) \/ Record(b) \/ Thaw(b) \/ End(b) \/ SettleAgain(b) \/ Tidy(b)
  \/ Serve(b) \/ Queue(b) \/ Admit(b) \/ PickHeld(b) \/ Slept(b) \/ Refuse(b) \/ (\E v \in Boxes : Pick(b, v) \/ Wait(b, v))
  \/ Clone(b) \/ GiveUp(b) \/ ForgetImage(b) \/ Launch(b) \/ Load(b) \/ GoOn(b) \/ Boot(b) \/ Tell(b)
  \/ Noticed(b) \/ DeleteLooks(b) \/ FinishDelete(b) \/ Recover(b)

Next ==
  \/ \E b \in Boxes :
       \/ Work(b)
       \/ FallAsleep(b) \/ SleepFails(b) \/ ThawFails(b) \/ EndFails(b) \/ LoadFails(b) \/ StartFails(b)
       \/ Ask(b) \/ WorkEnds(b) \/ Settles(b) \/ Dies(b) \/ DropImage(b) \/ Delete(b)
       \/ \E p \in Boxes : Copy(b, p)
  \/ Crash \/ PowerLoss

Spec == Init /\ [][Next]_vars /\ \A b \in Boxes : WF_vars(Work(b))

----
ContinuesOnce == "ContinuesOnce" \notin broken
OneVM == "OneVM" \notin broken
WorkingStaysAwake == "WorkingStaysAwake" \notin broken
ParentAwake == "ParentAwake" \notin broken
Fits == Cardinality({b \in Boxes : vm[b] # "none" /\ ~light[b]}) <= Cap
ImageKept == \A b \in Boxes : vm[b] \in {"frozen", "running"} /\ from[b] # 0 => from[b] \in files[b]

Deleted == \A b \in Boxes : gone[b] = "answered" => st[b] \in {"none", "deleting"}
NothingLeft == \A b \in Boxes : pc[b] = "idle" /\ st[b] = "stopped" /\ vm[b] = "none" => files[b] \subseteq {next[b]}

Answered == \A b \in Boxes : asked[b] ~> ~asked[b]
CopyEnds == \A b \in Boxes : parent[b] # None ~> parent[b] = None
Thaws == \A b \in Boxes : vm[b] = "frozen" ~> vm[b] # "frozen"
====
