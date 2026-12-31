---- MODULE HostedBatch ----
EXTENDS Naturals
VARIABLES phase, authorized, claimed, left, right, audits
vars == <<phase,authorized,claimed,left,right,audits>>
Init ==
  /\ phase = "review" /\ authorized = FALSE /\ claimed = FALSE
  /\ left = 0 /\ right = 0 /\ audits = 0

Confirm(valid,saved) ==
  /\ phase = "review"
  /\ authorized' = valid /\ claimed' = (valid /\ saved)
  /\ phase' = IF valid /\ saved THEN "held" ELSE "refused"
  /\ UNCHANGED <<left,right,audits>>

Stage ==
  /\ phase = "held" /\ phase' = "first"
  /\ UNCHANGED <<authorized,claimed,left,right,audits>>

Commit ==
  /\ phase = "first" /\ phase' = "done"
  /\ left' = 1 /\ right' = 1 /\ audits' = 2
  /\ UNCHANGED <<authorized,claimed>>

Abort ==
  /\ phase = "first" /\ phase' = "aborted"
  /\ left' = 0 /\ right' = 0 /\ audits' = 0
  /\ claimed' = FALSE /\ UNCHANGED authorized

Next == (\E v,s \in BOOLEAN : Confirm(v,s)) \/ Stage \/ Commit \/ Abort \/ UNCHANGED vars
Permission == phase \in {"held","first","done"} => authorized /\ claimed
Atomic == (phase = "aborted" => ~claimed) /\ left = right /\ audits = left + right /\ (left = 1 <=> phase = "done")
Witness == phase # "done"
RollbackWitness == phase # "aborted"
====
