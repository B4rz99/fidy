---- MODULE Settlement ----
EXTENDS Naturals, FiniteSets
VARIABLES phase, terms, price, sends, verified, cancelled, day, bad
vars == <<phase,terms,price,sends,verified,cancelled,day,bad>>
Init == /\ phase = <<"armed","idle","idle">> /\ terms = <<1,0,0>>
        /\ price = 1 /\ sends = <<0,0,0>> /\ verified = {}
        /\ cancelled = FALSE /\ day = 0 /\ bad = FALSE
Attempts == 1..3
Paid == \E i \in Attempts: phase[i] = "paid"
Allowed == ~cancelled /\ ~Paid /\ day < 3
Retry(i) ==
  /\ i > 1 /\ Allowed /\ day >= i-1 /\ phase[i] = "idle"
  /\ phase[i-1] = "failed"
  /\ phase' = [phase EXCEPT ![i] = "armed"]
  /\ terms' = [terms EXCEPT ![i] = terms[1]]
  /\ UNCHANGED <<sends,price,verified,cancelled,day,bad>>
Send(i) ==
  /\ phase[i] = "armed" /\ Allowed
  /\ sends' = [sends EXCEPT ![i] = @+1]
  /\ phase' = [phase EXCEPT ![i] = "unknown"]
  /\ bad' = (verified # {} \/ cancelled \/ day >= 3)
  /\ UNCHANGED <<terms,price,verified,cancelled,day>>
Observe(i,approved,matched) ==
  /\ sends[i] > 0 /\ matched
  /\ verified' = IF approved /\ matched THEN verified \cup {i} ELSE verified
  /\ phase' = [phase EXCEPT ![i] = IF approved \/ @ = "paid" THEN "paid" ELSE "failed"]
  /\ UNCHANGED <<terms,price,sends,cancelled,day,bad>>
Cancel == /\ cancelled' = TRUE /\ UNCHANGED <<phase,terms,price,sends,verified,day,bad>>
Publish == /\ price' = 2 /\ UNCHANGED <<phase,terms,sends,verified,cancelled,day,bad>>
Tick == /\ day < 3 /\ day' = day + 1 /\ UNCHANGED <<phase,terms,price,sends,verified,cancelled,bad>>
Next == Cancel \/ Publish \/ Tick \/ (\E i \in Attempts: Retry(i) \/ Send(i) \/
        (\E a \in BOOLEAN,m \in BOOLEAN: Observe(i,a,m))) \/ UNCHANGED vars
Single == \A i \in Attempts: sends[i] <= 1
Standing == verified = {i \in Attempts: phase[i] = "paid"}
Snapshot == \A i \in Attempts: phase[i] # "idle" => (terms[i] = 1 /\ day >= i-1)
Fence == ~bad
Witness == ~(phase[1] = "paid" /\ phase[2] = "armed" /\ price = 2 /\ day = 3)
====
