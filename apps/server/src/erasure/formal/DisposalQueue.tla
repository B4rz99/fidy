------------------------ MODULE DisposalQueue ------------------------
EXTENDS Naturals
VARIABLES ready, delayed, removed, failed
vars == <<ready, delayed, removed, failed>>
Init ==
  /\ ready = {1,2} /\ delayed = {} /\ removed = {} /\ failed = FALSE
\* One position represents a whole page. Page 1 stays unavailable.
Sweep ==
  /\ ready # {}
  /\ IF 1 \in ready /\ (~failed \/ 2 \notin ready)
        THEN /\ delayed' = delayed \cup {1}
             /\ ready' = ready \ {1}
             /\ failed' = TRUE
             /\ UNCHANGED removed
        ELSE /\ removed' = removed \cup {2}
             /\ ready' = ready \ {2}
             /\ UNCHANGED <<delayed,failed>>
Tick ==
  /\ delayed # {}
  /\ ready' = ready \cup delayed /\ delayed' = {}
  /\ UNCHANGED <<removed,failed>>
Next == Sweep \/ Tick \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Sweep)
Safe == 1 \notin removed
Progress == <>(2 \in removed)
======================================================================
