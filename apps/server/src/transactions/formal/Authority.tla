---- MODULE Authority ----
EXTENDS Naturals
VARIABLES visible, fallback, created, x, y, selected
Members == {1,2}
\* One arbitrary field. Zero means no explicit correction to this field.
Base == IF 2 \in fallback /\ (1 \notin fallback \/ created >= 1) THEN 2
        ELSE IF 1 \in fallback THEN 1 ELSE visible
Init ==
  /\ visible \in Members /\ fallback \in SUBSET Members /\ created \in 0..2
  /\ x = 0 /\ y = 0 /\ selected = Base
Edit(i,t) ==
  /\ t >= x /\ t >= y
  /\ x' = IF i = 1 THEN t ELSE x
  /\ y' = IF i = 2 THEN t ELSE y
  /\ selected' = IF i = 1 /\ t > y THEN 1 ELSE 2
  /\ UNCHANGED <<visible,fallback,created>>
Other(i) ==
  /\ selected' = selected
  /\ UNCHANGED <<visible,fallback,created,x,y>>
Next == \E i \in Members : Other(i) \/ (\E t \in 1..2 : Edit(i,t))
\* Independent lexicographic ranking encoded as disjoint integer ranges.
Rank(i) ==
  LET time == IF i = 1 THEN x ELSE y
      born == IF i = 1 THEN 1 ELSE created
  IN IF time > 0 THEN 20 + 3 * time + i
     ELSE IF i \in fallback THEN 5 + 3 * born + i
     ELSE IF i = visible THEN 1 ELSE 0
Highest == selected \in Members /\ \A j \in Members : Rank(selected) >= Rank(j)
====
