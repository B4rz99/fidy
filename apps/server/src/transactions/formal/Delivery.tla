---- MODULE Delivery ----
EXTENDS Naturals
VARIABLES refusal, phase, effects, charges, delivered
\* One admitted PAT call, one live key. Delivery can fail after the store commits.
Common == {"audit","quota","receipt"}
Success == {"facts","source","projection","usage"}
Init ==
  /\ refusal \in BOOLEAN /\ phase = "new" /\ effects = {} /\ charges = 0 /\ delivered = FALSE
Prepare ==
  /\ phase = "new" /\ phase' = "working"
  /\ UNCHANGED <<refusal,effects,charges,delivered>>
Finish(fail) ==
  /\ phase = "working"
  /\ phase' = IF fail THEN "new" ELSE "stored"
  /\ effects' = IF fail THEN {} ELSE IF refusal THEN Common ELSE Common \cup Success
  /\ charges' = IF fail THEN charges ELSE charges + 1
  /\ UNCHANGED <<refusal,delivered>>
Respond(lost) ==
  /\ phase = "stored"
  /\ delivered' = ~lost /\ phase' = IF lost THEN "retry" ELSE "done"
  /\ UNCHANGED <<refusal,effects,charges>>
Retry ==
  /\ phase = "retry" /\ "receipt" \in effects
  /\ phase' = "stored" /\ charges' = charges
  /\ UNCHANGED <<refusal,effects,delivered>>
Next ==
  \/ Prepare \/ Retry
  \/ \E b \in BOOLEAN : Finish(b) \/ Respond(b)
  \/ UNCHANGED <<refusal,phase,effects,charges,delivered>>
Stored == phase \in {"stored","retry","done"}
Atomic == IF Stored THEN
            /\ charges = 1
            /\ effects = (IF refusal THEN {"audit","quota","receipt"}
                          ELSE {"audit","quota","receipt","usage","facts","source","projection"})
          ELSE charges = 0 /\ effects = {}
SafeResponse == delivered => (Stored /\ "receipt" \in effects)
====
