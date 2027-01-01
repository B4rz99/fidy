---- MODULE CursorRestart ----
EXTENDS Naturals, Sequences
VARIABLES a,b,revision,token,position,seen,done
\* Page size one. Moving the first row down or the second up crosses the cursor.
Init ==
  /\ a = 2 /\ b = 1 /\ revision = 1
  /\ token = 0 /\ position = 0 /\ seen = <<>> /\ done = FALSE
Change(i) ==
  /\ revision < 3 /\ ~done
  /\ a' = IF i = 1 THEN 0 ELSE a
  /\ b' = IF i = 2 THEN 3 ELSE b
  /\ revision' = revision + 1
  /\ UNCHANGED <<token,position,seen,done>>
Fetch ==
  LET reset == token # revision
      eligibleA == reset \/ a < position
      eligibleB == reset \/ b < position
      first == eligibleA /\ (~eligibleB \/ a > b)
      prior == IF reset THEN <<>> ELSE seen
      row == IF first THEN <<"A",revision>> ELSE <<"B",revision>>
  IN /\ ~done
     /\ seen' = IF eligibleA \/ eligibleB THEN Append(prior,row) ELSE prior
     /\ position' = IF first THEN a ELSE b
     /\ token' = revision
     /\ done' = ~(eligibleA /\ eligibleB)
     /\ UNCHANGED <<a,b,revision>>
Next ==
  \/ Fetch
  \/ \E i \in 1..3 : Change(i)
  \/ UNCHANGED <<a,b,revision,token,position,seen,done>>
Expected == IF a > b THEN <<<<"A",revision>>,<<"B",revision>>>>
            ELSE <<<<"B",revision>>,<<"A",revision>>>>
Coherent == token # revision \/ seen = SubSeq(Expected,1,Len(seen))
Exhausted == ~done \/ seen = Expected
====
