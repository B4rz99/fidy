---- MODULE Pagination ----
EXTENDS Naturals, Sequences
VARIABLES matching, cursor, pageSize, seen, done
\* Descending occurrence, creation and ID order is 1,2,4,3.
Ids == 1..4
Position(i) == CASE i = 1 -> <<2,1,1>> [] i = 2 -> <<1,2,2>>
                  [] OTHER -> <<1,1,i>>
After(i,j) ==
  LET a == Position(i)
      b == Position(j)
  IN a[1] < b[1] \/ (a[1] = b[1] /\ (a[2] < b[2] \/ (a[2] = b[2] /\ a[3] < b[3])))
Newest(rows) == CHOOSE i \in rows : \A j \in rows : i = j \/ After(j,i)
Init ==
  /\ matching \in SUBSET Ids /\ cursor = 0 /\ pageSize \in 1..2
  /\ seen = <<>> /\ done = FALSE
Fetch ==
  LET rows == {i \in matching : cursor = 0 \/ After(i,cursor)}
      first == IF rows = {} THEN 0 ELSE Newest(rows)
      rest == rows \ {first}
      two == pageSize = 2 /\ rest # {}
      last == IF two THEN Newest(rest) ELSE first
  IN /\ ~done
     /\ cursor' = last
     /\ seen' = IF first = 0 THEN seen ELSE IF two THEN Append(Append(seen,first),last) ELSE Append(seen,first)
     /\ done' = (rest \ {last} = {})
     /\ UNCHANGED <<matching,pageSize>>
Next == Fetch \/ UNCHANGED <<matching,cursor,pageSize,seen,done>>
Expected == SelectSeq(<<1,2,4,3>>,LAMBDA i : i \in matching)
Ordered == Len(seen) <= Len(Expected) /\ seen = SubSeq(Expected,1,Len(seen))
Complete == ~done \/ seen = Expected
====
