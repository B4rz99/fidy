---- MODULE Groups ----
EXTENDS Naturals
VARIABLES second, drift
Financial == {"money","direction","occurredAt"}
Descriptive == {"categoryId","counterparty","notes"}
Fields == Financial \cup Descriptive
\* Member 1 is visible. The set names all fields sourced from member 2.
Fallback(statement,decisions) ==
  {f \in Fields : IF f \in {"money","direction","occurredAt"} THEN statement ELSE f \in decisions}
Init ==
  \E s \in BOOLEAN, d \in SUBSET Descriptive :
    /\ second = Fallback(s,d)
    /\ drift = (second # (IF s THEN Financial \cup d ELSE d))
Edit(i,f) ==
  /\ second' = IF i = 2 THEN second \cup {f} ELSE second \ {f}
  /\ drift' = ((f \in second') # (i = 2)
               \/ (\E g \in Fields : g # f /\ (g \in second') # (g \in second)))
Next == \E i \in 1..2, f \in Fields : Edit(i,f)
IndependentFields == ~drift
====
