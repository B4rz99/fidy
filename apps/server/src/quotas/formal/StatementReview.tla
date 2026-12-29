-------------------------- MODULE StatementReview --------------------------
EXTENDS Naturals
VARIABLES pending, recorded, holder, restored, rival
vars == <<pending, recorded, holder, restored, rival>>
Rows == {1,2}
Init ==
  /\ pending = Rows /\ recorded = {} /\ holder = 1
  /\ restored = FALSE /\ rival = FALSE
Decide(row, capture) ==
  /\ row \in pending
  /\ pending' = pending \ {row}
  /\ recorded' = IF capture THEN recorded \cup {row} ELSE recorded
  /\ holder' = IF pending' = {} /\ recorded' = {} THEN 0 ELSE 1
  /\ UNCHANGED <<restored, rival>>
Restore(row) ==
  /\ row \notin (pending \cup recorded)
  /\ holder # 2
  /\ pending' = pending \cup {row}
  /\ holder' = 1
  /\ restored' = TRUE
  /\ UNCHANGED <<recorded, rival>>
AdmitOther ==
  /\ holder = 0
  /\ holder' = 2 /\ rival' = TRUE
  /\ UNCHANGED <<pending, recorded, restored>>
Next ==
  \/ (\E row \in Rows : Restore(row) \/ Decide(row, TRUE) \/ Decide(row, FALSE))
  \/ AdmitOther \/ UNCHANGED vars
Reserved == (holder = 1) = (pending # {} \/ recorded # {})
Exclusive == rival => holder = 2
Witness == ~(restored /\ recorded # {} /\ pending = {})
=============================================================================
