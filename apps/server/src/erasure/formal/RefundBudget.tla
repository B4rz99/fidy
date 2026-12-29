-------------------------- MODULE RefundBudget --------------------------
EXTENDS Naturals
VARIABLES amount, posts, approved, declined, released, confirmed
vars == <<amount, posts, approved, declined, released, confirmed>>
Ids == {1,2}
Total(S) == (IF 1 \in S THEN amount[1] ELSE 0) +
            (IF 2 \in S THEN amount[2] ELSE 0)
Init ==
  /\ amount = [i \in Ids |-> 0] /\ posts = [i \in Ids |-> 0]
  /\ approved = {} /\ declined = {} /\ released = {} /\ confirmed = {}
Reserve(i,n) ==
  /\ amount[i] = 0
  /\ Total(Ids \ released) + n <= 2
  /\ amount' = [amount EXCEPT ![i] = n]
  /\ UNCHANGED <<posts, approved, declined, released, confirmed>>
Submit(i) ==
  /\ amount[i] > 0 /\ posts[i] = 0 /\ i \notin released
  /\ posts' = [posts EXCEPT ![i] = @ + 1]
  /\ UNCHANGED <<amount, approved, declined, released, confirmed>>
\* Wompi may settle before or after any local decision. No provider cap.
Provider(i,ok) ==
  /\ posts[i] > 0 /\ i \notin (approved \cup declined)
  /\ approved' = IF ok THEN approved \cup {i} ELSE approved
  /\ declined' = IF ok THEN declined ELSE declined \cup {i}
  /\ UNCHANGED <<amount, posts, released, confirmed>>
Release(i) ==
  /\ i \in declined
  /\ released' = released \cup {i}
  /\ UNCHANGED <<amount, posts, approved, declined, confirmed>>
Confirm(i) ==
  /\ i \in approved /\ i \notin released
  /\ confirmed' = confirmed \cup {i}
  /\ UNCHANGED <<amount, posts, approved, declined, released>>
Next ==
  \/ (\E i \in Ids : (\E n \in Ids : Reserve(i,n)) \/ Submit(i)
      \/ Provider(i,TRUE) \/ Provider(i,FALSE) \/ Release(i) \/ Confirm(i))
  \/ UNCHANGED vars
Once == \A i \in Ids : posts[i] <= 1
WithinCharge == Total(approved) <= 2
Evidence == released \subseteq declined /\ confirmed \subseteq approved
Witness == ~(released = {1} /\ confirmed = {2} /\ amount[1] = 2 /\ amount[2] = 2)
=============================================================================
