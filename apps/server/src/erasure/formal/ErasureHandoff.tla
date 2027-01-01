--------------------------- MODULE ErasureHandoff ---------------------------
EXTENDS Naturals
VARIABLES safe, inspected, sample, mail, purged
vars == <<safe,inspected,sample,mail,purged>>
Init ==
  /\ safe \in BOOLEAN /\ inspected = FALSE /\ sample = "published"
  /\ mail = {} /\ purged = FALSE
Inspect(written) ==
  /\ ~inspected
  /\ safe \/ written
  /\ inspected' = TRUE
  /\ sample' = IF ~safe /\ written THEN "removing" ELSE sample
  /\ UNCHANGED <<safe,mail,purged>>
Remove ==
  /\ sample = "removing" /\ sample' = "absent"
  /\ UNCHANGED <<safe,inspected,mail,purged>>
Transfer(rows) ==
  /\ 3 \notin mail
  /\ rows = 1..3
  /\ mail' = mail \cup rows
  /\ UNCHANGED <<safe,inspected,sample,purged>>
Purge ==
  /\ inspected /\ sample # "removing" /\ 3 \in mail
  /\ purged' = TRUE
  /\ UNCHANGED <<safe,inspected,sample,mail>>
Next ==
  \/ \E ok \in BOOLEAN : Inspect(ok)
  \/ \E rows \in SUBSET (1..3) : Transfer(rows)
  \/ Remove \/ Purge \/ UNCHANGED vars
Anonymous == purged => safe \/ sample = "absent"
Contiguous == 3 \in mail => mail = 1..3
Witness == ~(purged /\ ~safe)
=============================================================================
