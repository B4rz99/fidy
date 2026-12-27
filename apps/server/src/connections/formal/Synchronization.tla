---- MODULE Synchronization ----
EXTENDS Naturals
VARIABLES now, owner, expires, sent, outstanding, valid, available, result, violation
vars == <<now, owner, expires, sent, outstanding, valid, available, result, violation>>
Active == result = "open" /\ valid /\ now < 3
Init ==
  /\ now = 0 /\ owner = 0 /\ expires = 0
  /\ sent = {} /\ outstanding = {}
  /\ valid = TRUE /\ available = TRUE
  /\ result = "open" /\ violation = FALSE

Claim(w) ==
  /\ Active /\ available /\ w \notin sent
  /\ (owner = 0 \/ expires <= now)
  /\ owner' = w /\ expires' = now + 1
  /\ sent' = sent \cup {w} /\ outstanding' = outstanding \cup {w}
  /\ UNCHANGED <<now, valid, available, result, violation>>

Reply(w, ok) ==
  /\ w \in outstanding
  /\ outstanding' = outstanding \ {w}
  /\ UNCHANGED <<now, expires, sent, valid, available>>
  /\ IF Active /\ owner = w /\ now < expires
        THEN /\ owner' = 0
             /\ result' = IF ok /\ available THEN "complete" ELSE "open"
        ELSE UNCHANGED <<owner, result>>
  /\ violation' = (violation \/ ((owner' # owner \/ result' # result)
                   /\ (owner # w \/ expires <= now \/ ~Active)))

Invalidate ==
  /\ result = "open" /\ (~valid \/ now >= 3)
  /\ owner' = 0 /\ result' = "cancelled"
  /\ UNCHANGED <<now, expires, sent, outstanding, valid, available, violation>>

Next ==
  \/ \E w \in {1,2} : Claim(w) \/ Reply(w, TRUE) \/ Reply(w, FALSE)
  \/ Invalidate
  \/ /\ now < 3 /\ now' = now + 1
     /\ UNCHANGED <<owner, expires, sent, outstanding, valid, available, result, violation>>
  \/ /\ valid' = FALSE
     /\ UNCHANGED <<now, owner, expires, sent, outstanding, available, result, violation>>
  \/ /\ available' = ~available
     /\ UNCHANGED <<now, owner, expires, sent, outstanding, valid, result, violation>>

Authority == ~violation
Cancellation == result # "cancelled" \/ ~valid \/ now >= 3
Tick == Next /\ now' > now
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Invalidate)
Terminal == <>(result # "open")
====
