------------------------- MODULE SignupRefusal -------------------------
EXTENDS Naturals
\* firstClosed is a history variable for checking traces, never a stored receipt.
VARIABLES offer, delivery, receipt, firstClosed, user, grant, proof
vars == <<offer, delivery, receipt, firstClosed, user, grant, proof>>
Init ==
  /\ offer = 1 /\ delivery = 1 /\ receipt = 0 /\ firstClosed = FALSE
  /\ user = 0 /\ grant = 0 /\ proof = 0
Decline ==
  /\ offer = 1 /\ user = 0
  /\ firstClosed' = TRUE /\ offer' = 0 /\ delivery' = 0 /\ receipt' = 0
  /\ UNCHANGED <<user, grant, proof>>
Restart ==
  /\ offer = 0 /\ user = 0
  /\ offer' = 2 /\ delivery' = 2
  /\ UNCHANGED <<firstClosed, receipt, user, grant, proof>>
Accept(reply) ==
  /\ user = 0 /\ offer # 0 /\ reply = delivery
  /\ user' = offer /\ grant' = offer /\ proof' = reply
  /\ UNCHANGED <<offer, delivery, receipt, firstClosed>>
Next ==
  \/ Decline \/ Restart
  \/ \E reply \in 1..2 : Accept(reply)
  \/ UNCHANGED vars
NoUser == firstClosed => user # 1
NoGrant == firstClosed => grant # 1
NoReceipt == receipt = 0
Clean == firstClosed => offer # 1 /\ delivery # 1
NoReuse == firstClosed => proof # 1
Authorized == user = grant /\ grant = proof
RestartWitness == ~(firstClosed /\ user = 2)
=========================================================================
