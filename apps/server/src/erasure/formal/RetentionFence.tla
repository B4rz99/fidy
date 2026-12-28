-------------------------- MODULE RetentionFence --------------------------
EXTENDS Naturals
VARIABLES expired, pending, stored, forgotten, phase, queued, late, unauthorized
vars == <<expired,pending,stored,forgotten,phase,queued,late,unauthorized>>
Init ==
  /\ expired = FALSE /\ pending = FALSE /\ stored = FALSE /\ forgotten = FALSE
  /\ phase = 0 /\ queued = FALSE /\ late = FALSE /\ unauthorized = FALSE
Start ==
  /\ ~expired /\ phase = 0
  /\ pending' = TRUE
  /\ UNCHANGED <<expired,stored,forgotten,phase,queued,late,unauthorized>>
Finish ==
  /\ pending /\ stored' = TRUE /\ pending' = FALSE
  /\ UNCHANGED <<expired,forgotten,phase,queued,late,unauthorized>>
Expire ==
  /\ expired' = TRUE
  /\ UNCHANGED <<pending,stored,forgotten,phase,queued,late,unauthorized>>
Dispose ==
  /\ expired
  /\ ~pending
  /\ stored' = FALSE /\ forgotten' = TRUE
  /\ UNCHANGED <<expired,pending,phase,queued,late,unauthorized>>
Advance ==
  /\ phase < 3 /\ phase' = phase + 1
  /\ UNCHANGED <<expired,pending,stored,forgotten,queued,late,unauthorized>>
Offer ==
  /\ phase = 0
  /\ queued' = TRUE /\ late' = (phase # 0)
  /\ UNCHANGED <<expired,pending,stored,forgotten,phase,unauthorized>>
Consume ==
  /\ queued
  /\ phase = 0
  /\ unauthorized' = (phase # 0)
  /\ UNCHANGED <<expired,pending,stored,forgotten,phase,queued,late>>
Next == Start \/ Finish \/ Expire \/ Dispose \/ Advance \/ Offer \/ Consume \/ UNCHANGED vars
Custody == forgotten => ~pending /\ ~stored
NoOffer == ~late
Authority == ~unauthorized
Witness == ~(forgotten /\ queued /\ phase = 3)
=============================================================================
