# Darkfactory Architecture Notes

See [ARCHITECTURE.generated.md](ARCHITECTURE.generated.md) for the deterministic wiring census and [STATUS.md](STATUS.md) for the verified baseline.

## Contract-First Disjoint-Scope Parallelism

When executing multi-module sprints on Darkfactory itself, independent blocks may fan out in parallel across isolated git worktrees only under strict contract-first boundaries:

1. **Disjoint Scope Fences:** Every parallel block pins an explicit `allowed_paths` set such that `allowed_paths_A intersection allowed_paths_B = empty`. No two parallel writers may touch the same file or directory prefix.
2. **Frozen Hot Core:** Shared hot seams (`board_pipeline/controller.mjs`, `board_pipeline/dispatcher.mjs`, `board_pipeline/run-isolated.mjs`, `board_pipeline/acceptance.mjs`, `board_pipeline/merge-queue.mjs`, `package.json`, `package-lock.json`) remain strictly frozen during parallel fan-out; workers implement standalone modules against pinned interface contracts (`specs/`) and offline unit tests.
3. **Single Seam Integration Pass:** After all disjoint blocks pass isolated verification, a single integrator merges the blocks on an integration branch, wires the hot seams with full backward compatibility, and adds cross-pillar end-to-end seam tests (`board_pipeline/reliability-seams.test.mjs`).
4. **Mandatory Integration Gates Before Merge:** Integration branches must pass full deterministic L1 (`npm test`, core purity, ASCII/English prompt invariants), formal TLA+ verification (`npm run test:tla`), L3 holdout/visual checks, and independent cross-family L2 review on the exact candidate SHA before merge.
5. **Canonical Product Repo Boundary:** Product repositories are never developed via ad-hoc parallel branches outside the queue; all product work routes strictly through the canonical Board + Dispatcher + Scope-Lock Scheduler pipeline.

## Wave V21 Runtime Architecture

Wave V21 operationalizes bounded multi-writer parallelism inside the canonical pipeline with fail-closed isolation across dispatch, execution, verification, merging, enqueue, and Control Room observability.

### 1. Fail-Closed Disjoint-Scope Scheduling (`board_pipeline/scope-disjoint.mjs`, `board_pipeline/dispatcher.mjs`)

- **Default Single-Writer Posture:** `createDispatcher` defaults `maxDisjointWritersPerRepo` to `1`. Parallel writers on a single `repo_id` are strictly opt-in (`maxDisjointWritersPerRepo >= 2`).
- **POSIX Scope Disjointness:** `normalizeScopePattern`, `scopesOverlap`, `touchesHotCore`, `areScopesDisjoint`, and `selectDisjointBatch` prove pairwise disjointness before admitting multiple writers on one repository. Any malformed pattern (control characters, wildcards, `..`, `.`, `~`, `\`, absolute paths, drive letters, `//`, or empty sets), overlapping path/prefix, or touch of `DEFAULT_HOT_CORE_PATHS` fails closed and forces exclusive single-writer serialization.
- **Zero Reverse Core Leaks:** Core scheduling primitives live in `board_pipeline/`; operational wrappers (`ops/`) import from `board_pipeline/`, never the reverse (`ops/core-purity.test.mjs`).

### 2. Ephemeral Per-Task Worktrees (`board_pipeline/slot.mjs`, `board_pipeline/dispatcher.mjs`)

- When `maxDisjointWritersPerRepo > 1` admits a non-exclusive candidate with a strict positive numeric task ID (`^[1-9]\d*$`), `resolveTaskWorktreePath(baseWorktree, taskId, { concurrent: true })` allocates an isolated ephemeral worktree path `<baseWorktree>-t<taskId>`.
- Invalid base paths, non-numeric task IDs, or active worktree collisions fail closed and fall back to exclusive single-writer admission rather than sharing a working directory between two writers.

### 3. Host-Wide Heavy-Gate Semaphore (`board_pipeline/dispatcher.mjs`)

- `createHeavyGateSemaphore({ maxConcurrent })` (default `maxHeavyGates = 1`) bounds concurrent heavy verification runs (such as Docker L1 test suites) across all active writers on the host.
- Waiters acquire permits in FIFO order, `release()` is idempotent, and `AbortSignal` cancels queued waiters cleanly without leaking permits or oversubscribing host RAM/CPU.

### 4. Serialized Merge-Queue and Post-Rebase Re-Verification (`board_pipeline/merge-queue.mjs`)

- `localIntegrationQueue` serializes candidate integrations per integration branch through a FIFO queue and compare-and-swap ref updates (`git update-ref` with `expectedHead`).
- **Fast-Forward Scope Proof:** Fast-forward candidates verify every changed path against `allowed_paths` (`scope_violation` returns to the worker without moving the ref).
- **Rebase and Reverify:** Non-fast-forward candidates rebase onto the current integration head in a temporary detached worktree, re-check the rebased diff against `allowed_paths`, and execute mandatory post-rebase `reverify` / `runSmokeCheck` before advancing the integration branch. Protected branches (`main`, `master`, `production`, `release/*`) continue to require cryptographic owner approval.

### 5. Contract-First Wave Enqueue (`ops/factory-enqueue.mjs`)

- `ops/factory-enqueue.mjs` accepts optional `--contract-digest <64-hex-sha256>` validated strictly against `/^[0-9a-f]{64}$/` (rejecting invalid or duplicate values with `contract_digest_invalid` before calling `vb`) and emits the Board label `contract_digest=<sha>` so parallel wave cards pin a shared contract digest.
- `contract_digest` is a reserved label: raw `--label contract_digest=...` spoofing is rejected fail-closed with `label_invalid`.

### 6. Disjoint-Aware Control Room Visibility (`ops/control-room/aggregator.mjs`)

- `classifyRepoSlots` imports `areScopesDisjoint` from `board_pipeline/scope-disjoint.mjs` to evaluate concurrent active writers (`running` / `rework`) per `repo_id`.
- When `>= 2` active tasks run on one `repo_id`, Control Room suppresses false `multiWriterWarnings` and reports them under `repoSlots.disjointParallelSlots` only when every concurrent pair has proven disjoint `allowed_paths` (excluding hot-core paths) and distinct, non-nested worktree paths (observed from live controller events/slots, BB thread `environmentPath` / `bb thread show` `environment.path`, or fallback task metadata when no live thread is bound).
- Any overlapping scope, hot-core touch, missing/invalid scope, shared/nested/missing worktree, or live BB thread with an unallocated (`null`) environment fails closed with a hard entry in `repoSlots.multiWriterWarnings` instead of falling back to static base worktree labels.
