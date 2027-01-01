---- MODULE Disclosure ----
EXTENDS Naturals
VARIABLES grants, pending, revised, deniedLeak, foreign
Users == {1,2}
Checks == {"valid","scope","consent","active"}
Allowed == "valid" \in grants /\ "scope" \in grants /\ "consent" \in grants /\ "active" \in grants
\* Both stores have the same local ID and retry key.
Records == {<<1,1>>,<<2,1>>}
Init ==
  /\ grants = Checks /\ pending = 0 /\ revised = {}
  /\ deniedLeak = FALSE /\ foreign = FALSE
Change(g) ==
  /\ grants' = g
  /\ UNCHANGED <<pending,revised,deniedLeak,foreign>>
Begin(u) ==
  /\ pending = 0 /\ Allowed /\ pending' = u
  /\ UNCHANGED <<grants,revised,deniedLeak,foreign>>
Finish(owner,op) ==
  LET permitted == Allowed /\ owner = pending
      result == IF permitted THEN {<<owner,1>>} ELSE {}
      changed == IF op = "edit" /\ permitted THEN {owner} ELSE {}
      listed == {r \in Records : r[1] = pending}
      output == IF op = "list" /\ Allowed THEN listed ELSE result
  IN /\ pending # 0 /\ pending' = 0
     /\ revised' = revised \cup changed
     /\ deniedLeak' = (grants # Checks /\ (output # {} \/ revised' # revised))
     /\ foreign' = (~((revised' \ revised) \subseteq {pending}) \/ (\E r \in output : r[1] # pending))
     /\ UNCHANGED grants
Next ==
  \/ \E g \in SUBSET Checks : Change(g)
  \/ \E u \in Users : Begin(u)
  \/ \E owner \in Users, op \in {"read","list","edit","replay"} : Finish(owner,op)
AuthorizedNow == ~deniedLeak
Isolated == ~foreign
====
