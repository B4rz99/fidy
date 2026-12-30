---- MODULE SeriesConfirmation ----
EXTENDS Naturals, FiniteSets
VARIABLES authorized, initialEligibility, snapshot, current, first, events, eligible
vars == <<authorized,initialEligibility,snapshot,current,first,events,eligible>>
Init == /\ authorized = TRUE /\ initialEligibility = FALSE
         /\ snapshot = 0 /\ current = 0 /\ first = 0 /\ events = 0 /\ eligible = FALSE
Evaluate(owner,comparable,value,announce) ==
  LET fresh == snapshot = 0
  IN /\ owner = 1 /\ comparable
     /\ authorized' = (owner = 1 /\ comparable)
     /\ initialEligibility' = IF first = 0 THEN announce ELSE initialEligibility
     /\ first' = IF first = 0 THEN value ELSE first
     /\ current' = value
     /\ snapshot' = IF fresh THEN value ELSE snapshot
     /\ eligible' = IF fresh THEN announce ELSE eligible
     /\ events' = IF fresh THEN events + 1 ELSE events
Next == (\E o \in {1,2},c \in BOOLEAN,v \in {1,2},a \in BOOLEAN : Evaluate(o,c,v,a)) \/ UNCHANGED vars
Once == events <= 1
Frozen == authorized /\ eligible = initialEligibility /\ snapshot = first /\ (eligible => events = 1)
Witness == ~(snapshot = 1 /\ current = 2 /\ ~eligible)
====
