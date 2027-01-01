-------------------------- MODULE RefundDrain --------------------------
EXTENDS Naturals
VARIABLES kind, phase, posts, checks, settled, source, late, checkedInDrain
vars == <<kind,phase,posts,checks,settled,source,late,checkedInDrain>>
Init ==
  /\ kind \in {"refund","void"} /\ phase = "live"
  /\ posts = 0 /\ checks = 0 /\ settled = 0 /\ source = "none" /\ late = FALSE /\ checkedInDrain = FALSE
Submit ==
  /\ phase # "sealed" /\ posts = 0
  /\ posts' = posts + 1 /\ late' = (phase = "sealed")
  /\ UNCHANGED <<kind,phase,checks,settled,source,checkedInDrain>>
Fence ==
  /\ phase = "live" /\ phase' = "drain"
  /\ UNCHANGED <<kind,posts,checks,settled,source,late,checkedInDrain>>
Check ==
  /\ kind = "void" /\ posts = 1 /\ settled = 0 /\ checks < 2
  /\ phase # "sealed"
  /\ checks' = checks + 1 /\ checkedInDrain' = (phase = "drain")
  /\ UNCHANGED <<kind,phase,posts,settled,source,late>>
Reply(token) ==
  /\ posts = 1 /\ settled = 0 /\ token = "exact"
  /\ phase # "sealed"
  /\ settled' = settled + 1 /\ source' = token
  /\ UNCHANGED <<kind,phase,posts,checks,late,checkedInDrain>>
Seal ==
  /\ phase = "drain" /\ settled = 1
  /\ phase' = "sealed"
  /\ UNCHANGED <<kind,posts,checks,settled,source,late,checkedInDrain>>
Next ==
  \/ Submit \/ Fence \/ Check \/ Seal
  \/ \E t \in {"exact","otherUser","otherAttempt","wrongTerms"} : Reply(t)
  \/ UNCHANGED vars
Recoverable == phase = "sealed" => settled = 1
Dispatch == (phase = "drain" /\ posts = 0) => ENABLED Submit
Exact == ~late /\ posts <= 1 /\ settled <= posts /\ (settled > 0 => source = "exact")
Witness == ~(phase = "sealed" /\ checkedInDrain /\ settled = 1)
=========================================================================
