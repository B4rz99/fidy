---- MODULE Page ----
EXTENDS Naturals
VARIABLES cursor, copies, audits, stage, start, grant, captured, erased, consent, unsafe
vars == <<cursor, copies, audits, stage, start, grant, captured, erased, consent, unsafe>>
Init ==
  /\ cursor = 0 /\ copies = 0 /\ audits = 0 /\ stage = "idle"
  /\ start = 0 /\ grant = 0 /\ captured = 0
  /\ erased = FALSE /\ consent = TRUE /\ unsafe = FALSE
Admit ==
  /\ stage = "idle" /\ cursor < 2 /\ consent /\ ~erased
  /\ start' = cursor /\ captured' = grant /\ stage' = "read"
  /\ unsafe' = (unsafe \/ ~consent)
  /\ UNCHANGED <<copies, audits, cursor, grant, erased, consent>>
Commit ==
  /\ stage = "read" /\ start = cursor /\ captured = grant /\ ~erased
  /\ cursor' = cursor + 1 /\ audits' = audits + 1
  /\ copies' = IF copies = 0 THEN copies + 1 ELSE copies
  /\ stage' = "idle"
  /\ unsafe' = (unsafe \/ erased \/ grant # captured \/ start # cursor)
  /\ UNCHANGED <<grant, captured, start, consent, erased>>
Abort ==
  /\ stage = "read" /\ stage' = "idle"
  /\ UNCHANGED <<cursor, copies, audits, start, grant, captured, erased, consent, unsafe>>
Replay ==
  /\ stage = "idle" /\ cursor > 0 /\ stage' = "read"
  /\ UNCHANGED <<cursor, copies, audits, start, grant, captured, erased, consent, unsafe>>
Next ==
  \/ Admit \/ Commit \/ Abort \/ Replay
  \/ /\ grant = 0 /\ grant' = 1
     /\ UNCHANGED <<cursor, copies, audits, stage, start, captured, erased, consent, unsafe>>
  \/ /\ erased' = TRUE
     /\ UNCHANGED <<cursor, copies, audits, stage, start, grant, captured, consent, unsafe>>
  \/ /\ consent' = ~consent
     /\ UNCHANGED <<cursor, copies, audits, stage, start, grant, captured, erased, unsafe>>
Authorized == ~unsafe
Unique == copies <= 1
Atomic == cursor = audits /\ (copies = 0) = (cursor = 0)
====
