-------------------------- MODULE Capacity --------------------------
EXTENDS Naturals
VARIABLES generation, holder, retained, stale
vars == <<generation,holder,retained,stale>>
Init == generation = 0 /\ holder = 0 /\ retained = FALSE /\ stale = FALSE
Available(g) == holder = 0 /\ generation = g
Exact(g,r) == holder = r /\ generation = g+1
Claim(g,r) ==
  /\ Available(g)
  /\ generation' = g+1 /\ holder' = r /\ retained' = FALSE
  /\ stale' = (holder # 0 \/ generation # g)
Settle(g,r) ==
  /\ Exact(g,r)
  /\ retained' = TRUE /\ stale' = (holder # r \/ generation # g+1)
  /\ UNCHANGED <<generation,holder>>
Release(g,r) ==
  /\ Exact(g,r) \/ Available(g)
  /\ holder' = 0 /\ generation' = g+1 /\ retained' = FALSE
  /\ stale' = IF holder = 0 THEN generation # g ELSE holder # r \/ generation # g+1
Expire ==
  /\ holder # 0 /\ holder' = 0 /\ retained' = FALSE
  /\ UNCHANGED <<generation,stale>>
Next ==
  \/ \E g \in 0..2, r \in 1..2 : Claim(g,r) \/ Settle(g,r) \/ Release(g,r)
  \/ Expire \/ UNCHANGED vars
Isolated == ~stale /\ (retained => holder # 0)
Witness == ~(generation = 3 /\ holder = 2 /\ retained)
=============================================================================
