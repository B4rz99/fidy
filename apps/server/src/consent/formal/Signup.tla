----------------------------- MODULE Signup -----------------------------
EXTENDS Naturals
VARIABLES channel, now, delivered, current, choice, acceptedAt, rejected,
          users, grants, validAtCommit, reopened
vars == <<channel, now, delivered, current, choice, acceptedAt, rejected,
          users, grants, validAtCommit, reopened>>
Init ==
  /\ channel \in {"web", "chat"}
  /\ now = 0 /\ delivered = (channel = "web") /\ current = TRUE
  /\ choice = "none" /\ acceptedAt = 3 /\ rejected = FALSE
  /\ users = 0 /\ grants = 0 /\ validAtCommit = TRUE /\ reopened = 3
Open == choice = "none" /\ ~rejected /\ reopened = 3
Deliver ==
  /\ Open /\ ~delivered /\ now = 0 /\ delivered' = TRUE
  /\ UNCHANGED <<channel, now, current, choice, acceptedAt, rejected,
                 users, grants, validAtCommit, reopened>>
Tick ==
  /\ now < 2 /\ now' = now + 1
  /\ UNCHANGED <<channel, delivered, current, choice, acceptedAt, rejected,
                 users, grants, validAtCommit, reopened>>
Drift ==
  /\ current /\ current' = FALSE
  /\ UNCHANGED <<channel, now, delivered, choice, acceptedAt, rejected,
                 users, grants, validAtCommit, reopened>>
Accept(input) ==
  /\ Open /\ delivered /\ current /\ now < 2
  /\ input = "exact"
  /\ choice' = input /\ acceptedAt' = now
  /\ UNCHANGED <<channel, now, delivered, current, rejected,
                 users, grants, validAtCommit, reopened>>
Decline ==
  /\ Open /\ channel = "chat" /\ rejected' = TRUE
  /\ UNCHANGED <<channel, now, delivered, current, choice, acceptedAt,
                 users, grants, validAtCommit, reopened>>
Replace(sent) ==
  /\ Open /\ now = 2 /\ channel = "chat" /\ sent >= 2
  /\ reopened' = sent
  /\ UNCHANGED <<channel, now, delivered, current, choice, acceptedAt,
                 rejected, users, grants, validAtCommit>>
Publish ==
  /\ choice # "none" /\ users = 0 /\ current
  /\ channel = "chat" \/ now < 2
  /\ users' = users + 1 /\ grants' = grants + 1
  /\ validAtCommit' = (current /\ (channel = "chat" \/ now < 2))
  /\ UNCHANGED <<channel, now, delivered, current, choice, acceptedAt, rejected, reopened>>
Next ==
  \/ Deliver \/ Tick \/ Drift \/ Decline \/ Publish
  \/ \E sent \in 0..2 : Replace(sent)
  \/ \E input \in (IF channel = "chat" THEN {"typed","foreign","early","exact"}
                   ELSE {"unverified","wrongProof","exact"}) : Accept(input)
  \/ UNCHANGED vars
Authorized == choice # "none" => delivered /\ choice = "exact" /\ acceptedAt < 2
Exclusive == rejected => choice = "none"
Fresh == reopened >= 2
Valid == validAtCommit
Atomic == users = grants /\ users <= 1 /\ (users > 0 => choice # "none")
=============================================================================
