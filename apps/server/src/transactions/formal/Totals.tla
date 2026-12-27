---- MODULE Totals ----
EXTENDS Integers
VARIABLES left, right, first, second, early, late
\* Two retained contributions in one Currency and direction. Zero means absent.
\* Each interval is two clock ticks, with zero the shared boundary.
Init ==
  /\ left = 0 /\ right = 0 /\ first = 0 /\ second = 0
  /\ early = 0 /\ late = 0
Prior(value,time) == IF time < 0 THEN value ELSE 0
Replace(id,value,time) ==
  LET old == IF id = 1 THEN left ELSE right
      stamp == IF id = 1 THEN first ELSE second
      before == IF time \div 2 < 0 THEN value ELSE 0
  IN /\ left' = IF id = 1 THEN value ELSE left
     /\ right' = IF id = 2 THEN value ELSE right
     /\ first' = IF id = 1 THEN time ELSE first
     /\ second' = IF id = 2 THEN time ELSE second
     /\ early' = early - Prior(old,stamp) + before
     /\ late' = late - (old - Prior(old,stamp)) + (value - before)
Next == \E id \in 1..2, value \in 0..2, time \in -2..1 : Replace(id,value,time)
Additive == early + late = left + right
Rebuilt == early = Prior(left,first) + Prior(right,second)
====
