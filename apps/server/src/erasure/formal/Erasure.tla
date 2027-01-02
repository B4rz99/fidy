--------------------------- MODULE Erasure ---------------------------
EXTENDS Naturals
\* One subject with one outstanding upload and one unaffected neighbour.
VARIABLES late, phase, authority, cases, pending, owners, privateData, neighbour,
          horizon, expired
vars == <<late, phase, authority, cases, pending, owners, privateData, neighbour,
          horizon, expired>>
Init ==
  /\ late = FALSE /\ phase = 0 /\ authority = "none" /\ cases = 0
  /\ pending = TRUE /\ owners = 0 /\ privateData = TRUE /\ neighbour = TRUE
  /\ horizon = FALSE /\ expired = 0
Request(proof) ==
  /\ phase = 0 /\ proof \in {"fresh","lapsed"}
  /\ phase' = 1 /\ authority' = proof /\ cases' = cases + 1
  /\ UNCHANGED <<late, pending, owners, privateData, neighbour, horizon, expired>>
Upload ==
  /\ phase = 0 /\ pending' = TRUE
  /\ late' = (phase > 0)
  /\ UNCHANGED <<phase, authority, cases, owners, privateData, neighbour, horizon, expired>>
Drain ==
  /\ pending /\ pending' = FALSE
  /\ UNCHANGED <<late, phase, authority, cases, owners, privateData, neighbour, horizon, expired>>
Seal(n) ==
  /\ phase = 1 /\ ~pending /\ n = 5
  /\ owners' = n /\ phase' = 2
  /\ UNCHANGED <<late, authority, cases, pending, privateData, neighbour, horizon, expired>>
Purge(target,ack) ==
  /\ phase = 2 /\ target = "subject"
  /\ privateData' = FALSE /\ neighbour' = (target # "other")
  /\ phase' = IF ack THEN 3 ELSE 2
  /\ UNCHANGED <<late, authority, cases, pending, owners, horizon, expired>>
\* External closure, release, retirement. Custody checks the first transition.
Advance ==
  /\ phase \in 3..5 /\ phase' = phase + 1
  /\ UNCHANGED <<late, authority, cases, pending, owners, privateData, neighbour, horizon, expired>>
Deadline ==
  /\ phase >= 3 /\ horizon' = TRUE
  /\ UNCHANGED <<late, phase, authority, cases, pending, owners, privateData, neighbour, expired>>
Expire ==
  /\ phase = 6 /\ horizon /\ expired < 3 /\ expired' = expired + 1
  /\ UNCHANGED <<late, phase, authority, cases, pending, owners, privateData, neighbour, horizon>>
Forget ==
  /\ phase = 6 /\ expired = 3 /\ phase' = 7
  /\ UNCHANGED <<late, authority, cases, pending, owners, privateData, neighbour, horizon, expired>>
Next ==
  \/ \E proof \in {"fresh","lapsed","stale","foreign","renewed"} : Request(proof)
  \/ Upload \/ Drain \/ Advance \/ Deadline \/ Expire \/ Forget
  \/ \E n \in 0..5 : Seal(n)
  \/ \E t \in {"subject","other"}, ack \in BOOLEAN : Purge(t,ack)
  \/ UNCHANGED vars
Fenced == ~late
Bound == cases <= 1 /\ (phase > 0 => authority \in {"fresh","lapsed"})
Sealed == phase >= 2 => ~pending /\ owners = 5
Isolated == neighbour /\ (phase >= 3 => ~privateData)
Protected == (expired > 0 => phase >= 6 /\ horizon) /\ (phase = 7 => expired = 3)
LostAckWitness == ~(phase = 2 /\ ~privateData)
ExpiryWitness == phase # 7
======================================================================
