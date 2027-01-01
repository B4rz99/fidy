---- MODULE Presentation ----
EXTENDS Naturals
VARIABLES facts, leaf, phase
\* Each bit represents one of two values of a field group.
Financial == {"money","direction","occurredAt"}
Details == {"categoryId","counterparty","notes"}
Fields == Financial \cup Details
Init == facts = {} /\ leaf = {} /\ phase = "ready"
Correct(f) ==
  /\ facts' = IF f \in facts THEN facts \ {f} ELSE facts \cup {f}
  /\ leaf' = IF phase # "ready" THEN leaf
             ELSE IF f \in leaf THEN leaf \ {f} ELSE leaf \cup {f}
  /\ phase' = IF phase = "ready" THEN "ready" ELSE "dirty"
Start ==
  /\ phase \in {"dirty","ready"} /\ phase' = "copying"
  /\ leaf' = facts \cap Financial /\ UNCHANGED facts
Finish ==
  /\ phase = "copying" /\ phase' = "ready"
  /\ leaf' = leaf \cup (facts \cap Details) /\ UNCHANGED facts
Next == Start \/ Finish \/ (\E f \in Fields : Correct(f))
Detail == IF phase = "ready" THEN leaf ELSE facts
History == IF phase # "ready" THEN facts ELSE leaf
Search == IF phase \in {"dirty","copying"} THEN facts ELSE leaf
Fresh == phase # "ready" \/ leaf = facts
Consistent == Detail = facts /\ History = facts /\ Search = facts
\* Compare one authorized candidate under a positive or negative field filter.
Match(row,f,value) == IF (f \in row) = value THEN {row} ELSE {}
Filtered ==
  \A f \in Fields, value \in BOOLEAN :
    LET expected == Match(facts,f,value)
        session == Match(History,f,value)
        credential == Match(Search,f,value)
    IN session = expected /\ credential = expected
====
