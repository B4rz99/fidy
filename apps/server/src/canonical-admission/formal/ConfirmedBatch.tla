---- MODULE ConfirmedBatch ----
EXTENDS Naturals, FiniteSets
VARIABLES lost, replayed, token, receipt, left, right, pending, invalid
vars == <<lost,replayed,token,receipt,left,right,pending,invalid>>
Init == /\ lost = FALSE /\ replayed = FALSE
         /\ token = "live" /\ receipt = 0 /\ pending = 0
        /\ left = 0 /\ right = 0 /\ invalid = FALSE
Start(owner,key) ==
  /\ pending = 0 /\ owner = 1 /\ receipt = 0 /\ token = "live"
  /\ pending' = key /\ invalid' = (owner # 1 \/ receipt # 0 \/ token # "live")
  /\ UNCHANGED <<lost,replayed,token,receipt,left,right>>
Rollback == /\ pending # 0 /\ pending' = 0
            /\ UNCHANGED <<lost,replayed,token,receipt,left,right,invalid>>
Commit == /\ token = "live" /\ pending # 0 /\ receipt' = pending /\ pending' = 0
          /\ left' = left+1 /\ right' = right+1 /\ token' = "used"
          /\ invalid' = (token # "live") /\ UNCHANGED <<lost,replayed>>
Expire == /\ token = "live" /\ token' = "expired"
          /\ UNCHANGED <<lost,replayed,receipt,left,right,pending,invalid>>
Lose == /\ receipt # 0 /\ lost' = TRUE
        /\ UNCHANGED <<token,receipt,left,right,pending,invalid,replayed>>
Replay(body) == /\ replayed' = TRUE /\ lost
                /\ receipt # 0 /\ receipt = body /\ invalid' = (receipt # body)
                /\ UNCHANGED <<lost,token,receipt,left,right,pending>>
Next == Lose \/ (\E o \in {1,2}, b \in {1,2}: Start(o,b) \/ Replay(b))
        \/ Rollback \/ Commit \/ Expire \/ UNCHANGED vars
Authority == ~invalid
Atomic == left = right /\ left <= 1 /\ (left = 1 <=> receipt # 0)
Consumption == (token = "used" <=> receipt # 0)
Witness == ~(replayed /\ token = "used" /\ receipt = 2)
====
