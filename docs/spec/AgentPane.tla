----------------------------- MODULE AgentPane -----------------------------
(***************************************************************************)
(* One ttym pane running Claude Code, and the server's state machine for   *)
(* it (packages/server/src/agent-state.ts, agent-tracker.ts).              *)
(*                                                                         *)
(* The world: a process comes and goes (pid), does turns, asks for         *)
(* permission, is interrupted; it writes a status record (level) that may  *)
(* lag, and emits hooks (edges) that may be lost, delivered twice or out   *)
(* of order. The server may crash and lose its memory.                     *)
(*                                                                         *)
(* What is checked:                                                        *)
(*   safety    the answer never names a turn or a wait without an agent,   *)
(*             and never a phase for "no agent".                           *)
(*   liveness  once the world stops changing, the answer becomes what the  *)
(*             world is — whatever happened to the hooks (Converges).      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxPid, MaxSteps

NoTime == 0
Phases == {"none", "booting", "idle", "running", "waiting"}
Events == {"UPS", "Perm", "Post", "Stop", "Esc"}

VARIABLES
  pid, real,          \* the world: pid of the agent (0 = none), what it is doing
  nextPid, steps, clock, frozen, crashes, changedAt,   \* changedAt: when the agent's status last changed
  rec,                \* Claude's status record: [pid, st, t]
  net,                \* hooks in flight: set of [pid, ev, t]
  up,                 \* the server is running
  view                \* the server's answer

vars == <<pid, real, nextPid, steps, clock, frozen, crashes, changedAt, rec, net, up, view>>

Empty == [pid |-> 0, phase |-> "none", turn |-> FALSE, turnAt |-> NoTime, statusAt |-> NoTime, idleSince |-> NoTime, hookAt |-> NoTime]

TypeOK ==
  /\ pid \in 0..MaxPid /\ real \in Phases
  /\ rec.pid \in 0..MaxPid /\ rec.st \in Phases
  /\ view.pid \in 0..MaxPid /\ view.phase \in Phases /\ view.turn \in BOOLEAN /\ view.hookAt \in Nat
  /\ up \in BOOLEAN

Init ==
  /\ pid = 0 /\ real = "none" /\ nextPid = 1 /\ steps = 0 /\ clock = 1 /\ frozen = FALSE /\ crashes = 0 /\ changedAt = 0
  /\ rec = [pid |-> 0, st |-> "none", t |-> NoTime]
  /\ net = {}
  /\ up = TRUE
  /\ view = Empty

(*********************************  world  *********************************)

Act == /\ ~frozen /\ steps < MaxSteps /\ steps' = steps + 1 /\ changedAt' = clock

Emit(ev) == /\ net' = net \cup {[pid |-> pid, ev |-> ev, t |-> clock]}
            /\ clock' = clock + 1

Spawn == /\ Act /\ pid = 0 /\ nextPid <= MaxPid
         /\ pid' = nextPid /\ nextPid' = nextPid + 1 /\ real' = "booting"
         /\ UNCHANGED <<clock, frozen, crashes, rec, net, up, view>>
BootDone == /\ Act /\ pid # 0 /\ real = "booting" /\ real' = "idle"
            /\ UNCHANGED <<pid, nextPid, clock, frozen, crashes, rec, net, up, view>>
Exit  == /\ Act /\ pid # 0 /\ pid' = 0 /\ real' = "none"
         /\ UNCHANGED <<nextPid, clock, frozen, crashes, rec, net, up, view>>
Prompt == /\ Act /\ real = "idle" /\ real' = "running" /\ Emit("UPS")
          /\ UNCHANGED <<pid, nextPid, frozen, crashes, rec, up, view>>
Perm   == /\ Act /\ real = "running" /\ real' = "waiting" /\ Emit("Perm")
          /\ UNCHANGED <<pid, nextPid, frozen, crashes, rec, up, view>>
Approve == /\ Act /\ real = "waiting" /\ real' = "running" /\ Emit("Post")
           /\ UNCHANGED <<pid, nextPid, frozen, crashes, rec, up, view>>
StopW  == /\ Act /\ real = "running" /\ real' = "idle" /\ Emit("Stop")
          /\ UNCHANGED <<pid, nextPid, frozen, crashes, rec, up, view>>
Esc    == /\ Act /\ real \in {"running", "waiting"} /\ real' = "idle" /\ Emit("Esc")
          /\ UNCHANGED <<pid, nextPid, frozen, crashes, rec, up, view>>

\* Claude rewrites its record when its status changes (after boot; there is none while booting).
WriteRec == /\ pid # 0 /\ real \notin {"booting", "none"}
            /\ (rec.pid # pid \/ rec.t <= changedAt)      \* Claude rewrites the record on every status change
            /\ rec' = [pid |-> pid, st |-> real, t |-> clock] /\ clock' = clock + 1
            /\ UNCHANGED <<pid, real, nextPid, steps, frozen, crashes, changedAt, net, up, view>>

LoseHook == /\ \E m \in net : net' = net \ {m}
            /\ UNCHANGED <<pid, real, nextPid, steps, clock, frozen, crashes, changedAt, rec, up, view>>

Crash   == /\ ~frozen /\ up /\ crashes < 1 /\ crashes' = crashes + 1
           /\ up' = FALSE /\ view' = Empty
           /\ UNCHANGED <<pid, real, nextPid, steps, clock, frozen, changedAt, rec, net>>
Restart == /\ ~up /\ up' = TRUE
           /\ UNCHANGED <<pid, real, nextPid, steps, clock, frozen, crashes, changedAt, rec, net, view>>

Freeze == /\ ~frozen /\ frozen' = TRUE
          /\ UNCHANGED <<pid, real, nextPid, steps, clock, crashes, changedAt, rec, net, up, view>>

(*****************************  the server  ********************************)

\* reduce(state, hook) — agent-state.ts onHook, for one Claude instance
OnHook(v, m) ==
  LET inst == IF v.pid = 0 THEN [Empty EXCEPT !.pid = m.pid, !.phase = "booting"] ELSE v IN
  IF v.pid # 0 /\ v.pid # m.pid THEN v                             \* another process's: dropped
  ELSE IF inst.statusAt # NoTime /\ m.t < inst.statusAt THEN        \* older than the record: may only end the turn
    IF m.ev \in {"Stop", "Esc"} /\ inst.turn /\ inst.turnAt <= m.t
    THEN [inst EXCEPT !.turn = FALSE, !.turnAt = NoTime, !.idleSince = NoTime]
    ELSE inst
  ELSE IF m.ev \in {"Stop", "Esc"} /\ inst.turn /\ inst.turnAt > m.t THEN inst   \* an earlier turn's end, arriving late
  ELSE LET h == [inst EXCEPT !.hookAt = IF m.t > inst.hookAt THEN m.t ELSE inst.hookAt] IN
       LET inst2 == h IN
       CASE m.ev = "UPS"  -> [inst2 EXCEPT !.phase = "running", !.turn = TRUE, !.turnAt = m.t, !.idleSince = NoTime]
         [] m.ev = "Post" -> [inst2 EXCEPT !.phase = IF inst2.phase = "running" THEN "running" ELSE "running",
                                          !.turn = TRUE, !.turnAt = IF inst2.turn THEN inst.turnAt ELSE m.t, !.idleSince = NoTime]
         [] m.ev = "Perm" -> [inst2 EXCEPT !.phase = "waiting"]
         [] m.ev \in {"Stop", "Esc"} -> [inst2 EXCEPT !.phase = "idle", !.turn = FALSE, !.turnAt = NoTime, !.idleSince = NoTime]

\* A hook arrives; it may stay in flight too (delivered twice).
Deliver == /\ up /\ \E m \in net :
                /\ view' = OnHook(view, m)
                /\ \/ net' = net \ {m}
                   \/ net' = net
           /\ UNCHANGED <<pid, real, nextPid, steps, clock, frozen, crashes, changedAt, rec, up>>

\* The process scan — agent-state.ts reduce 'proc'
ReadProc == /\ up
            /\ view' = IF pid = 0 THEN Empty
                       ELSE IF view.pid = pid THEN view
                       ELSE [Empty EXCEPT !.pid = pid, !.phase = "booting"]
            /\ view' # view
            /\ UNCHANGED <<pid, real, nextPid, steps, clock, frozen, crashes, changedAt, rec, net, up>>

\* The status record — agent-state.ts reduce 'status'
ApplyRec(v) ==
  LET n == [v EXCEPT !.statusAt = rec.t] IN
  CASE rec.st = "running" -> [n EXCEPT !.phase = "running", !.turn = TRUE, !.turnAt = IF v.turn THEN v.turnAt ELSE rec.t, !.idleSince = NoTime]
    [] rec.st = "waiting" -> [n EXCEPT !.phase = "waiting", !.turn = TRUE, !.turnAt = IF v.turn THEN v.turnAt ELSE rec.t, !.idleSince = NoTime]
    [] rec.st = "idle" ->
         IF v.turn /\ rec.t < v.turnAt THEN n                       \* written before this turn began
         ELSE IF v.turn THEN [n EXCEPT !.phase = "idle", !.idleSince = rec.t]
         ELSE [n EXCEPT !.phase = "idle"]
    [] OTHER -> n
\* Read every pass, not only when the record changes: a level reading re-applied is how a wrong answer is put right.
ReadRec == /\ up /\ rec.pid # 0 /\ rec.pid = view.pid /\ rec.t >= view.statusAt /\ rec.t >= view.hookAt
           /\ ApplyRec(view) # view
           /\ view' = ApplyRec(view)
           /\ UNCHANGED <<pid, real, nextPid, steps, clock, frozen, crashes, changedAt, rec, net, up>>

\* The grace after the record went idle with a turn still open: the missing Stop counts as lost.
Tick == /\ up /\ view.turn /\ view.idleSince # NoTime
        /\ view' = [view EXCEPT !.turn = FALSE, !.turnAt = NoTime, !.idleSince = NoTime]
        /\ UNCHANGED <<pid, real, nextPid, steps, clock, frozen, crashes, changedAt, rec, net, up>>

World  == Spawn \/ BootDone \/ Exit \/ Prompt \/ Perm \/ Approve \/ StopW \/ Esc \/ Crash \/ Freeze
Server == Deliver \/ ReadProc \/ ReadRec \/ Tick \/ Restart

Next == World \/ WriteRec \/ LoseHook \/ Server

Spec == Init /\ [][Next]_vars
          /\ WF_vars(WriteRec) /\ WF_vars(ReadProc) /\ WF_vars(ReadRec) /\ WF_vars(Tick) /\ WF_vars(Restart)

(*******************************  properties  ******************************)

NoGhostPhase    == view.pid = 0 => view.phase = "none" /\ ~view.turn
WaitingHasAgent == view.phase = "waiting" => view.pid # 0
TurnHasAgent    == view.turn => view.pid # 0

\* What the world is, read the way the answer states it.
Agrees == /\ up
          /\ view.pid = pid
          /\ pid # 0 => /\ view.phase = real
                        /\ (real = "idle" => ~view.turn)
                        /\ (real \in {"running", "waiting"} => view.turn)

Converges == frozen ~> Agrees
=============================================================================
