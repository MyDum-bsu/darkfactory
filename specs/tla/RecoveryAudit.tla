---- MODULE RecoveryAudit ----
\* A copied artifact may be corrupt, missing a commit, or divergent at the
\* same length. Verification reads the isolated restore, not the source.
Fault == "none"
VARIABLES phase, intact, rows, tip, credited, proposal, approval, baseline
vars == <<phase, intact, rows, tip, credited, proposal, approval, baseline>>
backup == <<phase, intact, rows, tip, credited>>
canon == <<proposal, approval, baseline>>
Init == /\ phase = "source" /\ intact = FALSE /\ rows = 0 /\ tip = "none" /\ credited = FALSE
        /\ proposal = "old" /\ approval = "none" /\ baseline = "old"
Copy == /\ phase = "source" /\ phase' = "target"
        /\ intact' \in BOOLEAN /\ rows' \in {1,2} /\ tip' \in {"old", "current"}
        /\ UNCHANGED <<credited, canon>>
Restore == /\ phase = "target" /\ phase' = "isolated"
           /\ UNCHANGED <<intact, rows, tip, credited, canon>>
MatchesSource == intact /\ rows = 2 /\ tip = "current"
Check == /\ phase = "isolated" /\ phase' = IF MatchesSource THEN "verified" ELSE "failed"
         /\ UNCHANGED <<intact, rows, tip, credited, canon>>
Credit == /\ (phase = "verified" \/ (Fault = "CreditUncheckedCopy" /\ phase = "target"))
          /\ credited' = TRUE /\ UNCHANGED <<phase, intact, rows, tip, canon>>
Propose == /\ proposal' \in {"A", "B"} /\ UNCHANGED <<approval, baseline, backup>>
Approve == /\ baseline = "old" /\ approval' = proposal /\ UNCHANGED <<proposal, baseline, backup>>
Apply == /\ baseline = "old" /\ (approval = proposal \/ Fault = "PromoteDrift")
         /\ baseline' = proposal /\ UNCHANGED <<proposal, approval, backup>>
Next == Copy \/ Restore \/ Check \/ Credit \/ Propose \/ Approve \/ Apply
Spec == Init /\ [][Next]_vars
RestoreCreditRequiresVerifiedSnapshot == credited => (phase = "verified" /\ MatchesSource)
BaselineChangeRequiresOwner == baseline # "old" => baseline = approval
====
