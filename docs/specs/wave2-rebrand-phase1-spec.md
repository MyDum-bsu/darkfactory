# Wave 2-R Phase 1 Specification: Drop `"3"`/`"v3"`/`"df3"` Compatibility & Naming Prep (Pre-Cutover)

Status: active (Owner `2026-12-18 08:31 UTC` directive to remove `"3"` across the entire Darkfactory project; Stage 1 Grilling `Q7 A` approved full 2-phase `W2-R` rollout; Owner `2026-12-18 11:11 UTC` confirmed executing `W2-R` before `opencode` provider integration; revised post-`SR48` closing all 14 findings `W2R-P1-R1-01..14`).

## 1. Objective & 2-Phase Safety Architecture

Owner decision `Q7 A` mandates removing `"3"`, `"v3"`, and `"df3"` across the entire Darkfactory codebase, host state, systemd units, Control Room UI, Herdr panel, and docs, using a safe 2-phase transition with 1-release `DF3_*` compat reads and a controlled brief restart window (`~2–5s`) with **zero lost `book.db` events** (never claiming zero-downtime on a single loopback `:7313` listener):

- **Phase 1 (this specification — 10 strictly serialized `D-103`-compliant tickets, each `<= 4` primary source files and 1 subsystem, running on the current `v3/` tree):**
  1. Introduce canonical `DF_*` environment variables with **consistent fail-closed 1-release `DF3_*` compatibility** across CLI (`serve`, `decide`, `meter`, `agent`), `telemetry/keys`, `engine/checks`, `runtime`, `pi-runner`, `specreview`, Herdr `df3-model.js`, and `deploy-herdr.mjs`: whenever BOTH `DF_*` and `DF3_*` are set with **different** non-empty values (or per-machine secrets in `DF_MACHINE_KEYS` vs `DF3_MACHINE_KEYS` disagree), fail closed without logging/printing secret values!
  2. Switch `darkfactory`'s `l1_cmd` in `v3/ops/cutover/fleet-prod.json` to a transition-safe selector (`if [ -d v3 ]; then d=v3; elif [ -d dfc ]; then d=dfc; else exit 2; fi; cd "$d" && go vet ./... && go test -race -count=1 ./...`) and verify the rendered YAML command on `v3`-only, `dfc`-only, and neither-exists fixtures (`W2R-P1-R1-11`).
  3. Switch new task branches (worker, teamlead, enqueue, release, AND recovery tasks in `release/release.go`!) to `df/<id>` and new run IDs to `df-<nonce>`, while preserving 100% read/replay compatibility with existing historical `df3/T*` branches and `df3-*` runs in append-only `book.db`.
  4. Harden sandbox isolation and review-bundle continuity across both namespaces:
     - `ops/bin/pi-runner`: pre-launch conflict checks for `DF_RUN_PROOF`/`DF3_RUN_PROOF` and `DF_RUN_ID`/`DF3_RUN_ID`, private FD 4 transfer restoring BOTH `DF_RUN_PROOF` and `DF3_RUN_PROOF` inside bwrap (never argv/logs), AND rejecting both raw and resolved `*/.config/df*` and `*/.config/df3*` paths in **BOTH** `--ro-bind-extra` (`pi-runner:502-549`) and `--rw-bind-out` (`pi-runner:638`)!
     - `specreview` + `engine` + `enqueue`: resolve ONE complete, hash-matched Stage 3 review bundle across candidate store roots (`~/.local/state/df-live/spec-reviews`, `~/.local/state/df3-live/spec-reviews`), failing closed on partial-only or conflicting copies (`W2R-P1-R1-07`).
  5. Rebrand Control Room Web UI (`v3/web/` including `package-lock.json` and `tests/docker.mjs`, with complete browser credential migration on reload/remember-off/logout/mini-app isolation) and Herdr Panel + Deployer (`ops/herdr/`, with single-active-`book.db` + matching `serve.env` selection failing closed on split-brain or missing DB so `book.Open` never creates a second Book!).
- **Strict Linear DAG (`W2R-P1-R1-02`):** All 10 tickets are serialized (`W2R-P1-01 → 02 → ... → 10`) so each proof commit builds directly on the prior proof SHA, enabling clean `ff-only` integration. If `main` advances or rework is required, the controller runs fresh rework + L1 + dual L2 + `book.Proof` on the updated SHA before integration; all extra candidate gates (`make check`, `bwrap`, `node --test ops/herdr/*.test.mjs`, `hygiene-check`) run on the final integrated candidate prior to promotion.
- **Phase 2 (separate spec after Phase 1 Owner Acceptance Pack sign-off):** Atomic `git mv v3 dfc`, `module df3` → `module df`, `cmd/df3` → `cmd/dfc`, `df-{daemon,live-serve,hilbert-bridge,meter}.service`, atomic SQLite `book.db` migration `~/.local/state/df3-live` → `~/.local/state/df-live` + `~/.config/df3` → `~/.config/df` + `hilbert-hq-relay.service` update + docs.

