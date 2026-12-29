----------------------- MODULE ObjectRecovery -----------------------
EXTENDS Naturals
VARIABLES phase, used, held, bound, capable, marker, sent, payload, bad
vars == <<phase, used, held, bound, capable, marker, sent, payload, bad>>
Ids == {1,2}
Init ==
  /\ phase = "live" /\ used = {} /\ held = {} /\ bound = {} /\ capable = {}
  /\ marker = 0 /\ sent = {} /\ payload = 0 /\ bad = FALSE
Reserve(i) ==
  /\ phase = "live"
  /\ held = {}
  /\ i \notin used
  /\ used' = used \cup {i} /\ held' = held \cup {i}
  /\ UNCHANGED <<phase, bound, capable, marker, sent, payload, bad>>
Bind(i) ==
  /\ phase = "live"
  /\ i \in held
  /\ marker = 0 /\ payload = 0
  /\ i \notin bound
  /\ bound' = bound \cup {i}
  /\ capable' = capable \cup {i}
  /\ bad' = (phase # "live" \/ i \notin held)
  /\ UNCHANGED <<phase, used, held, marker, sent, payload>>
Complete(i) ==
  /\ i \in capable
  /\ marker' = i /\ capable' = capable \ {i}
  /\ UNCHANGED <<phase, used, held, bound, sent, payload, bad>>
Send(i) ==
  /\ phase = "live" /\ marker = i
  /\ sent' = sent \cup {i}
  /\ UNCHANGED <<phase, used, held, bound, capable, marker, payload, bad>>
Publish(i) ==
  /\ i \in sent
  /\ marker = i
  /\ payload' = i /\ marker' = 0
  /\ UNCHANGED <<phase, used, held, bound, capable, sent, bad>>
Abort ==
  /\ capable # {}
  /\ capable' = {}
  /\ UNCHANGED <<phase, used, held, bound, marker, sent, payload, bad>>
Close ==
  /\ held # {}
  /\ capable = {}
  /\ UNCHANGED <<bound, capable>>
  /\ held' = {}
  /\ UNCHANGED <<phase, used, marker, sent, payload, bad>>
Fence ==
  /\ phase = "live" /\ phase' = "drain"
  /\ UNCHANGED <<used, held, bound, capable, marker, sent, payload, bad>>
Delete ==
  /\ phase = "drain"
  /\ held = {}
  /\ phase' = "deleted" /\ marker' = 0 /\ payload' = 0
  /\ UNCHANGED <<used, held, bound, capable, sent, bad>>
Next ==
  \/ Abort \/ Close \/ Fence \/ Delete
  \/ \E i \in Ids : Reserve(i) \/ Bind(i) \/ Complete(i) \/ Send(i) \/ Publish(i)
  \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Close) /\ WF_vars(Delete) /\ WF_vars(Abort)
Authorized == ~bad /\ held # Ids
Tracked == capable \subseteq held
Erased == phase = "deleted" => held = {} /\ marker = 0 /\ payload = 0
Progress == (phase = "drain") ~> (phase = "deleted")
Witness == ~(phase = "deleted" /\ used = Ids /\ sent # {})
=====================================================================
