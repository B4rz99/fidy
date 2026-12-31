---- MODULE ViewRecovery ----
EXTENDS Naturals
VARIABLES moved, copies, phase, march, feb, session

Current == IF moved THEN copies - 1 ELSE copies
Previous == IF moved THEN 2 ELSE 0
Published == phase = "ready"
Dashboard == IF Published THEN march ELSE 9
Budget == IF Published THEN march ELSE Current
Totals == IF Published THEN feb ELSE Previous

Init ==
  /\ moved = FALSE /\ copies = 1 /\ session = 0
  /\ phase = "ready" /\ march = 1 /\ feb = 0

Begin ==
  /\ phase \in {"ready","dirty"}
  /\ phase' = "partial" /\ march' = Current /\ feb' = 0
  /\ UNCHANGED <<moved,copies,session>>

Correct ==
  /\ ~moved /\ moved' = TRUE
  /\ phase' = IF Published THEN "ready" ELSE "dirty"
  /\ march' = IF Published THEN 0 ELSE march
  /\ feb' = IF Published THEN 2 ELSE feb
  /\ UNCHANGED <<copies,session>>

Publish ==
  /\ phase = "partial"
  /\ phase' = "ready" /\ feb' = Previous
  /\ UNCHANGED <<march,moved,copies,session>>

Restart ==
  /\ phase = "dirty" /\ session = 0 /\ session' = 1
  /\ UNCHANGED <<march,feb,moved,phase,copies>>

Replay ==
  /\ session = 1 /\ session' = 2 /\ copies' = copies
  /\ UNCHANGED <<march,feb,moved,phase>>

Next == Begin \/ Correct \/ Publish \/ Restart \/ Replay
Once == copies = 1
Coherent == Budget = Current /\ Totals = Previous
Hidden == IF Published THEN Dashboard = Current ELSE Dashboard = 9
Witness == ~(session = 2 /\ moved /\ Published /\ march = 0 /\ feb = 2)
====
