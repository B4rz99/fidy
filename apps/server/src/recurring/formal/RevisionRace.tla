---- MODULE RevisionRace ----
EXTENDS Naturals, FiniteSets
VARIABLES facts, linked, saved, pending, dirty, spent, latch, confirmations, stale
vars == <<facts,linked,saved,pending,dirty,spent,latch,confirmations,stale>>
Total(f,l) == IF l THEN f[1] ELSE f[1]+f[2]
Init == /\ facts = <<4,4>> /\ linked = FALSE /\ saved = 8 /\ pending = FALSE
        /\ spent = 8 /\ latch = 8 /\ confirmations = 0 /\ dirty = FALSE /\ stale = FALSE
Edit(f,l) ==
  LET t == Total(f,l) IN
  /\ facts' = f /\ linked' = l /\ spent' = t /\ dirty' = pending
  /\ latch' = IF t > latch THEN t ELSE latch
  /\ UNCHANGED <<saved,pending,confirmations,stale>>
Read == /\ saved' = spent /\ pending' = TRUE /\ dirty' = FALSE
        /\ UNCHANGED <<facts,linked,spent,latch,confirmations,stale>>
Publish(comparable) ==
  /\ pending /\ ~dirty /\ pending' = FALSE /\ stale' = (dirty \/ saved # spent)
  /\ confirmations' = IF comparable /\ confirmations = 0 THEN confirmations+1 ELSE confirmations
  /\ UNCHANGED <<facts,linked,saved,spent,latch,dirty>>
Next == (\E i \in 1..2,v \in {0,4,6}: Edit([facts EXCEPT ![i] = v],linked))
        \/ Edit(facts,~linked) \/ Read \/ (\E c \in BOOLEAN: Publish(c)) \/ UNCHANGED vars
Projection == ~stale /\ spent = Total(facts,linked)
Threshold == latch >= spent /\ latch >= 8 /\ confirmations <= 1
Witness == ~(confirmations = 1 /\ linked /\ latch = 12 /\ spent = 0)
====
