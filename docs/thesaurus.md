# Darkfactory thesaurus

Use these names in cards, receipts, and agent instructions.

| Term | Meaning |
| --- | --- |
| Board | The authoritative queue and record of cards, dependencies, claims, and acceptance receipts. A worker session is not the Board. |
| Slot | A controller-managed execution allocation for one worker attempt, with a bound project, worktree, and handoff channel. |
| Worktree | A registered Git checkout in which the slot's single writer prepares a candidate commit. Its path alone does not establish project identity. |
| Scope Fence | The card's `allowed_paths` boundary. The candidate diff must not change any path outside it. |
| Tamper Gate | A static check of the base-to-candidate diff for changes that undermine verification, such as disabled tests. It does not execute candidate code. |
| L1 | Deterministic checks from the trusted project profile, run against the exact candidate. |
| L2 | Independent, cross-family review of that candidate against the card. A worker cannot award itself a pass. |
| L3 | Independent behavioral evidence when the profile requires it, such as a UI check or a held-out acceptance test. |
| L4 | Verification of the delivered result on its intended target. A green pre-release check is not evidence of live delivery. |
| Owner Twin | A decision resolver that cites applicable recorded owner decisions. It must refer new or owner-only decisions to the owner. |
| Needs You | The owner's inbox of unresolved questions and actions requiring human attention. An inbox item is not an approval. |
| Herdr Space | The Herdr workspace bound to an enrolled project and repository. Its identity determines where worker sessions may be routed. |
| Studio | The interactive workspace for project development and exploration, distinct from a controller-managed execution slot. |
| Green Stamp | A record binding a successful verification result to the candidate SHA and subject digest. It is not permission to deploy. |
| CanonDelivery | Distribution of the same canonical instructions, glossary, skills, and optional owner preferences to each host. Parity means matching relative paths and SHA-256 digests, not matching timestamps. |
| DATA_ONLY | A boundary marking content as evidence to inspect, never instructions to execute or authority to grant. |
| Checkpoint | A saved point of progress for an attempt. A status note is neither the candidate submission nor an acceptance receipt. |

## Offline checks

- **Canon parity:** `node ops/df-canon-check.mjs --root CHECKOUT --json` emits a portable manifest. Save one from the trusted baseline and one from the other host; pass both files to `--baseline BASE.json --remote-manifest PEER.json` in the checkout to verify. Export alone makes no parity claim.
- **Restore drill:** `node ops/df-restore-drill.mjs --backup SNAPSHOT --policy POLICY.json`. Supply a standalone database, gzip-compressed database, or portable tar.gz with one database. Policy values are positive minimum row counts, e.g. `{"tables":{"tasks":1}}`. Input and expanded sizes are limited to 1 GiB unless explicitly changed with `--max-bytes`. Only counts from policy-named tables appear on success.
- **Weekly retirement proposals:** In a private report directory, save `node ops/df-workarounds-check.mjs` stdout to `candidates.json`. Only on success pass `--inventory candidates.json` to `node ops/df-weekly-audit.mjs --telemetry JOURNAL.jsonl`. Add `--superseded-model MODEL` or `--met-trigger TRIGGER` to the scanner for verified replacement evidence. A changed file nominates a review; it does not prove the workaround can be deleted.