## 2. Ticket Contracts (All `<= 4` Primary Source Files, 1 Subsystem Each, Strictly Serialized)

### `W2R-P1-01` · CLI (`cmd/df3`) Fail-Closed `DF_*`/`DF3_*` Env & Credential Compatibility (`W2R-P1-R1-01`, `R1-03`)
- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/cmd/df3/main.go`
  - `v3/cmd/df3/decide.go`
  - `v3/cmd/df3/meter.go`
  - `v3/cmd/df3/internal/agent/entry.go`
  - `v3/cmd/df3/decide_test.go`
  - `v3/cmd/df3/serve_test.go`
  - `v3/cmd/df3/meter_test.go`
- **Requirements:**
  1. **`v3/cmd/df3/main.go`:** Add `envCompatStrict(primary, legacy string) (string, error)` returning `(val, nil)` when canonical-only, legacy-only, or equal non-empty values are set, and returning a fail-closed error (without printing any credential value!) when both `primary` and `legacy` are non-empty and **differ**. Use it for `DF_OWNER_KEY`/`DF3_OWNER_KEY`, `DF_MINI_ORIGIN`/`DF3_MINI_ORIGIN`, `DF_PUBLIC_ORIGIN`/`DF3_PUBLIC_ORIGIN`, `DF_TAILSCALE_OWNER`/`DF3_TAILSCALE_OWNER`, and `DF_METER_KEYS_FILE`/`DF3_METER_KEYS_FILE`. For `DF_MACHINE_KEYS`/`DF3_MACHINE_KEYS` in `serve` (`main.go:384-395`), parse BOTH when present, merge disjoint machine entries, and fail closed with `METER_KEYS` (without exposing secret values) if any machine has conflicting distinct non-empty keys! Use `df-demo-` temp dir prefix and update error messages to name `DF_*` (keeping existing fault codes).
  2. **`v3/cmd/df3/decide.go`:** Run-env guard (`decide.go:34`) rejects when ANY of `DF_RUN_ID`, `DF3_RUN_ID`, `DF_RUN_RECEIPT`, `DF3_RUN_RECEIPT` is non-empty. Authoritative `serve.env` loader accepts `DF_OWNER_KEY` and/or `DF3_OWNER_KEY`, failing closed `OWNER_AUTH` on duplicate key OR conflicting distinct non-empty values (identical values allowed). Presented key-file parser strips `DF_OWNER_KEY=` or `DF3_OWNER_KEY=`.
  3. **`v3/cmd/df3/meter.go` & `v3/cmd/df3/internal/agent/entry.go`:** Use fail-closed conflict checking for `DF_METER_KEY_FILE`/`DF3_METER_KEY_FILE` and `DF_MACHINE_KEY`/`DF3_MACHINE_KEY` (failing closed with `METER_KEY` / non-zero exit on conflicting pairs without printing secrets). Accept `os.Args[1]` in `{"agent", "df-agent", "df3-agent"}`.
  4. **Unit Tests (`decide_test.go`, `serve_test.go`, `meter_test.go`):** Cover canonical-only, legacy-only, equal-pair, and divergent-pair fail-closed behavior (including per-machine map conflicts in `DF_MACHINE_KEYS` vs `DF3_MACHINE_KEYS`), asserting zero secret leakage in error strings.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

### `W2R-P1-02` · Telemetry Keys, L3 Checks `DF_*` Compat & Verified Transition-Safe `l1_cmd` (`W2R-P1-R1-01`, `R1-03`, `R1-11`)
- **Depends on:** `W2R-P1-01`
- **Allowed Paths (3 primary source files + 3 test files):**
  - `v3/internal/telemetry/keys.go`
  - `v3/internal/engine/checks.go`
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/internal/telemetry/guards_test.go`
  - `v3/internal/engine/checks_test.go`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements:**
  1. **`v3/internal/telemetry/keys.go`:** Support BOTH `DF_MACHINE_KEYS`/`DF3_MACHINE_KEYS` JSON maps and `DF_MACHINE_KEY`/`DF3_MACHINE_KEY` entries in key files. Reject conflicting distinct non-empty values for the same machine across `DF_MACHINE_KEYS`, `DF3_MACHINE_KEYS`, `DF_MACHINE_KEY`, `DF3_MACHINE_KEY`, or `<machine>=...` fail-closed with `METER_KEYS` (never printing secret values).
  2. **`v3/internal/engine/checks.go`:** Parse BOTH `DF_PREVIEW=` and compat `DF3_PREVIEW=` output lines (failing closed `L3_OUTPUT` if both appear with conflicting distinct URLs) and reference `DF_ARTIFACTS` / `DF_PREVIEW` in diagnostics (preserving fault codes `L3_OUTPUT`, `L3_MISSING`).
  3. **`v3/ops/cutover/fleet-prod.json`:** Update `darkfactory`'s `l1_cmd` to `"if [ -d v3 ]; then d=v3; elif [ -d dfc ]; then d=dfc; else echo missing_go_module_dir >&2; exit 2; fi; cd \"$d\" && go vet ./... && go test -race -count=1 ./..."` (explicitly failing closed when neither `v3` nor `dfc` exists!).
  4. **Unit Tests (`guards_test.go`, `checks_test.go`, `cutover_test.go`):**
     - `guards_test.go`: canonical-only, legacy-only, equal, and divergent per-machine secret conflicts in `telemetry/keys.go` (0 secret leakage).
     - `checks_test.go`: `DF_PREVIEW=`, compat `DF3_PREVIEW=`, and conflicting pair fail-closed.
     - `cutover_test.go` (`W2R-P1-R1-11`): run `generate-fleet.sh` with `--registry`, `--image sha256:...` (or pinned image), `--output`, parse the rendered `fleet-prod.yaml`, extract `darkfactory`'s `l1_cmd` directory-selector prefix, and execute it in 3 temp fixtures (`v3`-only → selects `v3`; `dfc`-only → selects `dfc`; neither exists → exits non-zero fail-closed!).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/telemetry/... ./internal/engine/... ./cmd/df3/...`.

