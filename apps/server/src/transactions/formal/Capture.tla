---- MODULE Capture ----
EXTENDS Naturals
VARIABLES now, allowed, receipt, accepted, original, started, facts, sources, refusals, charges, unsafe, lost
Live == original # 0 /\ now < started + 2
Init ==
  /\ original = 0 /\ started = 0
  /\ now = 0 /\ allowed = TRUE /\ receipt = 0 /\ accepted = 0
  /\ facts = 0 /\ refusals = 0 /\ sources = 0 /\ charges = 0 /\ unsafe = FALSE /\ lost = FALSE
\* Each request linearizes at the User store. Payload 3 is an admitted refusal. All share one retry key.
Request(payload,fail,drop) ==
  LET valid == receipt # 0 /\ now < accepted + 2
      replay == allowed /\ valid /\ payload = receipt
      write == allowed /\ ~valid /\ ~fail
      fresh == allowed /\ ~Live /\ ~fail
      increment == IF write THEN 1 ELSE 0
      captured == IF payload = 3 THEN 0 ELSE increment
  IN /\ original' = IF fresh THEN payload ELSE original
     /\ started' = IF fresh THEN now ELSE started
     /\ facts' = facts + captured
     /\ sources' = sources + captured
     /\ refusals' = refusals + (IF payload = 3 THEN increment ELSE 0)
     /\ charges' = charges + increment
     /\ receipt' = IF write THEN payload ELSE receipt
     /\ accepted' = IF write THEN now ELSE accepted
     /\ lost' = IF write \/ replay THEN drop ELSE lost
     /\ unsafe' = (unsafe \/ (write /\ (Live \/ fail \/ ~allowed))
                   \/ (lost /\ allowed /\ Live /\ payload = original /\ ~drop /\ lost')
                   \/ (replay /\ (~allowed \/ ~Live \/ payload # original))
                   \/ (allowed /\ Live /\ payload = original /\ ~replay)
                   \/ (allowed /\ ~Live /\ ~fail /\ ~write))
     /\ UNCHANGED <<now,allowed>>
Next ==
  \/ \E p \in 1..3, f,d \in BOOLEAN : Request(p,f,d)
  \/ /\ now < 2 /\ now' = now + 1
     /\ UNCHANGED <<allowed,receipt,accepted,original,started,facts,sources,refusals,charges,unsafe,lost>>
  \/ /\ allowed' = ~allowed
     /\ UNCHANGED <<now,receipt,accepted,original,started,facts,sources,refusals,charges,unsafe,lost>>
Binding == ~unsafe
Atomic == facts = sources /\ facts + refusals = charges /\ (charges = 0) = (receipt = 0)
BoundPayload == receipt = original
FixedExpiry == accepted = started
====
