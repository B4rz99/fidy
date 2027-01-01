---- MODULE Patch ----
EXTENDS Naturals
VARIABLES before, supplied, values, after, recorded
Fields == {"money","direction","occurredAt","categoryId","counterparty","notes"}
\* Each group has two abstract values. Include explicit writes equal to the old value.
Init ==
  /\ before \in {{},Fields}
  /\ supplied \in (SUBSET Fields) \ {{}}
  /\ values \in SUBSET supplied
  /\ after = (before \ supplied) \cup values
  /\ recorded = supplied
Next == UNCHANGED <<before,supplied,values,after,recorded>>
Exact == recorded = supplied /\ after \subseteq Fields
         /\ \A f \in Fields : (f \in after) = (IF f \in supplied THEN f \in values ELSE f \in before)
====
