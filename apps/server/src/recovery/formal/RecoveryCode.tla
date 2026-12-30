---- MODULE RecoveryCode ----
EXTENDS Naturals, FiniteSets
VARIABLES revision, reserved, valid, spent, cases, invalid
vars == <<revision,reserved,valid,spent,cases,invalid>>
Init == /\ revision = 1 /\ reserved = 0 /\ valid = TRUE
        /\ spent = FALSE /\ cases = <<0,0>> /\ invalid = FALSE
Reserve == /\ valid /\ reserved = 0 /\ revision = 1
           /\ reserved' = revision /\ UNCHANGED <<revision,valid,spent,cases,invalid>>
Revoke == /\ valid' = FALSE /\ UNCHANGED <<revision,reserved,spent,cases,invalid>>
Rotate == /\ reserved = revision /\ valid /\ revision = 1
          /\ revision' = 2 /\ reserved' = 0 /\ spent' = FALSE
          /\ invalid' = ~valid /\ UNCHANGED <<valid,cases>>
Use(code) == /\ code = revision /\ ~spent
             /\ cases' = [cases EXCEPT ![code] = @+1]
             /\ spent' = TRUE /\ invalid' = (code # revision)
             /\ UNCHANGED <<revision,reserved,valid>>
Next == Reserve \/ Revoke \/ Rotate \/ Use(1) \/ Use(2) \/ UNCHANGED vars
Authority == ~invalid
Once == cases[1] <= 1 /\ cases[2] <= 1
Evidence == spent = (cases[revision] = 1)
Witness == ~(cases = <<1,1>> /\ ~valid)
====
