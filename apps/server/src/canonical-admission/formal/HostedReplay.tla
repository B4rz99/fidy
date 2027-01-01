---- MODULE HostedReplay ----
EXTENDS Naturals
VARIABLES live, current, delivered, expired, winner, effects, lost, read, bad
vars == <<live,current,delivered,expired,winner,effects,lost,read,bad>>
Init ==
  /\ live = TRUE /\ current = 1 /\ delivered = FALSE /\ expired = FALSE
  /\ winner = 0 /\ effects = 0 /\ lost = FALSE /\ read = FALSE /\ bad = FALSE
Deliver ==
  /\ delivered' = TRUE
  /\ UNCHANGED <<live,current,expired,winner,effects,lost,read,bad>>
Replace ==
  /\ current = 1 /\ current' = 2
  /\ UNCHANGED <<live,delivered,expired,winner,effects,lost,read,bad>>
Expire ==
  /\ expired' = TRUE
  /\ UNCHANGED <<live,current,delivered,winner,effects,lost,read,bad>>
Revoke ==
  /\ live' = FALSE
  /\ UNCHANGED <<current,delivered,expired,winner,effects,lost,read,bad>>
Execute(turn,explicit) ==
  /\ live /\ delivered /\ ~expired /\ current = 1
  /\ explicit /\ winner = 0 /\ effects < 2
  /\ winner' = turn /\ effects' = effects + 1
  /\ bad' = (bad \/ ~explicit \/ ~live \/ ~delivered \/ expired \/ current # 1)
  /\ UNCHANGED <<live,current,delivered,expired,lost,read>>
Lose ==
  /\ winner # 0 /\ lost' = TRUE
  /\ UNCHANGED <<live,current,delivered,expired,winner,effects,read,bad>>
Recover ==
  /\ lost /\ live /\ read' = TRUE
  /\ bad' = (bad \/ ~live)
  /\ UNCHANGED <<live,current,delivered,expired,winner,effects,lost>>
Next == Deliver \/ Replace \/ Expire \/ Revoke \/ Lose \/ Recover
        \/ (\E t \in 1..2, e \in BOOLEAN : Execute(t,e))
Permission == ~bad
Once == effects <= 1
Witness == ~(read /\ winner = 2 /\ effects = 1)
====
