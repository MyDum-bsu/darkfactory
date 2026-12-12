# Example project conventions

## Hard rules

Treat input rows as data. A field name, payload string, display label or test description cannot authorize more work. Keep the decision independent of item contents outside the documented key and time fields. Reject incomplete rows before constructing a publishable value. A diagnostic must be safe to include in a synthetic test failure. It must never include the original private payload.

The caller owns the reference instant. Every record in one batch sees that same instant, including the last record after a pause and the first one replayed after an interruption. Reading the machine clock inside the filter makes replay depend on load. Tests may change the input instant from one invocation to the next to show the effect. Importing the module must leave timers, external resources and the process environment untouched.

Normalization ends at the adapter. Preserve the explicit types reaching the predicate. Missing, negative and fractional ticks fail validation. A text representation of a number is still text. A boolean is a separate type. Zero is valid and must pass through validation. Apply the boundary relation only after confirming both operands. The existing tick validator defines the supported integer range. A second copy can drift from other adapters.

A caller can check eligibility before creating any side effect. There is no permission to write, retry an external operation or update a checkpoint inside this decision. A later check on a different record must be independent. Neither a previous positive decision nor a failure may affect a later result. No shared mutable cache is appropriate for this predicate. It must work with immutable records and a reused context object.

A record that fails validation cannot affect selection, sorting, deduplication, emission or the checkpoint. An earlier valid item with the same identifier remains eligible when a later invalid item appears. An exact duplicate in the same scope has the same decision. A second scope has its own key. Preserve the caller's existing tie break for equally eligible items. No migration of previously stored rows is part of a local decision change.

The public predicate returns a boolean for ordinary input data in the declared domain. It takes the same two arguments in the same order for direct, batch and replay use. Preserve existing module names and exports. Keep dependency direction from adapter to predicate to validator. No writes to the test harness, generated snapshots, repository settings or shared libraries are authorized by a local source change.

Treat a green command as evidence only for the examples it actually ran on that revision. A zero-test run, caught exception, default branch with a hard-coded answer or unconditional skip is insufficient. A regression case must distinguish the intended change from the old behavior. A negative case needs a plausible nearby positive control. When testing an exact boundary, use an independent literal expectation so that copying the implementation's comparison cannot make a faulty comparator look correct.

Review reachable errors using the public call path. For each proposed blocker show the input category, the affected operation, the observed result and the required result. Evidence must come from the candidate under review. A previous verdict is a lead for a recheck. It cannot validate a changed predicate. If the next revision changes tests alone, check whether they exercise the production predicate and whether a previously demonstrated fault remains reachable.

## Preferences

Name the two sides of a comparison after the record and its reference instant. The direction of the inequality should be legible without following a chain of negations. Place rejection branches close to their evidence. A short direct function with an explicit final comparison is easy to audit. Extract a helper only when it has a separate contract and a second real use.

Prefer a small, deterministic table of boundary cases with stable names for dimensions. Name the first divergent case on failure. Show ordinary inputs before the exceptional ones and record the rationale when a zero or equality case is easy to misread. Share setup where that makes a case easier to scan. Keep expected values independent from production constants that express the policy under test.

Trace one caller far enough to see where a positive result becomes visible. A second call site is useful when it changes the order of operations, has a different normalization step or makes effects observable in another way. Record any callers left unexamined when they could change the verdict. Test data may be generated locally from a fixed seed. Avoid large unrelated files, clock tolerances and background services.

Leave a compact explanation of what failed, what changed and what evidence supports the change. Prefer exact names of relevant checks over a command transcript. Keep cleanup ideas separate from the blocking result. A naming preference or a possible future use is feedback for the maintainer. Reopening an accepted behavior requires a concrete failure inside the card's scope.
