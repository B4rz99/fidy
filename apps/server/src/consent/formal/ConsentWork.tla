---- MODULE ConsentWork ----
EXTENDS Naturals
VARIABLES now, phase, renewedAt, fence, job, origin, stopped, result
vars == <<now,phase,renewedAt,fence,job,origin,stopped,result>>
\* Consent phases 0 = granted, 1 = withdrawn, 2 = renewed.
\* One durable slot, two possible sources, immutable deadline at tick 3.
Init ==
  /\ now = 0 /\ phase = 0 /\ renewedAt = 0 /\ fence = 3
  /\ job = "absent" /\ origin = <<>> /\ stopped = FALSE /\ result = <<>>
Tick ==
  /\ now < 3 /\ now' = now + 1
  /\ UNCHANGED <<phase,renewedAt,fence,job,origin,stopped,result>>
Decision ==
  /\ fence = 3 /\ phase < 2
  /\ phase' = phase + 1
  /\ renewedAt' = IF phase = 1 THEN now ELSE renewedAt
  /\ UNCHANGED <<now,fence,job,origin,stopped,result>>
Erase ==
  /\ fence = 3 /\ fence' = phase
  /\ UNCHANGED <<now,phase,renewedAt,job,origin,stopped,result>>
Admit(source) ==
  /\ job = "absent" /\ fence = 3 /\ phase # 1 /\ now < 3
  /\ source = "request" \/ (now >= 1 /\ renewedAt <= 1)
  /\ origin' = <<source,phase,renewedAt,fence>>
  /\ job' = "queued"
  /\ UNCHANGED <<now,phase,renewedAt,fence,stopped,result>>
Cancel ==
  /\ job = "queued" /\ stopped' = TRUE /\ job' = "cancelled"
  /\ UNCHANGED <<now,phase,renewedAt,fence,origin,result>>
Finish(token) ==
  /\ job = "queued" /\ token = "exact" /\ now < 3
  /\ job' = "done" /\ result' = <<token,now,phase>>
  /\ UNCHANGED <<now,phase,renewedAt,fence,origin,stopped>>
Next ==
  \/ Tick \/ Decision \/ Erase \/ Cancel
  \/ \E s \in {"request","schedule"} : Admit(s)
  \/ \E t \in {"exact","foreign","otherItem"} : Finish(t)
  \/ UNCHANGED vars
NoNewWork == IF origin = <<>> THEN job = "absent"
             ELSE origin[2] \in {0,2} /\ origin[4] = 3
NoBackfill == IF origin = <<>> THEN TRUE ELSE origin[1] # "schedule" \/ origin[3] <= 1
Exact == IF result = <<>> THEN TRUE ELSE
         /\ result[1] = "exact" /\ origin # <<>>
         /\ (result[3] = 1 => origin[2] = 0)
Terminal == (stopped => job = "cancelled") /\ (IF result = <<>> THEN TRUE ELSE result[2] < 3)
Frozen == fence = 3 \/ phase = fence
====
