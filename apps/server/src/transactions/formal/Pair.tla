---- MODULE Pair ----
EXTENDS Naturals
VARIABLES amount, currency, direction, rows, sources, linked
\* The first member is fixed. Each component of the second can match or differ.
First == <<1,"USD","out">>
Second == <<amount,currency,direction>>
Originals == {<<1,First>>,<<2,Second>>}
Evidence == {<<1,"statement">>,<<2,"manual">>}
Init ==
  /\ amount \in 1..2 /\ currency \in {"USD","COP"} /\ direction \in {"out","in"}
  /\ rows = Originals /\ sources = Evidence /\ linked = FALSE
Link ==
  /\ ~linked /\ amount = 1 /\ currency = "USD" /\ direction = "out"
  /\ linked' = TRUE
  /\ rows' = rows /\ sources' = sources
  /\ UNCHANGED <<amount,currency,direction>>
Unlink ==
  /\ linked /\ linked' = FALSE
  /\ UNCHANGED <<amount,currency,direction,rows,sources>>
Next == Link \/ Unlink \/ UNCHANGED <<amount,currency,direction,rows,sources,linked>>
Eligible == linked => First = Second
Preserved == rows = Originals /\ sources = Evidence
====
