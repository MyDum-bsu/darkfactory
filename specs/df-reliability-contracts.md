# Darkfactory Reliability & V17 Contract-First Interface Blueprint

This document pins the exact file boundaries, module exports, and JSON schemas for parallel development across disjoint git worktrees. Parallel module workers MUST NOT modify hot shared files (`board_pipeline/controller.mjs`, `board_pipeline/dispatcher.mjs`, `package.json`, `board_pipeline/run-isolated.mjs`) — those seams are wired in a single integration pass after all module blocks are green.

## Global Invariants (ALL Blocks)
- Pure ESM (`.mjs`, zero new runtime npm dependencies) or Python 3 stdlib (`gitmark.py`).
- Pure ASCII (`non_ascii_added = 0`) for all new/modified code, comments, and tests.
- Strictly zero `board_pipeline/ -> ops/` imports (`node --test ops/core-purity.test.mjs` must pass).
- Strictly fail-closed on invalid inputs, symlink escapes, timeouts, or missing required fields.
- Zero real network, Docker, disk-mutation, or `hc` subprocess side effects in unit tests (use DI runners/probes).
- Avoid literal `return true;`, `return false;`, `return;` directly inside `test(...)` / `it(...)` callback bodies (tamper-gate discipline).

## Block 2: Core Reliability Engines (`sprint/rel-core-engines`)
Allowed files ONLY:
- `board_pipeline/preflight.mjs`, `board_pipeline/preflight.test.mjs`
- `board_pipeline/failure-taxonomy.mjs`, `board_pipeline/failure-taxonomy.test.mjs`
- `board_pipeline/tamper-gate.mjs`, `board_pipeline/tamper-gate.test.mjs`
- `board_pipeline/l3-visual-gate.mjs`, `board_pipeline/l3-visual-gate.test.mjs`
- `board_pipeline/deploy-runner.mjs`, `board_pipeline/deploy-runner.test.mjs`

Required contracts:
1. `board_pipeline/preflight.mjs`:
   - `export async function runPreflight({ worktree, baseSha, policy, checkRunner, providerProbe, diskProbe, branchSyncProbe, minFreeGiB = 8, baseCheckEnabled = false } = {})`
   - Checks in strict fail-closed order: `disk_floor` (`preflight_disk_low`), `branch_sync` (`preflight_branch_drift`), `provider_health` (`preflight_provider_unavailable` or fallback via `selectedFallbackSeats`), `base_l1_baseline` (`preflight_base_broken`).
   - Returns `{ ok, durationMs, checks, selectedFallbackSeats, errorCode, detail }`.
2. `board_pipeline/failure-taxonomy.mjs`:
   - `export const DEFAULT_MAX_TRANSIENT_RETRIES = 2;`
   - `export function classifyFailureAction(reason)` -> `{ action: 'transient_retry' | 'envelope_rework' | 'hard_hold', maxRetries: number, reason: string }`.
   - `export function shouldQuarantineTask({ taskId, reason, retryCount, maxTransientRetries = 2 })` and `export function filterRunnableTasks({ tasks, quarantinedIds })` so independent queued tasks proceed while tasks whose `needs` transitively depend on a quarantined task stay waiting.
3. `board_pipeline/tamper-gate.mjs`:
   - Fix `analyzeDiff` so `return` statements inside helper function declarations/methods/arrow blocks (e.g. `matches() { return true; }`, `closest() { return null; }`) that do NOT short-circuit a `test(...)` / `it(...)` callback body do NOT trigger false-positive `assertion_weakened`.
   - Keep strict detection of genuine early `return` directly inside `test(...)` / `it(...)` callbacks, `test.skip`/`test.only`, assertion deletion, and lowered thresholds.
4. `board_pipeline/l3-visual-gate.mjs`:
   - `export async function evaluateL3VisualGate({ url, checks = [], runner, timeoutMs = 30000 } = {})`
   - Enforces `consoleErrors.length === 0` (`l3_console_error`), `horizontalOverflowPx <= 0` (`l3_horizontal_overflow`), `rawMathDelimitersFound === 0` when `checkMathRendering: true` (`l3_raw_math_leak`), `failedAssetRequests.length === 0` (`l3_asset_failed`), plus optional custom assertions. Fail-closed on runner error/timeout (`l3_runner_failed`).
   - Returns `{ ok, violations, checkedViewports, durationMs }`.
5. `board_pipeline/deploy-runner.mjs`:
   - Preserve ALL existing exports (`DEPLOY_TARGET_MODES`, `ALWAYS_OWNER`, `createDeployRunner`, `isDeployRunner`).
   - Add `export async function runCanaryDeploy({ target, releaseRef, stageFn, swapFn, smokeFn, rollbackFn, l3GateFn, ownerApprovalReceipt = null } = {})`:
     * Rejects red-stop actions (`git push`, secret leakage patterns, destructive schema drop) without valid `ownerApprovalReceipt` -> `{ ok: false, rolledBack: false, failedStage: 'red_stop', reason: 'deploy_red_stop_blocked' }`.
     * Runs strictly `stageFn -> swapFn -> smokeFn -> optional l3GateFn`.
     * On `smokeFn` or `l3GateFn` failure/throw, immediately runs `rollbackFn` and returns `{ ok: false, rolledBack: true, rollbackError, failedStage, reason }`.

