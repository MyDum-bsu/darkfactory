# Darkfactory Architecture Notes

See [ARCHITECTURE.generated.md](ARCHITECTURE.generated.md) for the deterministic wiring census and [STATUS.md](STATUS.md) for the verified baseline.

## Contract-First Disjoint-Scope Parallelism

When executing multi-module sprints on Darkfactory itself, independent blocks may fan out in parallel across isolated git worktrees only under strict contract-first boundaries:

1. **Disjoint Scope Fences:** Every parallel block pins an explicit `allowed_paths` set such that `allowed_paths_A intersection allowed_paths_B = empty`. No two parallel writers may touch the same file or directory prefix.
2. **Frozen Hot Core:** Shared hot seams (`board_pipeline/controller.mjs`, `board_pipeline/dispatcher.mjs`, `board_pipeline/run-isolated.mjs`, `package.json`) remain strictly frozen during parallel fan-out; workers implement standalone modules against pinned interface contracts (`specs/`) and offline unit tests.
3. **Single Seam Integration Pass:** After all disjoint blocks pass isolated verification, a single integrator merges the blocks on an integration branch, wires the hot seams with full backward compatibility, and adds cross-pillar end-to-end seam tests (`board_pipeline/reliability-seams.test.mjs`).
4. **Mandatory Integration Gates Before Merge:** Integration branches must pass full deterministic L1 (`npm test`, core purity, ASCII/English prompt invariants), formal TLA+ verification (`npm run test:tla`), L3 holdout/visual checks, and independent cross-family L2 review on the exact candidate SHA before merge.
5. **Canonical Product Repo Boundary:** Product repositories are never developed via ad-hoc parallel branches outside the queue; all product work routes strictly through the canonical Board + Dispatcher + Scope-Lock Scheduler pipeline.
