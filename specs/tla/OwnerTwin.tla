---- MODULE OwnerTwin ----
\* Abstract safety model of the deterministic Owner Twin decision boundary.
\* The model intentionally contains no LLM behavior: a resolution exists only
\* after the ALWAYS_OWNER pre-gate, revocation state, and verbatim citation
\* verification have all been represented as boolean facts.

EXTENDS Naturals

VARIABLES
    inputValid,       \* the question has an eligible kind, shape, size, and mode
    hardStop,         \* deterministic ALWAYS_OWNER pre-gate fired
    quoteVerified,    \* verbatim_quote is a programmatically verified substring
    active,           \* the cited owner decision is active (not revoked/superseded)
    mode,             \* "shadow" or "live"
    outcome,          \* exactly one strict outcome
    authoritative,    \* automation may consume the answer as authority
    evaluated         \* the deterministic transition has been computed

vars == <<inputValid, hardStop, quoteVerified, active, mode, outcome, authoritative, evaluated>>

Init ==
    /\ inputValid \in {TRUE, FALSE}
    /\ hardStop \in {TRUE, FALSE}
    /\ quoteVerified \in {TRUE, FALSE}
    /\ active \in {TRUE, FALSE}
    /\ mode \in {"shadow", "live"}
    /\ outcome = "NEW"
    /\ authoritative = FALSE
    /\ evaluated = FALSE

Evaluate ==
    /\ ~evaluated
    /\ LET nextOutcome ==
           IF inputValid = FALSE THEN "INVALID_QUESTION"
           ELSE IF hardStop \/ ~active \/ ~quoteVerified THEN "NEW"
           ELSE "RESOLVED"
       IN
       /\ outcome' = nextOutcome
       /\ authoritative' = (nextOutcome = "RESOLVED" /\ mode = "live")
       /\ evaluated' = TRUE
    /\ UNCHANGED <<inputValid, hardStop, quoteVerified, active, mode>>

Revoke ==
    /\ active
    /\ active' = FALSE
    /\ quoteVerified' = FALSE
    /\ authoritative' = FALSE
    /\ outcome' = IF outcome = "RESOLVED" THEN "NEW" ELSE outcome
    /\ UNCHANGED <<inputValid, hardStop, mode, evaluated>>

Next == Evaluate \/ Revoke
Spec == Init /\ [][Next]_vars

SingleOutcome ==
    outcome \in {"RESOLVED", "INVALID_QUESTION", "NEW"}

InvalidNeverResolved ==
    inputValid = FALSE => outcome /= "RESOLVED"

HardStopNeverResolved ==
    hardStop => outcome /= "RESOLVED"

ResolvedQuoteVerified ==
    outcome = "RESOLVED" => quoteVerified

RevokedNeverResolved ==
    ~active => outcome /= "RESOLVED"

ShadowNotAuthoritative ==
    mode = "shadow" => authoritative = FALSE

====
