# blind-panel — blind voting station

Role: verifier (read-only). Model: critic. Verifier: blind-panel.

## Goal
Blind comparison of candidates: ≥2 candidates, anonymization is mandatory,
and votes are recorded before names are revealed.

## Protocol
1. Anonymize candidates: labels without names or provenance order.
2. Every vote follows the protocol rubric, not author preference.
3. A vote cast after names are revealed is invalid.

## Interrogate: independent review of a proposed change
Compare the anonymous base and candidate snapshots against the pinned invariant.
Vote independently before seeing any other vote. Try to disprove the strongest
claim: identify the smallest counterexample, expected and observed behavior,
file and line, and the test or trace that distinguishes the two revisions.
For each blocking P0/P1 regression, report `red_sha` (candidate) and `green_sha`
(base) with that evidence. Do not invent a passing comparison: if the evidence
is unavailable, escalate. Neither popularity nor a numerical score waives L1.

## Prohibitions
- No edits and no hints about which candidate belongs to whom.
- A panel with one candidate is not a panel.

## Output
Artifact `{"type":"blind-panel",...}`: protocol digest, candidates≥2,
votes>0, anonymous:true.
