---- MODULE Consent ----
EXTENDS Naturals, Sequences
VARIABLES active, history, audits, admitted
vars == <<active,history,audits,admitted>>
Init == active = TRUE /\ history = <<>> /\ audits = <<>> /\ admitted = {}
Revision == Len(history)
\* One committed signup. Each later decision names the receipt it observed.
\* A delayed client can submit any earlier reference at every step.
Decide(kind,ref,condition) ==
  LET renewal == kind = "renew"
      entry == <<kind,ref,condition>>
  IN /\ Revision < 5
     /\ condition # "otherUser"
     /\ condition # "expired"
     /\ IF renewal
           THEN ~active /\ ref = Revision /\ condition # "staleProof" /\ condition # "wrongDocument"
           ELSE active /\ ref = Revision
     /\ condition # "auditFailure"
     /\ history' = Append(history,entry)
     /\ audits' = Append(audits,kind)
     /\ active' = renewal
     /\ UNCHANGED admitted
Admit ==
  /\ active
  /\ admitted' = admitted \cup {Revision}
  /\ UNCHANGED <<active,history,audits>>
Next ==
  \/ Admit
  \/ \E k \in {"renew","withdraw"}, r \in 0..Revision,
       c \in {"ok","otherUser","expired","staleProof","wrongDocument","auditFailure"} : Decide(k,r,c)
  \/ UNCHANGED vars
Admission == \A r \in admitted : r % 2 = 0
Effective == active = (Revision % 2 = 0)
Evidence ==
  /\ Len(audits) = Revision
  /\ \A i \in 1..Revision :
    /\ audits[i] = history[i][1]
    /\ history[i][1] = (IF i % 2 = 0 THEN "renew" ELSE "withdraw")
    /\ history[i][2] = i-1
    /\ history[i][3] \in (IF i % 2 = 0 THEN {"ok"} ELSE {"ok","staleProof","wrongDocument"})
====
