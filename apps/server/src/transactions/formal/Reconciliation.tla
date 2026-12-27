---- MODULE Reconciliation ----
EXTENDS Naturals
VARIABLES links, separate
Init == links = {} /\ separate = {}
Link(i,j) ==
  /\ i # j /\ i <= 3 /\ j <= 3
  /\ \A p \in links : p \cap {i,j} = {}
  /\ links' = links \cup {{i,j}}
  /\ separate' = separate \ {{i,j}}
Unlink(p) ==
  /\ links' = links \ {p}
  /\ separate' = separate \cup {p}
Next ==
  \/ \E i,j \in 1..4 : Link(i,j)
  \/ \E p \in links : Unlink(p)
  \/ UNCHANGED <<links,separate>>
Ownership == \A p \in links : 4 \notin p
Exclusive == \A p,q \in links : p = q \/ p \cap q = {}
Separate == links \cap separate = {}
Distinct == \A p \in links : \E left,right \in p : left # right
====
