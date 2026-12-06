---- MODULE OwnerPreview ----
\* A subject abstracts the (base, candidate SHA, target) tuple. Delivery,
\* durable decision and promotion are separate controller/channel steps.
Fault == "none"
VARIABLES subject, receipt, decision, returned, protected, preauth, approved, promoted
vars == <<subject, receipt, decision, returned, protected, preauth, approved, promoted>>
Init == /\ subject = "A" /\ receipt = "none" /\ decision = "none"
        /\ returned = FALSE /\ promoted = FALSE /\ protected \in BOOLEAN
        /\ preauth \in BOOLEAN /\ approved \in BOOLEAN
Delivery == /\ receipt = "none" /\ receipt' = subject /\ decision' = "open"
            /\ UNCHANGED <<subject, returned, protected, preauth, approved, promoted>>
Reply(d) == /\ decision = "open" /\ decision' = d /\ returned' = (d = "return")
            /\ UNCHANGED <<subject, receipt, protected, preauth, approved, promoted>>
Timeout == /\ (decision = "open" \/ (Fault = "TimeoutVsReturn" /\ decision = "return"))
           /\ decision' = "timeout"
           /\ UNCHANGED <<subject, receipt, returned, protected, preauth, approved, promoted>>
Swap == /\ subject = "A" /\ ~promoted /\ subject' = "B"
        /\ receipt' = IF Fault = "ShaSwap" THEN receipt ELSE "none"
        /\ decision' = IF Fault = "ShaSwap" THEN decision ELSE "none"
        /\ returned' = FALSE /\ UNCHANGED <<protected, preauth, approved, promoted>>
Promote == /\ ~promoted /\ receipt = subject
           /\ ((decision = "accept" /\ approved) \/
               (decision = "timeout" /\ preauth /\ (~protected \/ Fault = "ProtectedTimeout") /\ approved))
           /\ promoted' = TRUE
           /\ UNCHANGED <<subject, receipt, decision, returned, protected, preauth, approved>>
Next == Delivery \/ Reply("return") \/ Reply("accept") \/ Timeout \/ Swap \/ Promote \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
PreviewBoundToSubject == receipt = "none" \/ receipt = subject
ReturnPreventsPromote == returned => ~promoted
NoProtectedEffectByTimeout == (protected /\ decision = "timeout") => ~promoted
====
