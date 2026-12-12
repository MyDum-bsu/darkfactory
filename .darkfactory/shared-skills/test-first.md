# Test first

For a behavior change, reproduce the defect in a focused failing test before
implementation. Verify the expected assertion fails. A green baseline, syntax
error, missing import or broken runner proves nothing. Keep the test independent
of implementation and unrelated refactors. Run the same test on the candidate.

When a station requires a test-first artifact, pin baseSha, commit the tests
alone as redSha and record testDiff, redExitCode, failureReasonDigest and
touchesProdCode=false. Require a targeted red and a green candidateSha.
The worker submission always follows its enrolled schema.
