-------------------------- MODULE Ingestion --------------------------
EXTENDS Integers
VARIABLES attempts, prepared, canceled, cursor, saved, done, invalid
vars == <<attempts,prepared,canceled,cursor,saved,done,invalid>>
Init ==
  /\ attempts = 0 /\ prepared = FALSE /\ canceled = FALSE
  /\ cursor = 0 /\ saved = {} /\ done = FALSE /\ invalid = FALSE
Parse ==
  /\ ~prepared /\ ~canceled /\ attempts < 3
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<prepared,canceled,cursor,saved,done,invalid>>
Publish ==
  /\ attempts > 0 /\ ~canceled /\ prepared' = TRUE
  /\ UNCHANGED <<attempts,canceled,cursor,saved,done,invalid>>
Cancel ==
  /\ canceled' = TRUE /\ UNCHANGED <<attempts,prepared,cursor,saved,done,invalid>>
Commit(owner,offset,written) ==
  /\ prepared /\ ~done /\ cursor < 2
  /\ ~canceled
  /\ owner = 1
  /\ offset = cursor
  /\ written
  /\ cursor' = cursor + 1
  /\ done' = (cursor' = 2)
  /\ saved' = IF written THEN saved \cup {offset} ELSE saved
  /\ invalid' = (owner # 1 \/ offset # cursor \/ canceled)
  /\ UNCHANGED <<attempts,prepared,canceled>>
Next ==
  \/ Parse \/ Publish \/ Cancel
  \/ \E o \in 1..2, n \in 0..1, w \in BOOLEAN : Commit(o,n,w)
  \/ UNCHANGED vars
Authorized == ~invalid
Bounded == attempts <= 3
Complete == saved = 0..(cursor-1) /\ (done => saved = 0..1)
Witness == ~(done /\ attempts = 3)
=============================================================================
