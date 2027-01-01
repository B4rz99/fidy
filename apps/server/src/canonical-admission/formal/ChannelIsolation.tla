---- MODULE ChannelIsolation ----
EXTENDS Naturals
VARIABLES a, b, rotated, restarted, confirmed, denied, wrong, read
Init ==
  /\ a = 0 /\ b = 0 /\ rotated = FALSE /\ restarted = FALSE
  /\ confirmed = 0 /\ denied = FALSE /\ wrong = FALSE /\ read = FALSE
Owner(p) == IF p = 3 THEN 2 ELSE 1
Live(p) == IF p = 1 THEN ~rotated ELSE IF p = 2 THEN rotated ELSE TRUE
Rotate ==
  /\ ~rotated /\ rotated' = TRUE
  /\ UNCHANGED <<a,b,restarted,confirmed,denied,wrong,read>>
Restart ==
  /\ rotated /\ ~restarted /\ restarted' = TRUE
  /\ UNCHANGED <<a,b,rotated,confirmed,denied,wrong,read>>
Write(i) ==
  /\ a' = (IF i = 1 /\ a = 0 THEN i ELSE a)
  /\ b' = (IF i = 2 /\ b = 0 THEN i ELSE b)
  /\ UNCHANGED <<rotated,restarted,confirmed,denied,wrong,read>>
Confirm(p) ==
  /\ Live(p) /\ p = 1 /\ confirmed = 0
  /\ confirmed' = p /\ denied' = rotated
  /\ UNCHANGED <<a,b,rotated,restarted,wrong,read>>
Lookup(p) ==
  /\ Live(p)
  /\ LET result == IF Owner(p) = 1 THEN a ELSE b
         expected == IF p = 3 THEN b ELSE a
     IN /\ wrong' = (wrong \/ result # expected)
        /\ read' = (read \/ (restarted /\ p = 4 /\ result = 1 /\ b = 2))
  /\ denied' = (denied \/ (rotated /\ p = 1))
  /\ UNCHANGED <<a,b,rotated,restarted,confirmed>>
Next ==
  Rotate \/ Restart \/ Write(1) \/ Write(2)
  \/ (\E p \in 1..5 : Confirm(p) \/ Lookup(p))
Scoped == ~wrong /\ a # 2 /\ b # 1
Fenced == ~denied
Bound == confirmed = 0 \/ confirmed = 1
Witness == ~read
====
