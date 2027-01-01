---- MODULE Provenance ----
EXTENDS Naturals
VARIABLES records, evidence, corrected, linked, phase, pending, leak, fencedWrite
Owner(i) == IF i = 3 THEN 2 ELSE 1
Active(u) == u = 2 \/ phase = 0
Init ==
  /\ records = {} /\ evidence = {} /\ corrected = {}
  /\ linked = FALSE /\ phase = 0 /\ pending = FALSE /\ leak = FALSE /\ fencedWrite = FALSE
Capture(i) ==
  /\ i \notin records /\ Active(Owner(i))
  /\ records' = records \cup {i}
  /\ evidence' = evidence \cup {<<i,Owner(i)>>}
  /\ UNCHANGED <<corrected,linked,phase,pending,leak,fencedWrite>>
Address(u,i) ==
  /\ i \in records /\ Active(u) /\ Owner(i) = u
  /\ corrected' = corrected \cup {i}
  /\ leak' = (leak \/ Owner(i) # u)
  /\ UNCHANGED <<records,evidence,linked,phase,pending,fencedWrite>>
Pair ==
  /\ phase = 0 /\ {1,2} \subseteq records
  /\ linked' = ~linked
  /\ UNCHANGED <<records,evidence,corrected,phase,pending,leak,fencedWrite>>
Issue ==
  /\ phase = 0 /\ ~pending /\ pending' = TRUE
  /\ UNCHANGED <<records,evidence,corrected,linked,phase,leak,fencedWrite>>
Reply ==
  LET apply == phase = 0
  IN /\ pending /\ pending' = FALSE
     /\ records' = IF apply THEN records \cup {1} ELSE records
     /\ evidence' = IF apply THEN evidence \cup {<<1,1>>} ELSE evidence
     /\ fencedWrite' = (phase = 1 /\ records' # records)
     /\ UNCHANGED <<corrected,linked,phase,leak>>
\* 1 fences admissions, 2 removes local content, 3 confirms external cleanup.
Erase ==
  /\ phase < 3 /\ phase' = phase + 1
  /\ records' = IF phase = 1 THEN records \cap {3} ELSE records
  /\ evidence' = IF phase = 1 THEN evidence \cap {<<3,2>>} ELSE evidence
  /\ corrected' = IF phase = 1 THEN corrected \cap {3} ELSE corrected
  /\ linked' = IF phase = 1 THEN FALSE ELSE linked
  /\ leak' = (leak \/ ((3 \in records) # (3 \in records')))
  /\ UNCHANGED <<pending,fencedWrite>>
Next ==
  \/ \E i \in 1..3 : Capture(i)
  \/ \E u \in 1..2, i \in 1..3 : Address(u,i)
  \/ Pair \/ Issue \/ Reply \/ Erase
  \/ UNCHANGED <<records,evidence,corrected,linked,phase,pending,leak,fencedWrite>>
Attested == evidence = {<<i,Owner(i)>> : i \in records}
Retained == corrected \subseteq records /\ (linked => {1,2} \subseteq records)
Isolation == ~leak
Erased == phase < 2 \/ records \subseteq {3}
Fenced == ~fencedWrite
====
