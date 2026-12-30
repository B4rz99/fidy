---- MODULE ReplyRace ----
EXTENDS Naturals, FiniteSets
VARIABLES session, paired, proof, writes, reply, invalid
vars == <<session,paired,proof,writes,reply,invalid>>
Init == /\ session = TRUE /\ paired = FALSE /\ proof = "live"
        /\ writes = 0 /\ reply = "none" /\ invalid = FALSE
Commit == /\ session /\ proof = "live" /\ writes' = writes + 1
          /\ proof' = "used" /\ reply' = "lost"
          /\ invalid' = (~session \/ proof # "live")
          /\ UNCHANGED <<session,paired>>
Retry == /\ reply = "lost" /\ session /\ reply' \in {"refused","cached"}
         /\ UNCHANGED <<session,paired,proof,writes,invalid>>
Recover == /\ paired' = TRUE /\ session' = FALSE /\ UNCHANGED <<proof,writes,reply,invalid>>
Revoke == /\ session' = FALSE /\ UNCHANGED <<paired,proof,writes,reply,invalid>>
Expire == /\ proof = "live" /\ proof' = "expired"
          /\ UNCHANGED <<session,paired,writes,reply,invalid>>
Next == Commit \/ Retry \/ Recover \/ Revoke \/ Expire \/ UNCHANGED vars
Once == ~(paired /\ session) /\ writes <= 1 /\ ~invalid /\ (proof = "used" <=> writes = 1)
Witness == ~(paired /\ ~session /\ writes = 1 /\ reply = "lost")
====
