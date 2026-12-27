---- MODULE Rollback ----
EXTENDS Naturals, Sequences
VARIABLES operation, step, staged, durable, outcome
\* Tokens represent changes relative to an arbitrary committed baseline.
Capture == <<"movement","source","leaf","bucket","digit","quota","audit","receipt","usage">>
Batch == <<"facts1","revision1","history1","leaf1","facts2","revision2","history2","leaf2","bucket","digit">>
Plan == IF operation = "capture" THEN Capture ELSE Batch
Required ==
  IF operation = "capture"
  THEN {"movement","source","leaf","bucket","digit","quota","audit","receipt","usage"}
  ELSE {"facts1","revision1","history1","leaf1","facts2","revision2","history2","leaf2","bucket","digit"}
Init ==
  /\ operation \in {"capture","batch"}
  /\ step = 0 /\ staged = {} /\ durable = {} /\ outcome = "open"
Write ==
  /\ outcome = "open" /\ step < Len(Plan)
  /\ step' = step + 1 /\ staged' = staged \cup {Plan[step + 1]}
  /\ durable' = durable
  /\ UNCHANGED <<operation,outcome>>
Fail ==
  /\ outcome = "open" /\ outcome' = "aborted"
  /\ staged' = {} /\ durable' = {}
  /\ UNCHANGED <<operation,step>>
Publish ==
  /\ outcome = "open" /\ step = Len(Plan)
  /\ outcome' = "committed" /\ durable' = staged /\ staged' = {}
  /\ UNCHANGED <<operation,step>>
Next == Write \/ Fail \/ Publish \/ UNCHANGED <<operation,step,staged,durable,outcome>>
Invisible == outcome # "open" \/ durable = {}
Restored == outcome # "aborted" \/ (durable = {} /\ staged = {})
Complete == outcome # "committed" \/ durable = Required
====
