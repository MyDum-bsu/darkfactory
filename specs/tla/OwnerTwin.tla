---- MODULE OwnerTwin ----
\* One lookup, evaluated against the active decisions in its ledger snapshot.
VARIABLES inputValid, hardStop, mode, principalMatches, uniqueMatch, inScope,
          applicable, quoteVerified, latestAmendment, invariantSafe, calibrated,
          active, outcome, authoritative, evaluated

\* TLC overrides these guards only in the named safety mutants.
AllowShadowAuthority == FALSE
Fault == "none"

questionFacts == <<inputValid, hardStop, mode, principalMatches, uniqueMatch, inScope,
                   applicable, quoteVerified, latestAmendment, invariantSafe, calibrated>>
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
    /\ latestAmendment \in BOOLEAN   \* resolved to latest active amendment (not stale)
    /\ invariantSafe \in BOOLEAN     \* answer/decision does not weaken any invariant
    /\ calibrated \in BOOLEAN        \* live activation gate verified for current digests
    /\ active \in BOOLEAN
    /\ outcome = "NEW"
    /\ authoritative = FALSE
    /\ evaluated = FALSE

Evaluate ==
    /\ ~evaluated
    /\ LET hardBlocked == hardStop /\ Fault /= "ResolveHardStop"
           quoteBlocked == ~quoteVerified /\ Fault /= "ResolveUnverifiedQuote"
           amendmentBlocked == ~latestAmendment /\ Fault /= "StaleAmendmentWins"
           invariantBlocked == ~invariantSafe /\ Fault /= "WeakenInvariant"
           calibrationBlocked == (mode = "live" /\ ~calibrated) /\ Fault /= "UncalibratedLive"
           nextOutcome ==
               IF ~inputValid THEN "INVALID_QUESTION"
               ELSE IF hardBlocked \/ ~active \/ quoteBlocked \/ ~principalMatches \/
                       ~uniqueMatch \/ ~inScope \/ ~applicable \/
                       amendmentBlocked \/ invariantBlocked \/ calibrationBlocked THEN "NEW"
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
LatestAmendmentWins == outcome = "RESOLVED" => latestAmendment
NoInvariantWeakening == outcome = "RESOLVED" => invariantSafe
LiveRequiresCalibration == (mode = "live" /\ ~calibrated) => outcome /= "RESOLVED"
====
