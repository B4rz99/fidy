---- MODULE Calendar ----
EXTENDS Integers
VARIABLES sample, instant
\* Hours relative to UTC midnight on the first day. Offset is local minus UTC.
Year == CASE sample = "feb23" -> 2023 [] sample = "feb00" -> 2000
          [] sample = "feb100" -> 2100 [] OTHER -> 2024
Leap == Year % 4 = 0 /\ (Year % 100 # 0 \/ Year % 400 = 0)
Days == IF sample \in {"mar24","oct23"} THEN 31 ELSE IF sample = "nov24" THEN 30
        ELSE IF Leap THEN 29 ELSE 28
Opening == CASE sample = "nov24" -> -4 [] sample = "oct23" -> -3 [] OTHER -> -5
Closing == CASE sample = "mar24" -> -4 [] sample = "oct23" -> -3 [] OTHER -> -5
Gap == IF sample = "oct23" THEN 1 ELSE 0
Start == Gap - Opening
End == Days * 24 - Closing
\* Independent UTC boundaries for Bogota February and New York March/November, plus Asuncion October.
ExpectedEnd == CASE sample \in {"feb24","feb00"} -> 701 [] sample = "mar24" -> 748
                 [] sample = "oct23" -> 747 [] sample = "nov24" -> 725 [] OTHER -> 677
ExpectedStart == IF sample \in {"nov24","oct23"} THEN 4 ELSE 5
Init ==
  /\ sample \in {"feb00","feb100","feb23","feb24","mar24","nov24","oct23"}
  /\ instant \in (ExpectedStart-1)..(ExpectedEnd+1)
Next == UNCHANGED <<sample,instant>>
Inside == Start <= instant /\ instant < End
Boundaries == Inside = (ExpectedStart <= instant /\ instant < ExpectedEnd)
Adjacent == (instant < Start \/ instant >= End) = ~Inside
====
