-------------------------- MODULE Allowance --------------------------
EXTENDS Naturals, FiniteSets
VARIABLES pro, accepted, charged, units, dispatch
vars == <<pro,accepted,charged,units,dispatch>>
Init == pro = FALSE /\ accepted = {} /\ charged = {} /\ units = 0 /\ dispatch = {}
Switch ==
  /\ pro' = ~pro /\ UNCHANGED <<accepted,charged,units,dispatch>>
Accept(id,saved) ==
  /\ id \notin accepted
  /\ pro \/ units < 2
  /\ saved
  /\ accepted' = IF saved THEN accepted \cup {id} ELSE accepted
  /\ charged' = IF pro \/ ~saved THEN charged ELSE charged \cup {id}
  /\ units' = IF pro \/ ~saved THEN units ELSE units + 1
  /\ dispatch' = dispatch \cup {id}
  /\ UNCHANGED pro
Next == Switch \/ (\E id \in 1..3, saved \in BOOLEAN : Accept(id,saved)) \/ UNCHANGED vars
Limit == units <= 2
Once == units = Cardinality(charged)
Proof == dispatch \subseteq accepted
Witness == ~(units = 2 /\ ~pro /\ accepted = 1..3)
=============================================================================
