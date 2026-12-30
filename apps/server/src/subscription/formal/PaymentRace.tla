---- MODULE PaymentRace ----
EXTENDS Naturals, FiniteSets
VARIABLES paid, current, refund, cancelled, erase, sends, bad
vars == <<paid,current,refund,cancelled,erase,sends,bad>>
Init == /\ paid = {} /\ current = 0 /\ refund = "none"
        /\ cancelled = FALSE /\ erase = "open" /\ sends = 0 /\ bad = FALSE
End(i) == IF i = 3 THEN 2 ELSE IF i = 0 THEN 0 ELSE 1
Approve(i) == /\ erase # "gone" /\ paid' = paid \cup {i}
              /\ current' = IF End(i) > End(current) THEN i ELSE current
              /\ UNCHANGED <<refund,cancelled,erase,sends,bad>>
Accept == /\ refund = "none" /\ erase = "open"
          /\ refund' = "ready" /\ bad' = (erase # "open")
          /\ UNCHANGED <<paid,current,cancelled,erase,sends>>
Claim == /\ refund = "ready" /\ erase # "gone"
         /\ sends' = sends+1 /\ refund' = "unknown"
         /\ bad' = (erase = "gone")
         /\ UNCHANGED <<paid,current,cancelled,erase>>
Resolve == /\ refund = "unknown" /\ refund' = "verified"
           /\ UNCHANGED <<paid,current,cancelled,erase,sends,bad>>
Cancel == /\ cancelled' = TRUE /\ UNCHANGED <<paid,current,refund,erase,sends,bad>>
Drain == /\ erase = "open" /\ erase' = "draining"
         /\ UNCHANGED <<paid,current,refund,cancelled,sends,bad>>
Purge == /\ erase = "draining" /\ refund \in {"none","verified"} /\ erase' = "gone"
         /\ UNCHANGED <<paid,current,refund,cancelled,sends,bad>>
Next == (\E i \in 1..3: Approve(i)) \/ Accept \/ Claim \/ Resolve \/ Cancel \/ Drain \/ Purge \/ UNCHANGED vars
Latest == (current = 0 \/ current \in paid) /\ (\A i \in paid: End(current) >= End(i))
Custody == ~bad /\ sends <= 1 /\ (erase = "gone" => refund \in {"none","verified"})
Witness == ~(paid = {1,2,3} /\ cancelled /\ erase = "gone" /\ refund = "verified")
====
