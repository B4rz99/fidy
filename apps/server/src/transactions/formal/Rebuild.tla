---- MODULE Rebuild ----
EXTENDS Naturals
VARIABLES a,b,linked,winner,leaf,phase,snapshot
\* A single bucket. Member 1 is visible. The latest edit wins in this slice.
Source == IF linked THEN (IF winner = 1 THEN a ELSE b) ELSE a + b
Init ==
  /\ a = 1 /\ b = 1 /\ linked = FALSE /\ winner = 1
  /\ leaf = 2 /\ phase = "ready" /\ snapshot = 0
Edit(i) ==
  /\ a' = IF i = 1 THEN 3 - a ELSE a
  /\ b' = IF i = 2 THEN 3 - b ELSE b
  /\ winner' = i /\ UNCHANGED linked
Toggle ==
  /\ linked \/ a = b
  /\ linked' = ~linked /\ UNCHANGED <<a,b,winner>>
Change ==
  /\ (Toggle \/ (\E i \in 1..2 : Edit(i)))
  /\ phase' = IF phase = "ready" THEN "ready" ELSE "dirty"
  /\ leaf' = IF phase # "ready" THEN leaf
             ELSE IF ~linked' THEN a' + b' ELSE IF winner' = 2 THEN b' ELSE a'
  /\ UNCHANGED snapshot
Start ==
  /\ phase # "building" /\ phase' = "building"
  /\ snapshot' = Source /\ leaf' = 0
  /\ UNCHANGED <<a,b,linked,winner>>
Finish ==
  /\ phase = "building" /\ phase' = "ready"
  /\ leaf' = snapshot /\ UNCHANGED <<a,b,linked,winner,snapshot>>
Next == Change \/ Start \/ Finish
Current == phase # "ready" \/ leaf = Source
Read == (IF phase = "ready" THEN leaf ELSE Source) = Source
====
