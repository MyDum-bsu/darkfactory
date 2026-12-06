---- MODULE V14Activation ----
\* The reversible pilot can finish only after the live target readback and
\* post-deploy smoke exist. The named mutant completes directly after promote.
Fault == "none"
VARIABLES promoted, liveReadback, smokePassed, done
vars == <<promoted, liveReadback, smokePassed, done>>

Init ==
    /\ promoted = FALSE
    /\ liveReadback = FALSE
    /\ smokePassed = FALSE
    /\ done = FALSE

Promote ==
    /\ ~promoted
    /\ promoted' = TRUE
    /\ UNCHANGED <<liveReadback, smokePassed, done>>

LiveReadback ==
    /\ promoted
    /\ ~liveReadback
    /\ liveReadback' = TRUE
    /\ UNCHANGED <<promoted, smokePassed, done>>

Smoke ==
    /\ liveReadback
    /\ ~smokePassed
    /\ smokePassed' = TRUE
    /\ UNCHANGED <<promoted, liveReadback, done>>

Done ==
    /\ promoted
    /\ ~done
    /\ ((liveReadback /\ smokePassed) \/ Fault = "DoneWithoutLiveEvidence")
    /\ done' = TRUE
    /\ UNCHANGED <<promoted, liveReadback, smokePassed>>

Next == Promote \/ LiveReadback \/ Smoke \/ Done \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

DoneImpliesLiveReadbackAndSmoke == done => (promoted /\ liveReadback /\ smokePassed)
====
