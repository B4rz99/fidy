---- MODULE SourceRecovery ----
EXTENDS Naturals, FiniteSets
VARIABLES saved, charges, linked, pending, acknowledged, failed, recovered
vars == <<saved,charges,linked,pending,acknowledged,failed,recovered>>
Init ==
  /\ saved = {4,5} /\ charges = 0 /\ linked = FALSE
  /\ pending = FALSE /\ acknowledged = FALSE
  /\ failed = FALSE /\ recovered = FALSE
Deliver(i) ==
  /\ ~failed
  /\ i \notin saved
  /\ saved' = saved \cup {i}
  /\ charges' = charges + 1
  /\ pending' = (pending \/ i = 2)
  /\ UNCHANGED <<linked,acknowledged,failed,recovered>>
Link ==
  /\ ~failed /\ 1 \in saved /\ 2 \in saved
  /\ linked' = TRUE
  /\ UNCHANGED <<saved,charges,pending,acknowledged,failed,recovered>>
Fail ==
  /\ pending /\ ~failed /\ ~recovered
  /\ failed' = TRUE /\ pending' = pending
  /\ UNCHANGED <<saved,charges,linked,acknowledged,recovered>>
Restart ==
  /\ failed /\ failed' = FALSE /\ recovered' = TRUE
  /\ UNCHANGED <<saved,charges,linked,pending,acknowledged>>
Ack ==
  /\ ~failed /\ pending /\ acknowledged' = TRUE
  /\ UNCHANGED <<saved,charges,linked,pending,failed,recovered>>
Release ==
  /\ ~failed /\ pending /\ acknowledged
  /\ pending' = FALSE
  /\ UNCHANGED <<saved,charges,linked,acknowledged,failed,recovered>>
Next ==
  (\E i \in 1..3 : Deliver(i)) \/ Link \/ Fail \/ Restart \/ Ack \/ Release \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Restart) /\ WF_vars(Release)
Once == charges = Cardinality(saved) - 2
Retained == 2 \in saved /\ ~acknowledged => pending
Provenance == 4 \in saved /\ 5 \in saved /\ (linked => (1 \in saved /\ 2 \in saved))
Drain == (pending /\ acknowledged) ~> ~pending
Witness == ~(recovered /\ linked /\ 3 \in saved /\ acknowledged /\ ~pending)
====