## Block 3: Zero-LLM Error-Signature Watchdog (`sprint/rel-04-watchdog`)
Allowed files ONLY:
- `ops/df-error-watchdog.mjs`, `ops/df-error-watchdog.test.mjs`
- `ops/df-weekly-audit.mjs`, `ops/df-weekly-audit.test.mjs`

Required contracts:
1. `ops/df-error-watchdog.mjs`:
   - `export function normalizeErrorSignature(line)` -> `{ signature, template }` (strips ISO timestamps, PIDs, UUIDs, 40-char SHAs, absolute home paths, numeric port/ms jitter, and secret tokens `Bearer ...`, `key=...`, `token=...`, `sk-...`, `ghp_...`).
   - `export async function collectErrorSignatures({ sources = [], sinceMs = 0, nowMs = Date.now(), maxLinesPerSource = 2000 } = {})` -> `{ totalLines, matchedLines, signatures: [{ signature, template, count, firstSeen, lastSeen, slots, sampleReason }] }`.
   - `export function rankFrictionToGuardCandidates(signatures, { minCount = 2, limit = 5 } = {})` -> deterministic sort `(count desc, lastSeen desc, signature asc)` returning `[{ signature, count, slots, suggestedAction, summary }]`.
   - CLI support `--json` / `--state-root DIR` read-only.
2. `ops/df-weekly-audit.mjs`:
   - Accept optional `errorWatchdog` input (or `{ errorSources }`) in `weeklyAudit(...)` and attach optional `errorWatchdog` summary when provided, keeping all existing outputs and tests 100% backward compatible.

## Block 4: V20 Herdr LeadLiveness Monitor (`sprint/rel-05-lead-liveness`)
Allowed files ONLY:
- `ops/herdr/lead-liveness.mjs`, `ops/herdr/lead-liveness.test.mjs`
- `ops/herdr/roles-registry.mjs`, `ops/herdr/roles-registry.test.mjs`

Required contracts:
1. `ops/herdr/lead-liveness.mjs`:
   - Reject any BB thread target (`thr_*`, `runtime === 'bb'`, `provider === 'bb'`) fail-closed with `herdr_only_role_required` (D-33).
   - `export function evaluateLeadLiveness({ roles = [], terminals = [], nowMs = Date.now(), staleIdleMs = 7_200_000 } = {})` -> classifies each enabled role as `healthy` | `stale_idle` | `dead_exited` | `missing_terminal`.
   - `export function planLeadRecovery({ evaluations = [], history = [], nowMs = Date.now(), maxRestartsPerWindow = 3, windowMs = 3_600_000, cooldownMs = 300_000 } = {})` -> revives ONLY `dead_exited` and `missing_terminal`; enforces per-role cooldown and sliding-window restart budget; on budget exhaustion emits `{ action: 'escalate', reason: 'lead_restart_budget_exhausted', role }`; returns `{ actions, summary }`.
   - CLI `--dry-run --json` with DI `hc` runner.
2. `ops/herdr/roles-registry.mjs`:
   - Allow optional `liveness` object (`staleIdleMs`, `autoRevive`, `maxRestartsPerWindow`) in `ROLE_KEYS` with validated safe defaults, keeping all existing tests green.

## Block 5: OKF Ontology Freshness Gate (`sprint/rel-06-okf-gate`)
Allowed files ONLY:
- `ops/memory-index/gitmark.py`, `ops/memory-index/gitmark.test.mjs`
- `ops/docs-fresh.mjs`, `ops/docs-fresh.test.mjs`

Required contracts:
1. `ops/memory-index/gitmark.py`:
   - Add `gitmark stamp <root> <files...> --verified YYYY-MM-DD [--stale-after 30d] [--dry-run] [--json]` (also support `--verified` with confined no-symlink `_read_confined_text` / `_write_confined_text`, rejecting invalid ISO dates, invalid durations, symlinks, and paths escaping `root` with exit code 2).
   - Enhance `cmd_health` JSON output to include explicit top-level `broken_code_links`, `stale_docs`, and `okf_coverage_pct` alongside existing fields (100% backward compatible).
2. `ops/docs-fresh.mjs`:
   - `export function evaluateOntologyHealth(healthReport, { maxBrokenCodeLinks = 0, maxStaleDocs = 0, minOkfCoveragePct = 0 } = {})` -> `{ ok, violations, metrics }`.
   - Support CLI `--ontology-health` (invoking `gitmark.py health --json` or DI runner) while keeping `ops/docs-fresh.test.mjs` 100% green.

## Block 1 (Launches right after V17-01 merges): V17-02 + V17-03 Owner Twin Core & Calibration
Allowed files ONLY:
- `board_pipeline/owner-twin.mjs`, `board_pipeline/owner-twin.test.mjs`
- `specs/tla/OwnerTwin.tla`, `specs/tla/OwnerTwin.cfg`, `specs/tla/check.mjs`
- `board_pipeline/twin-calibration.mjs`, `board_pipeline/twin-calibration.test.mjs`
- `ops/owner-twin/`, `ops/df-decisions.mjs`

## Integration Seam Pass (After Blocks 1-5 pass unit + L2)
- `board_pipeline/controller.mjs` + `board_pipeline/controller.test.mjs` (wire `runPreflight`, `classifyFailureAction`, `owner-twin` calibration gate)
- `board_pipeline/dispatcher.mjs` + `board_pipeline/dispatcher.test.mjs` (wire quarantine via `filterRunnableTasks`)
- `package.json` (register new test suites)
- Full `npm test` + `npm run test:tla` + L3 Holdout verification + cross-family Devin SWE-2.1 L2 audit on seams.
