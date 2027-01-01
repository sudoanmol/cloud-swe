---- MODULE Room ----
(*
  A model of the chats that wait until one provider can start their sandbox, while the provider is full, gives no
  answer, or loses one.

  The cast: some chats, which each need one sandbox, and the provider. It starts sandboxes, or refuses to (`full`), or
  says nothing (`away`). An answer to a create can get lost, whether or not it made a sandbox. The provider knows a
  create by its key: asked again with it, it gives the sandbox that the key made, or says that the create still goes on
  (`busy`). A sandbox of a chat in Broken sleeps again after each start. One of a chat in Stuck stays awake after its start
  and can never be used. That of the chats in Alone the provider refuses to start or make, always, and says it as if it
  were full.

  Promises:
    OneSandbox     no chat ever has two sandboxes
    OwnPatience    a chat gives up on a silent provider only after MaxSilent unanswered asks of its own
    Served         a chat in line gets its sandbox or an end, unless the provider goes on saying that its own create is
                   still at work

  Code it stands for:
    server/src/sandboxes/room.ts       RoomLine
    server/src/sandboxes/provision.ts  create

  What one step is. A chat's tries share one flight, so its look for a sandbox and the create after it are one step. The
  line is only in the server's memory, so a restart empties it, and the chats ask again in any order. What survives is
  that a create got no clear answer (`may`), and its key.

  A look can miss a sandbox that the provider doesn't list yet, MaxMiss times. The key is for that case.

  Each switch has a .cfg that sets it alone and must fail. ApartHoldsUp lets a chat whose create still goes on keep the
  others from asking. ClockRunsBehind counts an unanswered ask against every chat in line. NoLook creates without a look
  for what an earlier create made, and KeyPerAsk takes a new key also after an unclear answer. StartsForever lets a
  sandbox that never comes up ask again without an end. StuckHoldsUp takes a sandbox that has its start and can't be used
  for an answer of the provider, so its chat keeps its place before the others. RefusedHoldsUp
  lets the first in line keep its place for as long as it is refused, also when that is because of its own sandbox.

  Left out: how long nobody asks after a refusal, how long a sandbox rests whose starts came to nothing, the longest wait,
  a stopped run, and a shortage's reason: here every refusal may be about one sandbox. They end or delay a wait, or let
  somebody else ask sooner, and make nothing. A refusal that is final ends a wait like patience does. A chat in Alone has only the longest wait to end it, so nothing is promised to it here.

  A chat in line looks once in every interval whether it may ask, and one whose create still goes on, or whose sandbox
  can't be used yet, stays aside for a whole one. So whoever may ask again and again does ask (strong fairness).

  Run it: bun run verify

  Last confirmed against the code on 2026-12-31. Nothing on this server is counted before a create, so every refusal
  is the provider's. A chat whose sandbox is made has what it waited for. That the server may still have to set it up is
  not a matter of room. Sleeping with Effect in room.ts and provision.ts changes no step.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Chats, Broken, Stuck, Alone,
  MaxSilent, MaxFirst, MaxTurns, MaxLost, MaxMiss, MaxRestarts,
  ApartHoldsUp, ClockRunsBehind, NoLook, KeyPerAsk, StartsForever, StuckHoldsUp, RefusedHoldsUp

VARIABLES
  mode,      \* what the provider does: "up", "full" or "away"
  left,      \* how often it may still change, lose an answer, miss a sandbox, and the server restart
  place,     \* each chat's place in the order they came in
  st,        \* "asks" the first time, "line", "got" or "ended"
  apart,     \* its create still goes on, or its sandbox can't be used yet, so it is out of the others' way
  may,       \* a create of it got no clear answer
  key,       \* the key of its next create
  silent,    \* unanswered asks that count against it
  own,       \* unanswered asks it made itself
  starts,    \* starts it got
  refused,   \* asks of it in a row that got none; after MaxFirst of them it asks by itself and holds nobody up
  boxes,     \* <<chat, key>> of each sandbox
  busy       \* <<chat, key>> of each create that made nothing and still seems to go on

vars == <<mode, left, place, st, apart, may, key, silent, own, starts, refused, boxes, busy>>

Min(a, b) == IF a < b THEN a ELSE b
Orders == {o \in [Chats -> 1..Cardinality(Chats)] : \A c, d \in Chats : c # d => o[c] # o[d]}

Init ==
  /\ mode \in {"up", "full", "away"}
  /\ left = [turns |-> MaxTurns, lost |-> MaxLost, miss |-> MaxMiss, restarts |-> MaxRestarts]
  /\ place \in Orders
  /\ st = [c \in Chats |-> "asks"]
  /\ apart = [c \in Chats |-> FALSE]
  /\ may = [c \in Chats |-> FALSE]
  /\ key = [c \in Chats |-> 0]
  /\ silent = [c \in Chats |-> 0]
  /\ own = [c \in Chats |-> 0]
  /\ starts = [c \in Chats |-> 0]
  /\ refused = [c \in Chats |-> 0]
  /\ boxes = {}
  /\ busy = {}

Has(c) == \E b \in boxes : b[1] = c
FreshKey(c) == CHOOSE k \in 0..3 : <<c, k>> \notin boxes \cup busy /\ \A j \in 0..(k - 1) : <<c, j>> \in boxes \cup busy

(* Who keeps c from asking. For one that is apart, that is everybody who waits in line. *)
Ahead(c) == {d \in Chats \ {c} :
  /\ st[d] = "line"
  /\ apart[d] => ApartHoldsUp
  /\ refused[d] = MaxFirst => RefusedHoldsUp
  /\ apart[c] \/ st[c] = "asks" \/ place[d] < place[c]}

(* What the provider does for c. *)
For(c) == IF c \in Alone /\ mode = "up" THEN "full" ELSE mode

(* The provider said something to c, so nobody's silence goes on, but for the others whose sandbox may be the matter. *)
Heard(c) ==
  LET goesOn(d) == apart[d] \/ (d # c /\ refused[d] = MaxFirst)
  IN /\ silent' = [d \in Chats |-> IF goesOn(d) THEN silent[d] ELSE 0]
     /\ own' = [d \in Chats |-> IF goesOn(d) THEN own[d] ELSE 0]

(* c asked and got nothing. *)
Refused(c) == refused' = [refused EXCEPT ![c] = Min(@ + 1, MaxFirst)]

NotHeard == UNCHANGED <<silent, own, refused>>

Joins(c) ==
  /\ st' = [st EXCEPT ![c] = "line"]
  /\ apart' = [apart EXCEPT ![c] = FALSE]

(* No answer: c waits on, until its patience is over. *)
Unanswered(c) ==
  LET count == [d \in Chats |-> IF d = c \/ (ClockRunsBehind /\ st[d] = "line") THEN Min(silent[d] + 1, MaxSilent) ELSE silent[d]]
  IN /\ silent' = count
     /\ own' = [own EXCEPT ![c] = Min(@ + 1, MaxSilent)]
     /\ st' = [d \in Chats |->
          IF st[d] \in {"got", "ended"} THEN st[d]
          ELSE IF count[d] >= MaxSilent THEN "ended"
          ELSE IF d = c THEN "line" ELSE st[d]]
     /\ apart' = [apart EXCEPT ![c] = FALSE]
     /\ Refused(c)

(* c's sandbox gets a start. If it never comes up, c asks again from its old place, once. *)
Starts(c) ==
  /\ Heard(c)
  /\ refused' = [refused EXCEPT ![c] = 0]
  /\ starts' = [starts EXCEPT ![c] = Min(@ + 1, 2)]
  /\ st' = [st EXCEPT ![c] =
       IF c \notin Broken \cup Stuck THEN "got" ELSE IF starts[c] + 1 >= 2 /\ ~StartsForever THEN "ended" ELSE "line"]
  /\ apart' = [apart EXCEPT ![c] = c \in Stuck /\ ~StuckHoldsUp /\ st'[c] = "line"]

(* c's sandbox has its start, and still can't be used. That is no start, and says nothing of the provider. *)
Unusable(c) ==
  /\ c \in Stuck
  /\ UNCHANGED <<starts, refused>>
  /\ IF StuckHoldsUp THEN Joins(c) /\ Heard(c)
     ELSE /\ silent' = [silent EXCEPT ![c] = Min(@ + 1, MaxSilent)]
          /\ own' = [own EXCEPT ![c] = Min(@ + 1, MaxSilent)]
          /\ st' = [st EXCEPT ![c] = IF silent[c] + 1 >= MaxSilent THEN "ended" ELSE "line"]
          /\ apart' = [apart EXCEPT ![c] = silent[c] + 1 < MaxSilent]

Create(c) ==
  \/ /\ For(c) = "full"
     /\ Heard(c)
     /\ Refused(c)
     /\ Joins(c)
     /\ may' = [may EXCEPT ![c] = FALSE]
     /\ key' = [key EXCEPT ![c] = FreshKey(c)]
     /\ UNCHANGED <<left, starts, boxes, busy>>
  \/ /\ For(c) = "up"
     /\ <<c, key[c]>> \in busy
     /\ apart' = [apart EXCEPT ![c] = TRUE]
     /\ st' = [st EXCEPT ![c] = "line"]
     /\ NotHeard
     /\ UNCHANGED <<left, may, key, starts, boxes, busy>>
  \/ /\ For(c) = "up"
     /\ <<c, key[c]>> \notin busy
     /\ boxes' = boxes \cup {<<c, key[c]>>}
     /\ Starts(c)
     /\ may' = [may EXCEPT ![c] = TRUE]
     /\ UNCHANGED <<left, key, busy>>
  \* The answer gets lost, and with it whether there is a sandbox now.
  \/ /\ For(c) = "up"
     /\ <<c, key[c]>> \notin busy
     /\ left.lost > 0
     /\ left' = [left EXCEPT !.lost = @ - 1]
     /\ \/ boxes' = boxes \cup {<<c, key[c]>>} /\ UNCHANGED busy
        \/ <<c, key[c]>> \notin boxes /\ busy' = busy \cup {<<c, key[c]>>} /\ UNCHANGED boxes
     /\ may' = [may EXCEPT ![c] = TRUE]
     /\ key' = IF KeyPerAsk THEN [key EXCEPT ![c] = @ + 1] ELSE key
     /\ Unanswered(c)
     /\ UNCHANGED starts

Asks(c) ==
  /\ st[c] \in {"asks", "line"}
  \* A newcomer that is behind others joins them without a call.
  /\ st[c] = "asks" \/ apart[c] \/ Ahead(c) = {}
  /\ UNCHANGED <<mode, place>>
  /\ IF ~may[c] /\ Ahead(c) # {} THEN
       /\ Joins(c)
       /\ NotHeard
       /\ UNCHANGED <<left, may, key, starts, boxes, busy>>
     ELSE IF mode = "away" THEN
       /\ Unanswered(c)
       /\ UNCHANGED <<left, may, key, starts, boxes, busy>>
     ELSE
       \* The look finds it, and it comes up, or can't be used.
       \/ /\ Has(c) /\ ~NoLook
          /\ Unusable(c) \/ (c \notin Broken \cup Stuck /\ Starts(c))
          /\ UNCHANGED <<left, may, key, boxes, busy>>
       \* One that sleeps needs what a create needs.
       \/ /\ Has(c) /\ ~NoLook
          /\ c \in Broken /\ mode = "up" /\ Ahead(c) = {}
          /\ Starts(c)
          /\ UNCHANGED <<left, may, key, boxes, busy>>
       \/ /\ Has(c) /\ ~NoLook
          /\ c \in Broken /\ mode = "full" /\ Ahead(c) = {}
          /\ Joins(c)
          /\ Heard(c)
          /\ Refused(c)
          /\ UNCHANGED <<left, may, key, starts, boxes, busy>>
       \* It finds nothing, or misses what there is, or what it finds sleeps.
       \/ /\ Has(c) => NoLook \/ left.miss > 0 \/ c \in Broken
          /\ Ahead(c) # {}
          /\ Joins(c)
          /\ NotHeard
          /\ UNCHANGED <<left, may, key, starts, boxes, busy>>
       \/ /\ Has(c) => NoLook
          /\ Ahead(c) = {}
          /\ Create(c)

(* The look misses c's sandbox, and the create goes on with the same key. *)
Misses(c) ==
  /\ st[c] \in {"asks", "line"}
  /\ mode = "up"
  /\ Has(c)
  /\ Ahead(c) = {}
  /\ left.miss > 0
  /\ left' = [left EXCEPT !.miss = @ - 1]
  /\ boxes' = boxes \cup {<<c, key[c]>>}
  /\ Starts(c)
  /\ UNCHANGED <<mode, place, may, key, busy>>

Turns ==
  /\ left.turns > 0
  /\ left' = [left EXCEPT !.turns = @ - 1]
  /\ mode' \in {"full", "away"} \ {mode}
  /\ UNCHANGED <<place, st, apart, may, key, silent, own, starts, refused, boxes, busy>>

Recovers ==
  /\ mode # "up"
  /\ mode' = "up"
  /\ UNCHANGED <<left, place, st, apart, may, key, silent, own, starts, refused, boxes, busy>>

(* The provider lets go of the key of a create that made nothing. *)
KeyFree ==
  /\ busy # {}
  /\ \E b \in busy : busy' = busy \ {b}
  /\ UNCHANGED <<mode, left, place, st, apart, may, key, silent, own, starts, refused, boxes>>

Restarts ==
  /\ left.restarts > 0
  /\ left' = [left EXCEPT !.restarts = @ - 1]
  /\ place' \in Orders
  /\ st' = [c \in Chats |-> IF st[c] = "line" THEN "asks" ELSE st[c]]
  /\ apart' = [c \in Chats |-> FALSE]
  /\ silent' = [c \in Chats |-> 0]
  /\ own' = [c \in Chats |-> 0]
  /\ starts' = [c \in Chats |-> 0]
  /\ refused' = [c \in Chats |-> 0]
  /\ UNCHANGED <<mode, may, key, boxes, busy>>

Next ==
  \/ \E c \in Chats : Asks(c) \/ Misses(c)
  \/ Turns \/ Recovers \/ KeyFree \/ Restarts

Spec == Init /\ [][Next]_vars /\ WF_vars(Recovers) /\ \A c \in Chats : SF_vars(Asks(c))

TypeOK ==
  /\ mode \in {"up", "full", "away"}
  /\ st \in [Chats -> {"asks", "line", "got", "ended"}]
  /\ apart \in [Chats -> BOOLEAN]
  /\ silent \in [Chats -> 0..MaxSilent]
  /\ \A c \in Chats : apart[c] => st[c] = "line"

OneSandbox == \A c \in Chats : Cardinality({b \in boxes : b[1] = c}) <= 1
OwnPatience == [][\A c \in Chats \ (Broken \cup Stuck) : st[c] # "ended" /\ st'[c] = "ended" => own'[c] = MaxSilent]_vars
Served == \A c \in Chats \ Alone : st[c] = "line" ~> (st[c] \in {"got", "ended"} \/ <<c, key[c]>> \in busy)
====
