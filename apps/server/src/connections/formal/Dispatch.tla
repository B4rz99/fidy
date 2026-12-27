---- MODULE Dispatch ----
EXTENDS Naturals
VARIABLES turn, active, remote, up, spent, invalid, retry
all == <<turn, active, remote, up, spent, invalid, retry>>
Init == /\ turn = 1 /\ active = 0 /\ remote = 0 /\ up = TRUE
        /\ spent = 0 /\ invalid = FALSE /\ retry = {}
Start ==
  /\ up /\ active = 0 /\ remote = 0 /\ spent < 2
  /\ active' = turn /\ remote' = remote + 1 /\ spent' = spent + 1
  /\ invalid' = (invalid \/ ~up \/ spent' # spent + 1) /\ turn' = 3 - turn
  /\ UNCHANGED <<up, retry>>
Timeout ==
  /\ active # 0 /\ active' = 0 /\ retry' = retry \cup {active}
  /\ UNCHANGED <<turn, remote, up, spent, invalid>>
EndRead ==
  /\ remote > 0 /\ remote' = remote - 1 /\ active' = 0
  /\ retry' = retry \ {active}
  /\ UNCHANGED <<turn, up, spent, invalid>>
Refill == /\ spent = 2 /\ spent' = 0
          /\ UNCHANGED <<turn, active, remote, up, invalid, retry>>
Toggle == /\ up' = ~up /\ UNCHANGED <<turn, active, remote, spent, invalid, retry>>
Next == Start \/ Timeout \/ EndRead \/ Refill \/ Toggle
Spec == Init /\ [][Next]_all /\ WF_all(EndRead) /\ WF_all(Refill)
        /\ WF_all(Toggle) /\ SF_all(Start)
Admission == ~invalid
Budget == spent <= 2 /\ remote <= 1
FairTurns == []<>(active = 1) /\ []<>(active = 2)
====
