---- MODULE CorrectionLog ----
EXTENDS Naturals, Sequences
VARIABLES facts, log, intent, identity
\* 0 denotes a cleared optional value, 1 and 2 distinct values.
Init == facts = 1 /\ log = <<>> /\ intent = <<>> /\ identity = 1
Patch(value,explicit) ==
  LET updated == IF explicit THEN value ELSE facts
      fields == IF explicit THEN {"notes","money"} ELSE {"money"}
      entry == <<facts,updated,fields>>
  IN /\ Len(log) < 2
     /\ facts' = updated /\ identity' = identity
     /\ log' = Append(log,entry)
     /\ intent' = Append(intent,<<explicit,value>>)
Next ==
  \/ \E value \in 0..2, explicit \in BOOLEAN : Patch(value,explicit)
  \/ UNCHANGED <<facts,log,intent,identity>>
Identity == identity = 1
Evidence ==
  /\ Len(log) = Len(intent)
  /\ \A k \in 1..Len(log) :
    /\ log[k][1] = (IF k = 1 THEN 1 ELSE log[k-1][2])
    /\ log[k][2] = (IF intent[k][1] THEN intent[k][2] ELSE log[k][1])
    /\ ("notes" \in log[k][3]) = intent[k][1] /\ "money" \in log[k][3]
  /\ facts = (IF log = <<>> THEN 1 ELSE log[Len(log)][2])
====
