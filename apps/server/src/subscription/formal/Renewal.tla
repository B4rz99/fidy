---- MODULE Renewal ----
EXTENDS Naturals, FiniteSets
VARIABLES day, phase, sends, stopped, paid, invalid
vars == <<day,phase,sends,stopped,paid,invalid>>
Init == /\ day = 0 /\ phase = "idle" /\ sends = 0
        /\ stopped = FALSE /\ paid = FALSE /\ invalid = FALSE
Open == day < 3 /\ ~paid /\ ~stopped
Arm == /\ Open /\ day >= sends /\ sends < 3 /\ phase \in {"idle","failed"}
       /\ phase' = "armed" /\ UNCHANGED <<day,sends,stopped,paid,invalid>>
Dispatch == /\ phase = "armed" /\ day < 3
            /\ invalid' = (day >= 3)
            /\ UNCHANGED <<day,phase,sends,stopped,paid>>
Claim == /\ phase = "armed" /\ Open
         /\ sends' = sends + 1 /\ phase' = "sent"
         /\ invalid' = (stopped \/ paid \/ day >= 3 \/ day < sends)
         /\ UNCHANGED <<day,stopped,paid>>
Decline == /\ phase = "sent" /\ phase' = "failed"
           /\ UNCHANGED <<day,sends,stopped,paid,invalid>>
Approve == /\ sends > 0 /\ paid' = TRUE
           /\ UNCHANGED <<day,phase,sends,stopped,invalid>>
Stop == /\ stopped' = TRUE /\ UNCHANGED <<day,phase,sends,paid,invalid>>
Tick == /\ day < 4 /\ day' = day + 1 /\ UNCHANGED <<phase,sends,stopped,paid,invalid>>
Next == Arm \/ Dispatch \/ Claim \/ Decline \/ Approve \/ Stop \/ Tick \/ UNCHANGED vars
Boundary == ~invalid
Bounded == sends <= 3 /\ sends <= day + 1
Evidence == paid => sends > 0
Witness == ~(paid /\ stopped /\ sends = 3 /\ day = 4)
====
