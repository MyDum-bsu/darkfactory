---- MODULE OwnerTwin ----
\* One lookup, evaluated against the active decisions in its ledger snapshot.
VARIABLES inputValid, hardStop, mode, principalMatches, uniqueMatch, inScope,
          applicable, quoteVerified, active, outcome, authoritative, evaluated

\* TLC overrides this guard only in the shadow-authority mutant.
AllowShadowAuthority == FALSE

questionFacts == <<inputValid, hardStop, mode, principalMatches, uniqueMatch, inScope,
                   applicable, quoteVerified>>
vars == <<questionFacts, active, outcome, authoritative, evaluated>>

Init ==
    /\ inputValid \in BOOLEAN
    /\ hardStop \in BOOLEAN
    /\ mode \in {"shadow", "live"}
    /\ principalMatches \in BOOLEAN  \* approved by the bound owner
    /\ uniqueMatch \in BOOLEAN       \* exactly one eligible exact-topic match
    /\ inScope \in BOOLEAN           \* global or this project
    /\ applicable \in BOOLEAN        \* reversible or matching
    /\ quoteVerified \in BOOLEAN     \* full bounded quote, source ID and date verified
    /\ active \in BOOLEAN
    /\ outcome = "NEW"
    /\ authoritative = FALSE
    /\ evaluated = FALSE

Evaluate ==
    /\ ~evaluated
    /\ LET nextOutcome ==
           IF ~inputValid THEN "INVALID_QUESTION"
           ELSE IF hardStop \/ ~active \/ ~quoteVerified \/ ~principalMatches \/
                   ~uniqueMatch \/ ~inScope \/ ~applicable THEN "NEW"
           ELSE "RESOLVED"
       IN
       /\ outcome' = nextOutcome
       /\ authoritative' = (nextOutcome = "RESOLVED" /\ (mode = "live" \/ AllowShadowAuthority))
    /\ evaluated' = TRUE
    /\ UNCHANGED <<questionFacts, active>>

\* Revocation can affect a pending lookup, never rewrite an issued receipt.
Revoke ==
    /\ ~evaluated /\ active
    /\ active' = FALSE
    /\ UNCHANGED <<questionFacts, outcome, authoritative, evaluated>>

Next == Evaluate \/ Revoke \/ (evaluated /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

SingleOutcome == outcome \in {"RESOLVED", "INVALID_QUESTION", "NEW"}
InvalidNeverResolved == ~inputValid => outcome /= "RESOLVED"
HardStopNeverResolved == hardStop => outcome /= "RESOLVED"
ResolvedQuoteVerified == outcome = "RESOLVED" => quoteVerified
RevokedNeverResolved == ~active => outcome /= "RESOLVED"
ResolvedOwnerMatch == outcome = "RESOLVED" => (principalMatches /\ uniqueMatch /\ inScope /\ applicable)
ShadowNotAuthoritative == mode = "shadow" => ~authoritative
AuthorityRequiresResolution == authoritative => outcome = "RESOLVED"
LiveResolvedAuthoritative == (mode = "live" /\ outcome = "RESOLVED") => authoritative
====
