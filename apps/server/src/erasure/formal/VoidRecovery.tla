------------------------- MODULE VoidRecovery -------------------------
EXTENDS Naturals, FiniteSets
VARIABLES kind, attempts, phase, used, reads, waiting, ready, unsafe, result
vars == <<kind,attempts,phase,used,reads,waiting,ready,unsafe,result>>
Init ==
  /\ kind \in {"refund","void"} /\ attempts \in {7,8}
  /\ phase \in {"live","drain"}
  /\ used = {} /\ reads = 0 /\ waiting = {} /\ ready = FALSE
  /\ unsafe = FALSE /\ result = "pending"
Tick ==
  /\ ready' = TRUE
  /\ UNCHANGED <<kind,attempts,phase,used,reads,waiting,unsafe,result>>
Claim(id,authorized,saved) ==
  /\ reads < 2
  /\ authorized
  /\ kind = "void"
  /\ attempts = 8
  /\ ready
  /\ result = "pending"
  /\ id \notin used
  /\ saved
  /\ used' = IF saved THEN used \cup {id} ELSE used
  /\ reads' = reads + 1 /\ waiting' = waiting \cup {id}
  /\ ready' = FALSE
  /\ unsafe' = (~authorized \/ ~ready \/ result # "pending")
  /\ UNCHANGED <<kind,attempts,phase,result>>
Reply(id,exact,written) ==
  /\ id \in waiting
  /\ waiting' = waiting \ {id}
  /\ result' = IF result = "pending" /\ exact /\ written
                THEN IF exact /\ written THEN "verified" ELSE "invalid"
                ELSE result
  /\ UNCHANGED <<kind,attempts,phase,used,reads,ready,unsafe>>
Seal ==
  /\ phase = "drain"
  /\ result = "verified"
  /\ phase' = "sealed"
  /\ UNCHANGED <<kind,attempts,used,reads,waiting,ready,unsafe,result>>
Next ==
  \/ Tick \/ Seal
  \/ \E i \in 1..2, a \in BOOLEAN, b \in BOOLEAN : Claim(i,a,b) \/ Reply(i,a,b)
Authorized == ~unsafe /\ (reads > 0 => kind = "void" /\ attempts = 8)
Audited == reads = Cardinality(used)
Exact == result # "invalid" /\ (phase = "sealed" => result = "verified")
Witness == ~(phase = "sealed" /\ reads = 2 /\ waiting = {})
=======================================================================
