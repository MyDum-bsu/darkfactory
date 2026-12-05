---- MODULE CanonDelivery ----
\* Canon edits reach fleet hosts only after the memory exam gate passes.
\* Completion requires every enrolled host to read back the candidate digest;
\* drift on any host rolls the delivery back instead of completing partial.
Fault == "none"
VARIABLES examined, staged, drifted, status
vars == <<examined, staged, drifted, status>>
Hosts == {"cloud-hub", "cloud-worker", "laptop"}
Init == /\ examined = FALSE
        /\ staged = [h \in Hosts |-> FALSE]
        /\ drifted = [h \in Hosts |-> FALSE]
        /\ status = "idle"
ExamPass == /\ ~examined /\ examined' = TRUE
            /\ UNCHANGED <<staged, drifted, status>>
\* Post-stage bytes on a host may match the candidate or drift; the environment
\* chooses, the delivery protocol must cope with either outcome.
Stage(h) == /\ status = "idle" /\ ~staged[h]
            /\ (examined \/ Fault = "PromoteUnexamined")
            /\ staged' = [staged EXCEPT ![h] = TRUE]
            /\ \E b \in BOOLEAN: drifted' = [drifted EXCEPT ![h] = b]
            /\ UNCHANGED <<examined, status>>
Complete == /\ status = "idle"
            /\ \A h \in Hosts: staged[h]
            /\ ((\A h \in Hosts: ~drifted[h]) \/ Fault = "CompleteWithPartialDrift")
            /\ status' = "complete"
            /\ UNCHANGED <<examined, staged, drifted>>
Rollback == /\ status = "idle"
            /\ \E h \in Hosts: staged[h] /\ drifted[h]
            /\ status' = "rolledback"
            /\ staged' = [h \in Hosts |-> FALSE]
            /\ drifted' = [h \in Hosts |-> FALSE]
            /\ UNCHANGED examined
Next == ExamPass \/ (\E h \in Hosts: Stage(h)) \/ Complete \/ Rollback \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
PromoteRequiresExamPass == (\E h \in Hosts: staged[h]) => examined
CompleteRequiresAllHostsParity == status = "complete" => \A h \in Hosts: staged[h] /\ ~drifted[h]
====
