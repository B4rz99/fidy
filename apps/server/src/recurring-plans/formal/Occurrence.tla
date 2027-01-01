---- MODULE Occurrence ----
EXTENDS Naturals, FiniteSets
VARIABLES dates, moved, linked, effective, history, closed
vars == <<dates,moved,linked,effective,history,closed>>
Init == /\ dates = {} /\ moved = FALSE /\ linked = {} /\ effective = {1}
        /\ history = {} /\ closed = FALSE
Clamp(d,last) == IF d > last THEN last ELSE d
Project == /\ dates = {}
           /\ \E last \in {28,29,30,31} : dates' = {Clamp(d,last) : d \in {30,31}}
           /\ UNCHANGED <<moved,linked,effective,history,closed>>
Move == /\ dates # {} /\ ~closed /\ moved' = ~moved
        /\ UNCHANGED <<dates,linked,effective,history,closed>>
Match(d,t) == /\ d \in dates /\ ~closed /\ linked = {} /\ t \in effective
              /\ linked' = {<<d,t>>} /\ UNCHANGED <<dates,moved,effective,history,closed>>
Delete == /\ effective' = {} /\ linked' = {} /\ UNCHANGED <<dates,moved,history,closed>>
Close == /\ ~closed /\ closed' = TRUE /\ history' = linked
         /\ UNCHANGED <<dates,moved,linked,effective>>
Next == Project \/ Move \/ Delete \/ Close \/ (\E d \in dates,t \in {1,2}: Match(d,t)) \/ UNCHANGED vars
Owner == linked \subseteq (dates \X effective)
Identity == Cardinality(linked) <= 1 /\ history \subseteq (dates \X {1})
Calendar == dates \in {{},{28},{29},{30},{30,31}}
Witness == ~(closed /\ moved /\ history # {} /\ linked = {} /\ dates = {29})
====