### `W2R-P1-03` · Runtime Go Dual-Export `DF_*` + Compat `DF3_*` Env (`W2R-P1-R1-01`)
- **Depends on:** `W2R-P1-02`
- **Allowed Paths (4 primary source files + 1 test file):**
  - `v3/internal/runtime/core.go`
  - `v3/internal/runtime/docker.go`
  - `v3/internal/runtime/herdr.go`
  - `v3/internal/runtime/sandbox.go`
  - `v3/internal/runtime/runtime_test.go`
- **Requirements:**
  1. `core.go:126-129`: export BOTH canonical `DF_RUN_ID`, `DF_RUN_RECEIPT`, `DF_BASE_SHA`, `DF_BASE_BRANCH` AND 1-release compat `DF3_RUN_ID`, `DF3_RUN_RECEIPT`, `DF3_BASE_SHA`, `DF3_BASE_BRANCH`.
  2. `herdr.go:406`: export BOTH `DF_RUN_PROOF` and `DF3_RUN_PROOF` to the runner launch env.
  3. `docker.go:94` & `sandbox.go:65`: export BOTH `DF_ARTIFACTS=/artifacts` and `DF3_ARTIFACTS=/artifacts` when `j.Artifacts != ""`.
  4. `runtime_test.go`: verify dual export of all `DF_*` + `DF3_*` keys in `core.go`, `herdr.go`, `docker.go`, and `sandbox.go`.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/...`.

### `W2R-P1-04` · `submit.go` & `ops/bin/pi-runner` Private FD 4 Dual-Proof Handoff & RO/RW `/.config/df*` Isolation (`W2R-P1-R1-04`, `R1-05`, `R1-12`)
- **Depends on:** `W2R-P1-03`
- **Allowed Paths (2 primary source files + 4 test files):**
  - `v3/internal/runtime/submit.go`
  - `ops/bin/pi-runner`
  - `v3/internal/runtime/runtime_test.go`
  - `v3/internal/runtime/persist_test.go`
  - `v3/internal/runtime/pi_runner_bwrap_test.go`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements:**
  1. **`v3/internal/runtime/submit.go`:** Add `envCompatStrict(primary, legacy string) (string, bool)` failing closed when both are non-empty and disagree. Apply to `DF_BASE_SHA`/`DF3_BASE_SHA` (`CONFINED_BASE_MISSING`), `DF_RUN_RECEIPT`/`DF3_RUN_RECEIPT`, `DF_RUN_PROOF`/`DF3_RUN_PROOF`, `DF_RUN_ID`/`DF3_RUN_ID` (`RUN_ENV`), and `DF_CONFINED_GIT`/`DF3_CONFINED_GIT`.
  2. **`ops/bin/pi-runner` — Receipt & Proof Handoff (`W2R-P1-R1-04`):**
     - Before unexporting, validate and resolve canonical/legacy pairs fail-closed (exit 2 without printing proof values!) for `DF_RUN_PROOF`/`DF3_RUN_PROOF`, `DF_RUN_ID`/`DF3_RUN_ID`, `DF_RUN_RECEIPT`/`DF3_RUN_RECEIPT`, `DF_BASE_SHA`/`DF3_BASE_SHA`, `DF_BASE_BRANCH`/`DF3_BASE_BRANCH`, `DF_SPEC_REVIEW_OUT`/`DF3_SPEC_REVIEW_OUT`, `DF_SPEC_REVIEW_CASE`/`DF3_SPEC_REVIEW_CASE`.
     - Capture resolved `RUN_PROOF` into a private shell variable, then immediately `export -n DF_RUN_PROOF DF3_RUN_PROOF`.
     - Transfer ONLY the private value over FD 4 (`4<<<"${RUN_PROOF}"`, NEVER via argv or logs!) into `/tmp/sandbox-home/.receipt-env`, and inside the bwrap inner `/bin/sh -ec` (`pi-runner:1993-2008`) remove `.receipt-env` and restore BOTH `DF_RUN_PROOF` and `DF3_RUN_PROOF` (`if [ -n "$proof" ]; then export DF_RUN_PROOF="$proof" DF3_RUN_PROOF="$proof"; fi`).
     - Pass BOTH `DF_*` and compat `DF3_*` (`DF_RUN_ID`, `DF_RUN_RECEIPT`, `DF_SPEC_REVIEW_OUT`, `DF_SPEC_REVIEW_CASE`, `DF_BASE_SHA`, `DF_CONFINED_GIT` and their `DF3_*` twins) into bwrap.
  3. **`ops/bin/pi-runner` — Read-Only AND Writable Config Isolation (`W2R-P1-R1-05`):**
     - In **BOTH** `validate_ro_bind_extra` (`pi-runner:502-549`, checking both `${raw}` and `${real_p}`) AND writable `--rw-bind-out` validation (`pi-runner:638`, checking raw and resolved paths), reject `*/.config/df`, `*/.config/df/*`, `*/.config/df3`, and `*/.config/df3/*` fail-closed with exit 2!
  4. **`ops/bin/pi-runner` — Version Banners (`W2R-P1-R1-12`):** Update banners to `df-pi-runner 1.1.0` and `df-pi-codex 1.2.0` (preserving `PI_RUNNER_COMPAT_NAME=pi-codex` dispatch used by sibling `ops/bin/pi-codex`), and update assertions in `persist_test.go:1286-1288` and `cutover_test.go:102-104`.
  5. **Unit & Real Bwrap Tests (`runtime_test.go`, `persist_test.go`, `pi_runner_bwrap_test.go`, `cutover_test.go`):**
     - Real `bwrap` submission tests in `pi_runner_bwrap_test.go` covering canonical-only (`DF_*`), legacy-only (`DF3_*`), equal pairs, and conflicting `DF_RUN_PROOF`/`DF3_RUN_PROOF` or `DF_RUN_ID`/`DF3_RUN_ID` (verifying proof never leaks into argv/logs).
     - Negative tests for `--ro-bind-extra` AND `--rw-bind-out` against both raw and symlink/resolved `~/.config/df/fleet-prod.yaml`, `~/.config/df/meter-keys.json`, `~/.config/df3/fleet-prod.yaml`, plus a positive test confirming a staged transcript snapshot outside `.config/df*` still mounts cleanly!
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./cmd/df3/... && go test -race -count=1 -tags=bwrap ./internal/runtime/...`.

### `W2R-P1-05` · SpecReview Store Resolution, Complete Hash-Matched Bundle Lookup & `/.config/df` Sandbox Guard (`W2R-P1-R1-07`)
- **Depends on:** `W2R-P1-04`
- **Allowed Paths (2 primary source files + 1 test file):**
  - `v3/internal/specreview/manifest.go`
  - `v3/internal/specreview/sandbox.go`
  - `v3/internal/specreview/specreview_test.go`
- **Requirements:**
  1. **`v3/internal/specreview/manifest.go`:**
     - `DefaultStoreDir()` returns `<home>/.local/state/df-live/spec-reviews` whenever `<home>/.local/state/df-live` exists OR `<home>/.local/state/df3-live` does not exist; falls back to `<home>/.local/state/df3-live/spec-reviews` ONLY while `<home>/.local/state/df3-live` exists and `<home>/.local/state/df-live` does not.
     - Export `CandidateStoreDirs(home string) []string` returning deduplicated `[<home>/.local/state/df-live/spec-reviews, <home>/.local/state/df3-live/spec-reviews]` and export `ResolveReviewBundle(roots []string, allowTemp bool, reportRelPath, reportSHA, specSHA, planSHA, ticketsSHA string) (ResolvedBundle, error)` which locates ONE complete, hash-matched Stage 3 review bundle (verifying confinement + regular files + SHA-256 of `report.json` AND stored `spec`/`plan`/`tickets` snapshots when their hashes are non-empty!). If any candidate root holds a partial/corrupt copy with hash mismatch OR two candidate roots hold conflicting copies of the same `reportRelPath`, fail closed with `SPEC_REVIEW_STALE`!
  2. **`v3/internal/specreview/sandbox.go`:**
     - Deny BOTH `/.config/df` / `/.config/df/` AND `/.config/df3` / `/.config/df3/` (lines 222, 370), plus `/.local/state/df-live` / `/.local/state/df3-live` book files.
     - Pass BOTH `DF_SPEC_REVIEW_OUT`/`DF_SPEC_REVIEW_CASE` AND compat `DF3_SPEC_REVIEW_OUT`/`DF3_SPEC_REVIEW_CASE`, emit canonical Herdr labels `df.role`/`df.project`/`df.case`/`df.run` alongside compat `df3.*`, and change staging prefix to `df-sr-stage-*`.
  3. **Unit Tests (`specreview_test.go`):** Test `DefaultStoreDir()` across all 3 directory states, `ResolveReviewBundle` for legacy-only round when both `df-live` and `df3-live` exist, partial copy in one root + complete in the other, and conflicting copies failing closed `SPEC_REVIEW_STALE`, plus `/.config/df` & `/.local/state/df-live` sandbox exclusion and dual `DF_SPEC_REVIEW_*`/`DF3_SPEC_REVIEW_*` env.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/specreview/...`.

### `W2R-P1-06` · Engine, Enqueue & Release `df/T*` Branches, `df-*` Run IDs & Unified Review Bundle Continuity (`W2R-P1-R1-06`, `R1-07`)
- **Depends on:** `W2R-P1-05`
- **Allowed Paths (3 primary source files + 4 test files):**
  - `v3/internal/engine/engine.go`
  - `v3/internal/engine/enqueue.go`
  - `v3/internal/release/release.go`
  - `v3/internal/engine/enqueue_test.go`
  - `v3/internal/engine/engine_test.go`
  - `v3/internal/engine/dual_review_test.go`
  - `v3/internal/release/release_test.go`
- **Requirements:**
  1. **`engine.go`, `enqueue.go`, AND `release.go:200-213` (`W2R-P1-R1-06`):** All newly created tasks (queued worker, teamlead, planned worker, release integration, enqueued DAG tasks, AND post-rollback recovery tasks in `release/release.go:212`!) use branch `"df/" + id`; new run IDs (`engine.go:627`) use `"df-" + strings.ToLower(rand.Text())`. Existing historical tasks/recovery records/runs in append-only `book.db` retain their original `df3/*` names and remain 100% readable/executable.
  2. **Unified Review Evidence Continuity (`W2R-P1-R1-07`):** Wire `specreview.ResolveReviewBundle` into **BOTH** `enqueue.go:814-855` (`verifyPermanentReport`, checking explicit `cfg.StoreDir` when set, else `specreview.CandidateStoreDirs(home)`) AND `engine.go:541-559` (5A `spec_critic` snapshot loading) so both Stage 4 admission and Stage 5A review require ONE complete, hash-matched bundle across `df-live` and `df3-live` and fail closed on partial or conflicting copies!
  3. **Unit Tests (`enqueue_test.go`, `engine_test.go`, `dual_review_test.go`, `release_test.go`):**
     - Verify new tasks and recovery tasks get `df/<id>` branches and `df-*` run IDs while existing `df3/*` tasks/recovery records keep their original names.
     - Test `enqueue` and 5A (`dual_review_test.go`) with a legacy-only `df3-live` round when both `df-live` and `df3-live` directories exist, and fail-closed rejection on partial or conflicting copies.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/... ./internal/release/...`.

### `W2R-P1-07` · Control Room Web UI Rebrand & Complete Browser Credential Migration (`W2R-P1-R1-09`)
- **Depends on:** `W2R-P1-06`
- **Allowed Paths (3 primary source files + 1 test file):**
  - `v3/web/src/main.tsx`
  - `v3/web/src/panels.tsx`
  - `v3/web/src/style.css`
  - `v3/web/e2e/visual.spec.tsx`
- **Requirements:**
  1. **`v3/web/src/main.tsx` (`W2R-P1-R1-09`):**
     - Replace visible `DF3_OWNER_KEY` copy with `DF_OWNER_KEY`.
     - Canonical `localStorage` key is `df_owner_key`, legacy key is `df3_owner_key`.
     - On initial load (when `!mini`): read `df_owner_key`, falling back to `df3_owner_key`.
     - On successful login with `Remember = true`: write to `df_owner_key` AND **remove `df3_owner_key`** (retire legacy slot!).
     - On successful login with `Remember = false` (nonpersistent): **remove BOTH `df_owner_key` and `df3_owner_key`** so a stale legacy key never returns on reload!
     - On logout: **remove BOTH `df_owner_key` and `df3_owner_key`**.
     - Preserve mini-app isolation (`mini` never reads or mutates either owner-key `localStorage` slot).
  2. **`v3/web/src/panels.tsx` & `v3/web/src/style.css`:** Replace `df3 meter` hint with `dfc meter`; rename `@keyframes df3Spin` → `dfSpin`.
  3. **E2E Tests (`v3/web/e2e/visual.spec.tsx`):** Update visual audit dir to `/tmp/df-visual-audit` and add E2E tests proving (a) legacy `df3_owner_key` migrates to `df_owner_key` and retires `df3_owner_key` across reload, (b) login with Remember disabled clears BOTH slots so reload requires login again, (c) logout clears BOTH slots, and (d) mini-app mode remains isolated from owner-key `localStorage`.
- **Verification (L1):** `cd v3 && make build && cd web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && npm test && npm run e2e`.

### `W2R-P1-08` · Web Package Metadata, Lockfile & Test Harnesses Rebrand (`W2R-P1-R1-10`)
- **Depends on:** `W2R-P1-07`
- **Allowed Paths (2 primary files + 4 test files):**
  - `v3/web/package.json`
  - `v3/web/package-lock.json`
  - `v3/web/playwright.config.ts`
  - `v3/web/tests/smoke.mjs`
  - `v3/web/tests/meter.mjs`
  - `v3/web/tests/docker.mjs`
- **Requirements:**
  1. `package.json` and `package-lock.json` (lines 2, 7): update package name `df3-observatory` → `df-observatory` (preserving exact dependency lock versions).
  2. `playwright.config.ts`: invoke `../bin/dfc serve --demo --write --addr 127.0.0.1:17313` with `DF_OWNER_KEY`, reading `DF_TEST_KEY` (compat fallback `DF3_TEST_KEY`, exporting both for test compatibility).
  3. `tests/smoke.mjs`, `tests/meter.mjs`, and `tests/docker.mjs` (`W2R-P1-R1-10`): invoke `../../bin/dfc`, use `DF_OWNER_KEY`, `DF_MACHINE_KEY`, `DF_MACHINE_KEYS`, `DF_SOAK` (fallback `DF3_SOAK`), `DF_TEST_IMAGE` (fallback `DF3_TEST_IMAGE`), and temp prefixes `df-smoke-`, `df-meter-`, `df-container-`.
- **Verification (L1):** `cd v3 && make check`.

### `W2R-P1-09` · Herdr Panel Rebrand & Single-Active-Book / Matching `serve.env` Selection (`W2R-P1-R1-03`, `R1-08`)
- **Depends on:** `W2R-P1-08`
- **Allowed Paths (4 primary source files + 2 test files):**
  - `ops/herdr/app/mods/factory-map/df3-model.js`
  - `ops/herdr/app/mods/factory-map/df3-view.js`
  - `ops/herdr/app/mods/factory-map/main.js`
  - `ops/herdr/app/mods/df-status/main.js`
  - `ops/herdr/herdr-df3-panel.test.mjs`
  - `ops/herdr/df-status.test.mjs`
- **Requirements:**
  1. **`ops/herdr/app/mods/factory-map/df3-model.js` — Single-Active-Book & Conflict-Checked `serve.env` (`W2R-P1-R1-03`, `R1-08`):**
     - Export canonical `DF_BOOK_REL = ".local/state/df-live/book.db"`, `DF_SERVE_ENV_REL = ".local/state/df-live/serve.env"`, `DF_BIN_REL = ".local/bin/dfc"` while retaining legacy aliases `DF3_BOOK_REL`, `DF3_SERVE_ENV_REL`, `DF3_BIN_REL`.
     - **Single-Active-Book Invariant in POSIX `sh` helpers (preserving zero escaped single quotes!):**
       - Resolve active state dir strictly by checking the actual regular file `book.db` (`df_has=[ -f "$HOME/.local/state/df-live/book.db" ]`, `df3_has=[ -f "$HOME/.local/state/df3-live/book.db" ]`) — NEVER by directory existence alone (since `df-live/spec-reviews/` can exist before `book.db` migrates!).
       - If **BOTH** `df-live/book.db` AND `df3-live/book.db` exist simultaneously → **fail closed** (exit non-zero with `ambiguous_book_migration`, never reading/writing a split-brain pair!).
       - If **NEITHER** exists → **fail closed** before calling `dfc` (especially in `LOCAL_REQUEST_SH` so `book.Open` NEVER creates a second empty `book.db`!).
       - Always load `serve.env` strictly from the **same active state directory** as the active `book.db` (never mixing `df-live/book.db` with `df3-live/serve.env`).
       - Inside `serve.env` reader: parse BOTH `DF_OWNER_KEY`/`DF3_OWNER_KEY` and `DF_PUBLIC_ORIGIN`/`DF3_PUBLIC_ORIGIN`; if both canonical and legacy keys are present with **different** non-empty values → **fail closed** (exit non-zero, empty output, zero secret exposure!).
       - Prefer `.local/bin/dfc` when executable, falling back to `.local/bin/df3`.
  2. **UI Rebrand (`df3-view.js`, `main.js`, `df-status/main.js`):** Remove visible `"df3"`/`"v3"` strings from user-facing tabs, badges, and error messages (e.g., `Darkfactory` / `Book`, `DF_PUBLIC_ORIGIN`), while keeping internal tab/shared keys compatible with `herdr-map-v4.test.mjs` until Phase 2.
  3. **Unit Tests (`herdr-df3-panel.test.mjs`, `df-status.test.mjs`):**
     - Test POSIX sh syntax (`/bin/sh -n -c`), single-active-Book selection when `df-live/spec-reviews/` exists without `df-live/book.db` (uses `df3-live/{book.db,serve.env}`), fail-closed when both `book.db` files exist, fail-closed when neither exists (proving `LOCAL_REQUEST_SH` creates zero files!), and fail-closed on conflicting `DF_OWNER_KEY` vs `DF3_OWNER_KEY` in `serve.env` (without exposing values).
- **Verification (L1):** `node --test ops/herdr/*.test.mjs`.

### `W2R-P1-10` · Herdr Deployer Canonical `--df-web-url` & `DF_WEB_URL`/`DF_PUBLIC_ORIGIN` Env Precedence (`W2R-P1-R1-03`, `R1-10`)
- **Depends on:** `W2R-P1-09`
- **Allowed Paths (1 primary source file + 1 test file):**
  - `ops/herdr/deploy-herdr.mjs`
  - `ops/herdr/herdr-ops.test.mjs`
- **Requirements:**
  1. **`ops/herdr/deploy-herdr.mjs`:**
     - Add canonical CLI flag `--df-web-url URL` alongside 1-release compat alias `--df3-web-url URL`; fail closed if both CLI flags are given with different values.
     - Update env resolution (`deploy-herdr.mjs:215-236`): canonical `DF_WEB_URL` / `DF_PUBLIC_ORIGIN` with 1-release fallback to `DF3_WEB_URL` / `DF3_PUBLIC_ORIGIN`; fail closed if canonical and legacy env vars for the same setting are both non-empty and disagree!
     - Preserve strict HTTPS-only validation (`df_web_url_invalid` / `df3_web_url_invalid`, rejecting cleartext `http://`, query/fragment, userinfo, and unexpanded markers).
  2. **Unit Tests (`herdr-ops.test.mjs`):** Test `--df-web-url`, compat `--df3-web-url`, conflicting CLI flags fail-closed, env precedence (`DF_WEB_URL` > `DF_PUBLIC_ORIGIN`, fallback to `DF3_*`, divergent pair fail-closed), and HTTPS rejection.
- **Verification (L1):** `node --test ops/herdr/*.test.mjs`.

## 3. Post-Proof Live Verification (`D-118`), Continuity/Rollback (`W2R-P1-R1-12..14`) & Release (`D-116`)

1. **Candidate Integration & Full Gates:**
   - Integrate the serialized chain of 10 `book.Proof` commits `ff-only` onto `main` (re-running controller rework + L1 + dual L2 + `book.Proof` if `main` moved).
   - Run ALL candidate gates on the exact final integrated SHA:
     - `cd v3 && make check` (Go `vet`, `17/17` Go `-race`, `tsc`, `vitest`, `37/37` Playwright E2E, `smoke.mjs`, `meter.mjs`),
     - `cd v3 && go test -race -count=1 -tags=bwrap ./internal/runtime/...`,
     - `node --test ops/herdr/*.test.mjs`,
     - `dfc hygiene-check --repo ~/projects/darkfactory --range github/main..HEAD --json` (`0 hits`).
2. **Runner & Binary Installation (`W2R-P1-R1-12`):**
   - Back up existing artifacts (`*.bak-pre-w2r-p1`): `~/.local/bin/dfc`, `~/.config/df3/fleet-prod.yaml`, `~/.agents/bin/pi-runner`, `~/.agents/bin/pi-codex`.
   - Install **BOTH** tracked files `ops/bin/pi-runner` AND `ops/bin/pi-codex` (sibling shim setting `PI_RUNNER_COMPAT_NAME=pi-codex` — NEVER symlink `pi-codex` directly to `pi-runner`!) into `~/.agents/bin/`.
   - Verify BOTH installed banners and legacy flag restrictions: `~/.agents/bin/pi-runner --version` (`df-pi-runner 1.1.0`), `~/.agents/bin/pi-codex --version` (`df-pi-codex 1.2.0`), and confirm `pi-codex` still enforces legacy compat restrictions (`--sandbox bwrap-rw` requires valid 40-hex SHA, forbidden `extensions` key rejected).
   - Rebuild & install `~/.local/bin/dfc` via `cd v3 && make install`, regenerate `~/.config/df3/fleet-prod.yaml` via `bash v3/ops/cutover/generate-fleet.sh --input v3/ops/cutover/fleet-prod.json --home "$HOME" --registry ~/.local/state/herdr-core/default/docs.json --resolve-image --use-hc-rpc --ensure-spaces --mkdirs --output ~/.config/df3/fleet-prod.yaml`, and verify the installed `darkfactory` `l1_cmd` in `~/.config/df3/fleet-prod.yaml` matches the verified transition selector.
3. **Controlled Restart Handoff, Book Continuity & Rollback (`W2R-P1-R1-13`):**
   - **Pre-restart drain check:** Query `~/.local/state/df3-live/book.db` and confirm ZERO in-flight `running`/`checking`/`reviewing` tasks and zero active receipt sockets (fail-closed: wait for idle before restarting!). Record pre-restart `book_events` `COUNT(*)`, `MAX(seq)`, and last `sha256`.
   - Restart all 4 `df3-*` services (`df3-daemon`, `df3-live-serve`, `df3-hilbert-bridge`, `df3-meter`) in a brief controlled window (`~2–5s`).
   - Verify `4/4 active`, exact SHA-256 match of all 4 `/proc/<MainPID>/exe` against installed `~/.local/bin/dfc`, continuous authenticated loopback probes (`GET /api/state?mode=live` returning HTTP 200), `book_events` continuity (`post_max_seq >= pre_max_seq`, chain unbroken, 0 lost events), and `hc-space-doctor` (`0 failures`).
   - **Rollback contract (on ANY failure):** Stop before Phase 2, restore `~/.local/bin/dfc`, `~/.config/df3/fleet-prod.yaml`, `~/.agents/bin/{pi-runner,pi-codex}` from `*.bak-pre-w2r-p1`, and restart the 4 services **without ever reverting or truncating `book.db` events**.
4. **Release Manifest, `D-116` Publication, Live Laptop Verify & `D-118` Owner Acceptance Pack (`W2R-P1-R1-14`):**
   - Assemble the multi-artifact Release Manifest for the exact candidate SHA (Go binary digest, `fleet-prod.yaml` digest, `pi-runner`/`pi-codex` digests, `ops/herdr/app` SHA, hygiene 0-hit proof) and confirm `D-116` auto-push eligibility for `darkfactory` `main` before running `git push github main`.
   - Deploy `ops/herdr/app` to online `laptop` via `deploy-herdr.mjs --df-web-url ...`, verify zero unresolved placeholders, ESM syntax (`node --input-type=module --check`), and live data fetch against `cloud-worker` (recording any unreachable/pending hosts honestly, e.g. `cloud-hub`).
   - Deliver the **`D-118` Owner Acceptance Pack** (evidence table, digests, live probes, pending hosts) and wait for explicit Owner sign-off before claiming Phase 1 accepted and launching **Wave 2-R Phase 2**!
