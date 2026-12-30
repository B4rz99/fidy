---- MODULE BudgetMonth ----
EXTENDS Naturals, FiniteSets
VARIABLES month, currency, prior, amount, latch, low, high
vars == <<month,currency,prior,amount,latch,low,high>>
Init == /\ month = 1 /\ currency = 1 /\ prior = 1
        /\ amount = 0 /\ latch = 0 /\ low = 0 /\ high = 0
Refresh(value,unit,outflow) ==
  LET total == IF unit = currency /\ outflow THEN value ELSE 0
      rank == IF total >= 10 THEN 2 ELSE IF total >= 8 THEN 1 ELSE 0
  IN /\ amount' = total
     /\ low' = IF rank >= 1 /\ latch = 0 THEN low+1 ELSE low
     /\ high' = IF rank = 2 /\ latch < 2 THEN high+1 ELSE high
     /\ latch' = IF rank > latch THEN rank ELSE latch
     /\ UNCHANGED <<month,currency,prior>>
Advance == /\ month = 1 /\ month' = 2 /\ currency' \in {1,2} /\ prior' = currency
           /\ amount' = 0 /\ latch' = 0 /\ low' = 0 /\ high' = 0
Next == Advance \/ (\E v \in {0,7,8,10}, c \in {1,2}, o \in BOOLEAN : Refresh(v,c,o))
Once == low <= 1 /\ high <= low /\ latch = low + high
Covered == (amount >= 8 => low = 1) /\ (amount >= 10 => high = 1)
History == prior = 1
Witness == ~(month = 2 /\ currency = 2 /\ amount = 0 /\ high = 1)
====
