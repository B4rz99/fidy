---- MODULE WriteRace ----
EXTENDS Naturals
VARIABLES mode, waiting, staged, committed, primary, effects, replies, completed
\* Successful writes with a ready projection. Only capture has exact replay.
Required == CASE mode = "capture" -> {"receipt","source","quota","audit","leaf"}
              [] mode = "correction" -> {"history","revision","leaf"}
              [] OTHER -> {"pair","leaf"}
Writes == {"leaf"} \cup
          (IF mode = "capture" THEN {"source","audit","quota","receipt"}
           ELSE IF mode = "link" THEN {"pair"} ELSE {"revision","history"})
Init ==
  /\ mode \in {"capture","correction","link"}
  /\ waiting = {1,2} /\ staged = {} /\ committed = {}
  /\ primary = {} /\ effects = {} /\ replies = {} /\ completed = {}
Stage(i) ==
  /\ waiting' = waiting \ {i} /\ staged' = staged \cup {i}
  /\ UNCHANGED <<mode,committed,primary,effects,replies,completed>>
Finish(i,abort) ==
  LET publish == ~abort /\ primary = {}
      delta == IF publish THEN {i} ELSE {}
      stored == primary \cup delta
      response == IF mode = "capture" /\ ~abort THEN stored ELSE delta
  IN /\ staged' = staged \ {i}
     /\ committed' = IF ~abort /\ committed = {} THEN {i} ELSE committed
     /\ primary' = stored
     /\ effects' = effects \cup (delta \X Writes)
     /\ replies' = replies \cup ({i} \X response)
     /\ completed' = IF abort THEN completed ELSE completed \cup {i}
     /\ UNCHANGED <<mode,waiting>>
Next ==
  \/ \E i \in waiting : Stage(i)
  \/ \E i \in staged, abort \in BOOLEAN : Finish(i,abort)
  \/ UNCHANGED <<mode,waiting,staged,committed,primary,effects,replies,completed>>
SingleWinner == primary # {1,2}
AllOrNothing == primary = committed /\ effects = (committed \X Required)
Replay == IF mode = "capture" THEN replies = (completed \X committed) ELSE replies = (committed \X committed)
====
