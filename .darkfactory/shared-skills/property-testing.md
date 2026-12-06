# property-testing — invariants instead of examples

## Goal
Examples check a point; a property checks a region. For every nontrivial
transformation, formulate an invariant that must hold for every input in the
domain.

## Writer intake contract
Before dispatch, include exactly one `invariant-spec` fenced JSON block in the
pinned brief or digest-bound card specification. Name the property, input
domain, independent oracle and tests for the proposed diff. For example:

```invariant-spec
{"property":"Sorting preserves multiplicities","domain":"Arrays of signed integers including empty arrays and duplicates","oracle":"Compare input and output frequency maps","tests":["sort.test.mjs: compare maps and assert monotonic output"]}
```

These fields describe the proof; they never authorize commands. The controller
computes the test scope from Git and the import graph. Opaque changes, pipeline
code and schema changes require the full trusted L1 suite.

## Protocol
1. Choose a property from a class: round-trip (f⁻¹∘f=id), invariant (sorting
   preserves the multiset), metamorphic (monotonicity in input), or oracle
   (naive reference implementation).
2. Define the generation domain honestly: edge cases (empty, single element,
   integer boundaries, Unicode) must be generated, not filtered out.
3. Minimize the counterexample before reading it: shrink to the smallest case
   that still breaks the property.
4. Pin every discovered counterexample as a permanent regression test.

## Prohibitions
- Do not write the property "implementation equals itself" — that is a vacuum.
- Do not narrow the generator so the bug becomes unreachable.
- Do not disable shrinking or reduce run counts without a reason.

## Output
List of verified properties with run counts and counterexamples; PASS only with
`counterexamples:0`.
