---- MODULE EffectiveTransaction ----
EXTENDS Naturals
VARIABLES a,b,x,y,linked,leaf,drift,ra,rb,stale,eligible
\* x,y are the timestamps of the members' explicit Money corrections.
Winner == IF y > 0 /\ y >= x THEN b ELSE a
Init ==
  /\ ra = 0 /\ rb = 0 /\ stale = FALSE /\ eligible = TRUE
  /\ a = 1 /\ b = 1 /\ x = 0 /\ y = 0
  /\ linked = FALSE /\ leaf = 2 /\ drift = FALSE
Link ==
  /\ eligible' = (a = b)
  /\ ~linked /\ a = b /\ linked' = TRUE /\ leaf' = a
  /\ UNCHANGED <<a,b,x,y,drift,ra,rb,stale>>
Unlink ==
  /\ linked /\ linked' = FALSE /\ leaf' = a + b
  /\ UNCHANGED <<a,b,x,y,drift,ra,rb,stale,eligible>>
Money(i,t) ==
  /\ t >= x /\ t >= y
  /\ a' = IF i = 1 THEN 3 - a ELSE a
  /\ b' = IF i = 2 THEN 3 - b ELSE b
  /\ x' = IF i = 1 THEN t ELSE x
  /\ y' = IF i = 2 THEN t ELSE y
  /\ leaf' = IF ~linked THEN a' + b'
             ELSE IF i = 2 \/ t = y THEN b' ELSE a'
  /\ UNCHANGED <<linked,drift>>
Notes(i) ==
  /\ linked
  /\ leaf' = Winner
  /\ drift' = (leaf' # leaf)
  /\ UNCHANGED <<a,b,x,y,linked>>
Correct(i,expected) ==
  LET addressed == IF i = 1 THEN ra ELSE rb
  IN /\ addressed < 2 /\ expected = addressed
     /\ ra' = IF i = 1 THEN ra + 1 ELSE ra
     /\ rb' = IF i = 2 THEN rb + 1 ELSE rb
     /\ stale' = (expected # addressed)
     /\ UNCHANGED eligible
     /\ (Notes(i) \/ (\E t \in 1..2 : Money(i,t)))
Next ==
  \/ Link \/ Unlink
  \/ \E i \in 1..2, expected \in 0..2 : Correct(i,expected)
  \/ UNCHANGED <<a,b,x,y,linked,leaf,drift,ra,rb,stale,eligible>>
Addressed == ~stale
Independent == ~drift
Projection == leaf = (IF linked THEN Winner ELSE a + b)
AtLink == eligible
\* Renumber the visible member as 1. Read by either original identity.
Read(i) ==
  LET id == IF linked THEN 1 ELSE i
      revision == IF i = 1 THEN ra ELSE rb
      amount == IF linked THEN leaf ELSE IF i = 1 THEN a ELSE b
  IN <<id,revision,amount>>
Reads ==
  /\ Read(1) = <<1,ra,IF linked THEN Winner ELSE a>>
  /\ Read(2) = <<IF linked THEN 1 ELSE 2,rb,IF linked THEN Winner ELSE b>>
====
