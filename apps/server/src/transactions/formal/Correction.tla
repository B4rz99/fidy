---- MODULE Correction ----
EXTENDS Naturals
VARIABLES a,b,history,stale,stepOK
Init == a = 0 /\ b = 0 /\ history = 0 /\ stale = FALSE /\ stepOK = TRUE
Commit(member,expected) ==
  LET current == IF member = 1 THEN a ELSE b
  IN /\ current < 2 /\ expected = current
     /\ a' = IF member = 1 THEN a + 1 ELSE a
     /\ b' = IF member = 2 THEN b + 1 ELSE b
     /\ history' = history + 1
     /\ stepOK' = (IF member = 1 THEN a' - a = 1 /\ b' = b ELSE b' - b = 1 /\ a' = a)
     /\ stale' = (expected # current)
Next ==
  \/ \E member \in 1..2, expected \in 0..2 : Commit(member,expected)
  \/ UNCHANGED <<a,b,history,stale,stepOK>>
Fresh == ~stale
Atomic == history = a + b
SingleStep == stepOK
====
