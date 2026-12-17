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

## Wave V22 & Reliability Hardening

Wave V22 hardens the canonical pipeline end to end: workers receive deterministic repository context before the first edit, specification quality is audited before execution, visual and performance regressions can be gated opt-in, infrastructure-only holds no longer discard verified work, and promotion to GitHub is split into two secret-scanned stages.

### 1. 1-Hop `code-context` Map in Worker Intake (`board_pipeline/code-context.mjs`)

- Worker intake prompts carry a deterministic, bounded 1-hop map of the code surrounding the task's blast radius: direct importers, direct imports, and exported symbols of the affected modules.
- The builder is pure-ESM with zero external dependencies, never executes candidate code, never follows symlinks, rejects path traversal outside the repo root, and caps output size (`DEFAULT_MAX_FILES`, `DEFAULT_MAX_CHARS`) so the prompt stays within budget.
- Workers therefore start from verified repository facts instead of re-deriving the dependency graph by trial and error, reducing scope drift and rework rounds.

### 2. Stage-2 `spec-audit` Contract (`board_pipeline/spec-audit.mjs`)

- Before execution, a clean-session read-only audit inspects the draft specification against the owner source words on exactly four axes: `contradiction`, `unilateral_decision`, `ambiguity`, `requirement_conflict`.
- The audit contract is fail-closed: verdicts are limited to `PASS` / `REWORK_SPEC`, blocking severities (`P0`, `P1`) force spec rework, and malformed or truncated auditor output never passes silently.
- A fast deterministic static validator additionally rejects placeholder markers (`TBD`/`TODO`/`FIXME`) and malformed `invariant-spec` blocks before any model call, keeping the audit cheap and reproducible.

### 3. Optional L3 Visual + Performance Regression Gate (`board_pipeline/l3-visual-gate.mjs`)

- `[CODE ONLY — opt-in]` The L3 gate renders the candidate UI at desktop (`1440x900`) and mobile (`390x844`) viewports and compares performance timings against the baseline with a default maximum regression budget of 10% (`DEFAULT_MAX_REGRESSION_PCT`).
- A regression is flagged only when both inclusive conditions hold: the relative increase reaches or exceeds the percentage threshold and the absolute delta reaches or exceeds the 25 ms noise floor (`DEFAULT_MIN_ABSOLUTE_DELTA_MS`) — both comparisons are `>=`, so exactly +10% with exactly +25 ms is already a regression (`ok=false`). For example, baseline 100 ms → candidate 115 ms is a 15% increase but only 15 ms absolute, so `evaluatePerfRegression` returns `ok=true`; this keeps the gate deterministic rather than flaky on small absolute timing noise.
- The gate fails closed on invalid URLs, malformed runner payloads, timeouts, and runner errors.
- The gate is strictly opt-in and is not enabled across all fleets by default; the mandatory-proof pipeline requires it only when `profile.l3Visual.enabled === true`, and an enabled gate without a runner fails closed with `l3_visual_runner_missing` rather than passing silently.

### 4. Fail-Closed Infra-Hold Candidate Resume (`board_pipeline/candidate-resume.mjs`)

- Candidates stopped by infrastructure-only holds (`provider_quota_exhausted`, `local_checks_error`, L2 review or mandatory-proof infrastructure errors) are persisted controller-side and resumed in a dedicated `df-resume-<hash>` thread instead of losing the verified work.
- Resume is bounded (`DEFAULT_MAX_CANDIDATE_RESUMES = 2`) and fail-closed: hold reasons outside the explicit infrastructure set never resume, task IDs, SHAs, and digests are strictly validated, and persistence is atomic (write-then-rename) so a crash mid-write cannot corrupt the resume envelope.

### 5. Two-Stage Local + `cloud-hub` Secret-Scanned GitHub Promotion (`ops/df-auto-promote.mjs`)

- Stage one runs locally on `cloud-worker`: `ops/df-auto-promote.mjs` promotes verified branches locally only while the host is idle, scans the diff for secret patterns (API keys, tokens, private keys), and executes a smoke check with automatic rollback on failure. With the default `pushAllowed = false` the script returns `promoted` without calling `git push`: the secret-scanned GitHub push is reserved for `cloud-hub`. (The script does support an opt-in push — fail-closed to allowlisted GitHub SSH remotes under `amidrent/<repo>` with an explicit blocklist — but that is not the worker's role in this deployment.)
- Stage two runs on `cloud-hub`: GitHub-bound promotion repeats the secret scan on exactly the commits being promoted, so no candidate reaches the remote without an independent scan on the hub side.
- Both stages are idle-safe and fail-closed: dirty worktrees, active git lock files, unreachable remotes, or non-allowlisted targets defer or reject the promotion instead of forcing it, and protected-branch merges continue to require explicit owner approval.
