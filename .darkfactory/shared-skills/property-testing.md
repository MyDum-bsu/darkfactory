# Property tests

Use the pinned invariant-spec property, domain, independent oracle and tests.
Exercise the whole domain including empty inputs, boundaries, duplicates and
Unicode where applicable. Use round trips, metamorphic checks or an independent
reference. Never compare the implementation with itself. Shrink failures into
permanent regression tests. Do not narrow coverage or reduce runs to pass.

Report property names, run counts and counterexamples when requested. Passing
requires zero counterexamples. The controller alone selects trusted L1 commands.
