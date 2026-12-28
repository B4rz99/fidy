----------------------------- MODULE Custody -----------------------------
EXTENDS Naturals
VARIABLES observed, clean, elapsed, provider, evidence, platform, complete
vars == <<observed, clean, elapsed, provider, evidence, platform, complete>>
Init ==
  /\ observed \in BOOLEAN
  /\ clean = FALSE /\ elapsed = FALSE /\ complete = FALSE
  /\ provider = "pending" /\ evidence = "pending" /\ platform = "pending"
Cleanup ==
  /\ ~clean /\ clean' = TRUE
  /\ UNCHANGED <<observed, elapsed, provider, evidence, platform, complete>>
WaitWindow ==
  /\ clean /\ ~elapsed /\ elapsed' = TRUE
  /\ UNCHANGED <<observed, clean, provider, evidence, platform, complete>>
Record(target, status, success) ==
  /\ ~complete /\ target = "exact"
  /\ provider \notin {"verified","unused"}
  /\ status # "unused" \/ ~observed
  /\ evidence' = IF success THEN (IF target = "exact" THEN status ELSE "foreign") ELSE evidence
  /\ provider' = IF success THEN status ELSE provider
  /\ UNCHANGED <<observed, clean, elapsed, platform, complete>>
VerifyPlatform ==
  /\ clean /\ elapsed /\ platform = "pending"
  /\ platform' = "verified"
  /\ UNCHANGED <<observed, clean, elapsed, provider, evidence, complete>>
Finish ==
  /\ ~complete /\ clean /\ elapsed
  /\ platform = "verified"
  /\ provider \in {"verified","unused"}
  /\ complete' = TRUE
  /\ UNCHANGED <<observed, clean, elapsed, provider, evidence, platform>>
Next ==
  \/ Cleanup \/ WaitWindow \/ VerifyPlatform \/ Finish
  \/ \E t \in {"exact","otherCase","otherProvider"},
        s \in {"verified","accepted","unresolved","unused"},
        ok \in BOOLEAN : Record(t,s,ok)
  \/ UNCHANGED vars
Atomic == provider = evidence
Applicable == observed => provider # "unused"
Window == platform = "verified" => clean /\ elapsed
Closed == complete => platform = "verified" /\ evidence \in {"verified","unused"}
Witness == ~(complete /\ observed)
=========================================================================
