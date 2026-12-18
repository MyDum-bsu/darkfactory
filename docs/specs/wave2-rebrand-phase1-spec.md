# Wave 2-R Phase 1 Specification: Drop `"3"`/`"v3"`/`"df3"` Compatibility & Naming Prep (Pre-Cutover)

Status: Pending fresh Stage 3 `PASS` for `w2r-p1-r52` (`wave2-rebrand-phase1-rest-v4`, 14 native controller tickets ordered `W2R-P1-05` (root) → `W2R-P1-01b` → `W2R-P1-02..04` → `W2R-P1-06..14`, not yet enqueued; requires matching `manifest_sha256` and fresh `dfc enqueue --write` receipt mapping all 14 new task IDs before reporting them queued). Historical notes: `SR55` (`wave2-rebrand-phase1-v6`, `R50`) stopped at `T66` via `Q27`; `SR60` (`wave2-rebrand-phase1-rest-v3`, `R51`) stopped at `T80` (`ad2e0015`) via Owner `Q28` decision (`2026-12-18 20:04 UTC`) after both `codex` critics hit OpenAI's server-side cybersecurity filter on `book.go`'s `/proc/locks`/`F_SETLK` tests. Per trusted Owner Decision **`D19`** (`W2R-P1-R52-R2-01`, `2026-12-18 20:35 UTC`), `W2R-P1-01b` does NOT set `security_audit: true` (preserving strict `D-137` scope and avoiding any Neon SPOF), and `v3/ops/cutover/fleet-prod.json` sets `role_providers.critic = ["agy/claude-opus-5.5", "agy/gemini-4-neon"]` (while keeping `codex` in `worker`, `spec_review`, and `arbiter`). Prior edits to `v3/ops/cutover/fleet-prod.json` + `v3/cmd/df3/portfolio_test.go` (`0484365e..HEAD`) had only author-local `go test` and an advisory interim read-only review (`fleet-opus-rev-deepseek`, no exec/L1); **the sole authoritative controller requalification of `460e82a4..HEAD` across both files is root ticket `W2R-P1-05`'s native controller L1 + dual L2 + `book.Proof` BEFORE `W2R-P1-01b` runs**. Trusted Owner Decision `D15` (`W2R-P1-R5-02`, `2026-12-18`) authorizes a bounded `<= 10s` controlled restart window on `:7313` measured by continuous authenticated probe through recovery with zero lost `book.db` events. Revised post-`SR63` closing final `W2R-P1-R52-R3-01` (separated early writer-stop abort vs post-listener-stop abort + scoped numeric systemd job ID cancellation + 3rd self-test case).

## 1. Objective & 2-Phase Safety Architecture

Owner decision `Q7 A` mandates removing `"3"`, `"v3"`, and `"df3"` across the entire Darkfactory codebase, host state, systemd units, Control Room UI, Herdr panel, and docs, using a safe 2-phase transition with 1-release `DF3_*` compat reads. Per trusted Owner Decision `D15` (`W2R-P1-R5-02`), Phase 1 cutover uses a bounded controlled restart window (`<= 10s`, typically `1–3s` on the single loopback `:7313` listener) measured by a continuous authenticated probe started **before** swap through post-restart recovery, with **zero lost `book.db` events**:

- **Phase 1 (this specification — 14 strictly serialized `D-103`-compliant controller tickets in `wave2-rebrand-phase1-rest-v4`, ordered `W2R-P1-05` (root fleet/routing requalification) → `W2R-P1-01b` → `W2R-P1-02..04` → `W2R-P1-06..14`, each `<= 4` primary source files and 1 cohesive subsystem, all using valid controller priority `1` with ordering strictly via linear `deps`, running on the current `v3/` tree):**
  1. Add race-free `book.OpenExisting` (SQLite `mode=rw`, no `MkdirAll`, no `O_CREATE`, verifies `book_events` table exists) + `--existing-only` on `dfc request` (while keeping `dfc status` strictly on its existing read-only `mode=ro` + `query_only` chain-verifying path!), ensuring Herdr `LOCAL_REQUEST_SH` can NEVER create a second `book.db` even if the selected Book disappears between the shell check and `dfc` execution (`W2R-P1-R1-08`, `W2R-P1-R3-01`).
  2. Introduce canonical `DF_*` environment variables with **consistent fail-closed 1-release `DF3_*` compatibility** across CLI (`serve`, `decide`, `meter`, `agent`), `telemetry/keys`, `engine/checks`, `runtime`, `pi-runner`, `specreview`, Herdr `df3-model.js`, and `deploy-herdr.mjs`: divergent non-empty canonical/legacy pairs (or conflicting per-machine secrets) fail closed without exposing credential values.
  3. Switch `darkfactory`'s `l1_cmd` in `v3/ops/cutover/fleet-prod.json` to a transition-safe selector (`if [ -d v3 ]; then d=v3; elif [ -d dfc ]; then d=dfc; else echo missing_go_module_dir >&2; exit 2; fi; cd "$d" && go vet ./... && go test -race -count=1 ./...`) and verify the rendered YAML command on `v3`-only, `dfc`-only, and neither-exists fixtures.
  4. Harden sandbox receipt handoff (`ops/bin/pi-runner` pre-launch conflict checks, private FD 4 transfer restoring both `DF_RUN_PROOF` and `DF3_RUN_PROOF`, never argv/logs) AND reject raw+resolved `*/.config/df*` and `*/.config/df3*` in **BOTH** `--ro-bind-extra` and `--rw-bind-out` (tested with valid owned `0700` dirs outside runner `HOME` + safe sibling control for writable binds, and regular-file/resolved-parent cases for read-only binds, `W2R-P1-R1-05`).
  5. Switch new task branches (worker, teamlead, enqueue, release, AND rollback recovery tasks in `release/release.go`) to `df/<id>` and new run IDs to `df-<nonce>` while preserving historical `df3/*` records; unify Stage 4 `enqueue` and Stage 5A `spec_critic` onto `specreview.ResolveReviewBundle` across both `df-live` and `df3-live`.
  6. Rebrand Control Room Web UI (`v3/web/` including `package-lock.json`, `tests/docker.mjs`, complete browser credential migration across reload/opt-out/logout/mini-app isolation) and Herdr Panel + Deployer (`ops/herdr/`).
- **Exact-SHA Pre-Merge Verification (`W2R-P1-R1-02`):** Every ticket's scoped gates run on its proof SHA, and the FULL candidate gate suite (`make check`, `make docker-smoke` for `DF_TEST_IMAGE` and legacy `DF3_TEST_IMAGE`, `bwrap`, `node --test ops/herdr/*.test.mjs`, `hygiene-check`) runs on the clean final candidate SHA **BEFORE** moving `main`; only that unchanged verified SHA is promoted via `git merge --ff-only` (if `main` advances or rework occurs, fresh controller rework + L1 + dual L2 + `book.Proof` runs on the new SHA first).
- **Phase 2 (separate spec after Phase 1 Owner Acceptance Pack sign-off):** Atomic `git mv v3 dfc`, `module df3` → `module df`, `cmd/df3` → `cmd/dfc`, `df-{daemon,live-serve,hilbert-bridge,meter}.service`, atomic SQLite `book.db` migration `~/.local/state/df3-live` → `~/.local/state/df-live` + `~/.config/df3` → `~/.config/df` + `hilbert-hq-relay.service` update + docs.

## 2. Ticket Contracts (All `<= 4` Primary Files, 1 Cohesive Subsystem, `priority: 1`, Linear `deps`)

### `W2R-P1-01b` · Controller Requalification & Hardening of `book.OpenExisting` / `book.Open` (`W2R-P1-R1-08`, `W2R-P1-REST-R1-01`, `W2R-P1-R52-R1-02`, `D19`)
- **Depends on:** `W2R-P1-05` (so the Q28/`D19` `fleet-prod.json` + `portfolio_test.go` baseline is controller-requalified FIRST!)
- **Effective Routing & Quota Fallback (`D19`, `W2R-P1-R52-R1-02`, `R2-01`):** Per `D19`, `W2R-P1-01b` is ordinary defensive code (`security_audit: false`, preserving strict `D-137` scope!), and `v3/ops/cutover/fleet-prod.json` sets `seats = [agy/claude-opus-5.5, agy/gemini-4-neon, codex/gpt-6.3-astra]`, `role_providers.worker = ["codex", "agy/gemini-4-neon"]`, `role_providers.critic = ["agy/claude-opus-5.5", "agy/gemini-4-neon"]`, `role_providers.spec_review = ["agy/claude-opus-5.5", "codex", "agy/gemini-4-neon"]`, and `role_providers.arbiter = ["agy/claude-opus-5.5", "codex", "agy/gemini-4-neon"]`. Because `codex` is not in `role_providers.critic`, `v3/internal/book/profile.go:64` (`PreferredCritic: "codex/gpt-6.3-astra"`) does not match `critic` seats (`v3/internal/engine/quota.go:240-243`):
  - **`W2R-P1-05` (`preferred_model: "codex/gpt-6.3-astra"`):** `worker` = `codex/gpt-6.3-astra` (`openai`); `5B` (`critic`, `openai` excluded) = `agy/claude-opus-5.5` (`anthropic`); `5A` (`spec_critic`, distinct-family preference `engine.go:1270-1272` steering away from `anthropic`) = `agy/gemini-4-neon` (`google`) while `Neon >= 5%` (spending Neon quota on `5A`!) or falls back to `agy/claude-opus-5.5` when `Neon < 5%`.
  - **`W2R-P1-01b` and `W2R-P1-02..04, 06..14` (`feature`, `security_audit: false`):** While `Neon >= 5%`, `worker` = `agy/gemini-4-neon` (`PreferredWorker`, `profile.go:63`), and BOTH `5B` and `5A` = `agy/claude-opus-5.5` (`anthropic`, zero OpenAI exposure on `book.go`!). When `Neon < 5%` (quota fallback — NO Neon SPOF!), `worker` automatically falls back to `codex/gpt-6.3-astra` (`openai`), and BOTH `5B` and `5A` route to `agy/claude-opus-5.5` (`anthropic`, preserving cross-family review without stalling on `errQuota`!).
  - **Stage 3 (`dfc spec-review`):** `agy/claude-opus-5.5` is eligible in `spec_review`, while `specreview.SelectSeat` (`v3/internal/specreview/controller.go:167-220`) ranks `codex/gpt-6.3-astra` ahead of `Opus` on non-audit plans and selects `Opus` when `codex` is unavailable/excluded or on `security_audit: true` plans.
- **Chronology & Why Requalified Natively in `dfc`:**
  - Historical `R50` (`wave2-rebrand-phase1-v6`, `SR55`) stopped `T66` at `7f1a3958` per Owner `Q27` decision; subsequent local unpushed commits `491902db..8455daf7` were integrated onto local `main` before a zero-leakage blind dual review ran.
  - A fresh zero-leakage parallel blind review on an isolated detached worktree at `8455daf7` (`a814e821..8455daf7`, clean pre-implementation spec on disk, zero prior verdicts in prompts) returned `5A` (`anthropic/claude-opus-5.5`) `APPROVE` and `5B` (`openai/gpt-6.3-astra`) `REQUEST_CHANGES` with 3 concrete P1 findings.
  - Rather than relying on manual acceptance of `8455daf7`, **`W2R-P1-01b`** executes natively inside `dfc` right after `W2R-P1-05` (fixing all 3 P1 findings and earning controller Docker L1 + parallel blind cross-family `5A` + `5B` + native **`book.Proof`** BEFORE `W2R-P1-02` starts!). Because `v3/internal/runtime/sandbox.go:204-209` strips DoD/snapshots from `5B` and `cli.go:151` directs `5B` to `Main..SHA`, the additional 2-file audit range `a814e821..HEAD` on `v3/internal/book/{book.go,events_test.go}` is stated explicitly in **`W2R-P1-01b`'s 5B-visible `title` AND the plan `outcome`** (without altering the controller scope base!), and §3.1 requires verifying explicit evidence in the `5B` receipt/report that `5B` audited `a814e821..<submitted_sha>` on those 2 files (if a controller `5B` receipt only covered `Main..<submitted_sha>`, run a clean supplementary zero-leakage blind cross-family `5B` review covering `a814e821..<submitted_sha>` on those 2 files before advancing `main`).
- **Allowed Paths (1 primary source file + 1 test file):**
  - `v3/internal/book/book.go`
  - `v3/internal/book/events_test.go`
- **Requirements:**
  1. Preserve the full `OpenExisting(path string) (*Book, error)` contract (`W2R-P1-R1-08`: MUST NOT call `os.MkdirAll`, MUST verify existing `0700` parent dir and `0600` regular file via `os.Lstat`, MUST open `O_RDWR` without `O_CREATE`, MUST pass `mode=rw`, MUST verify `book_events` exists, failing closed on missing/empty/uninitialized/unsafe paths).
  2. **Close `Open` `0644` file-creation race (`P1-A`):** In `Open(path)`, create a new file ONLY via controlled `os.OpenFile(abs, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)`, open SQLite with `mode=rw` (so SQLite NEVER creates a `0644` file under `umask 0022` if the file disappears between `Lstat` and `sql.Open`), and fail closed if the verified file disappears or is replaced before open.
  3. **Protect pre-existing process-wide POSIX locks on `OpenExisting` failure path & `/proc/locks` error handling (`P1-B`):** Do NOT treat unreadable `/proc/locks` errors as lock-free (`known == false` MUST fail safe, not close potentially locked FDs!). Ensure that if the process holds a manual/external POSIX `fcntl(F_SETLK)` lock on `fileID` (without another active `Book`), an `OpenExisting` failure path cannot release that POSIX lock by closing SQLite's own FD (e.g., reject/fail closed before opening SQLite when an external/incompatible POSIX lock is present or lock state is unreadable, and preserve deferred closing for pinned FDs).
  4. **Bound known non-reusable `deferred[id]` FD growth (`P1-C`):** Enforce an explicit upper bound (matching `maxUnknownDeferredBookFDs`, e.g. `<= 16` per inode / bounded total) on known non-reusable `deferred[id]` FDs plus in-flight opens BEFORE calling `os.OpenFile` so repeated `validForPin == false` failures while a long-lived `Open(path)` handle is active cannot grow `deferred[id]` unboundedly to `EMFILE`.
  5. **Regression tests in `v3/internal/book/events_test.go`:** Cover all 3 fixes explicitly: (a) `Open()` does NOT create a `0644` file if the file disappears between validation and SQLite open, (b) child-process `F_GETLK` verification that an existing manual POSIX lock survives an injected identity-verification failure in `OpenExisting` (and unreadable `/proc/locks` does not treat locks as absent), and (c) repeated `validForPin == false` failures while `A = Open(path)` remains open keep `deferred[id]` strictly bounded and drain cleanly after `A.Close()`.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/book/...`.

### `W2R-P1-02` · CLI (`cmd/df3`) Fail-Closed `DF_*`/`DF3_*` Env Compat & `request --existing-only` (`W2R-P1-R1-03`, `R1-08`, `R3-01`)
- **Depends on:** `W2R-P1-01b`
- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/cmd/df3/main.go`
  - `v3/cmd/df3/decide.go`
  - `v3/cmd/df3/meter.go`
  - `v3/cmd/df3/internal/agent/entry.go`
  - `v3/cmd/df3/decide_test.go`
  - `v3/cmd/df3/serve_test.go`
  - `v3/cmd/df3/meter_test.go`
- **Requirements:**
  1. **`v3/cmd/df3/main.go`:** Add `envCompatStrict(primary, legacy string) (string, error)` failing closed (without exposing secret values) when both are non-empty and differ; wire for `DF_OWNER_KEY`, `DF_MINI_ORIGIN`, `DF_PUBLIC_ORIGIN`, `DF_TAILSCALE_OWNER`, `DF_METER_KEYS_FILE`. For `DF_MACHINE_KEYS`/`DF3_MACHINE_KEYS`, parse both, merge disjoint machines, and fail closed `METER_KEYS` (no value leak) on per-machine conflicts. Add `--existing-only` ONLY to `dfc request` calling `book.OpenExisting` (`O_RDWR`, `mode=rw`, failing closed `BOOK_OPEN` without creating any file/dir if missing!). Keep `dfc status` strictly on its existing read-only `mode=ro` + `query_only` chain-verifying path (`v3/cmd/df3/status.go:22-48`; never give `status` write access! Accept `--existing-only` as a read-only flag on `status` if passed, still using the read-only chain-verifying opener). Use `df-demo-` temp prefix and update messages to name `DF_*`.
  2. **`v3/cmd/df3/decide.go`:** Run-env guard rejects any of `DF_RUN_ID`, `DF3_RUN_ID`, `DF_RUN_RECEIPT`, `DF3_RUN_RECEIPT`. Authoritative `serve.env` loader accepts `DF_OWNER_KEY` and/or `DF3_OWNER_KEY`, failing closed `OWNER_AUTH` on duplicate key or conflicting distinct non-empty values. Key-file parser strips `DF_OWNER_KEY=` or `DF3_OWNER_KEY=`.
  3. **`v3/cmd/df3/meter.go` & `v3/cmd/df3/internal/agent/entry.go`:** Fail-closed conflict checking for `DF_METER_KEY_FILE`/`DF3_METER_KEY_FILE` and `DF_MACHINE_KEY`/`DF3_MACHINE_KEY` (0 value leak); accept `os.Args[1]` in `{"agent", "df-agent", "df3-agent"}`.
  4. **Unit Tests (`decide_test.go`, `serve_test.go`, `meter_test.go`):** Canonical-only, legacy-only, equal, and divergent pairs (including per-machine map conflicts and `request --existing-only` non-creation on missing Book), PLUS test `status` (including `--existing-only`) preserving the exact `0600` guard in `v3/cmd/df3/status.go:29-39`: (a) positive test on a valid `0600` Book inside a `0700` dir on a read-only mount (or read-only-checked fixture with readable WAL sidecars) asserting expected head state and zero writes, (b) negative test proving a `0400` file is rejected with `STATUS_BOOK`, (c) missing Book fails without creating any file, and (d) corrupt hash chain fails closed, verifying zero secret leakage.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

### `W2R-P1-03` · Telemetry Machine Keys Fail-Closed `DF_*`/`DF3_*` Compat (`W2R-P1-R1-01`, `R1-03`)
- **Depends on:** `W2R-P1-02`
- **Allowed Paths (1 primary source file + 1 test file):**
  - `v3/internal/telemetry/keys.go`
  - `v3/internal/telemetry/guards_test.go`
- **Requirements:**
  1. Support BOTH `DF_MACHINE_KEYS`/`DF3_MACHINE_KEYS` JSON maps and `DF_MACHINE_KEY`/`DF3_MACHINE_KEY` entries in key files, merging disjoint machines and rejecting conflicting distinct non-empty secrets for the same machine fail-closed with `METER_KEYS` (zero secret leakage).
  2. Unit tests in `guards_test.go` covering canonical-only, legacy-only, equal, and divergent per-machine conflicts without exposing values.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/telemetry/...`.

### `W2R-P1-04` · L3 Preview Checks `DF_PREVIEW`/`DF3_PREVIEW` Compat (`W2R-P1-R1-01`)
- **Depends on:** `W2R-P1-03`
- **Allowed Paths (1 primary source file + 1 test file):**
  - `v3/internal/engine/checks.go`
  - `v3/internal/engine/checks_test.go`
- **Requirements:**
  1. Parse BOTH `DF_PREVIEW=` and compat `DF3_PREVIEW=` output lines (failing closed `L3_OUTPUT` if both appear with conflicting distinct URLs) and reference `DF_ARTIFACTS` / `DF_PREVIEW` in diagnostics (preserving `L3_OUTPUT`, `L3_MISSING`).
  2. Unit tests in `checks_test.go` covering `DF_PREVIEW=`, legacy `DF3_PREVIEW=`, equal pair, and conflicting pair fail-closed.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/...`.

### `W2R-P1-05` · Root Fleet Requalification (`Q28`/`D19` `Opus` Critic Routing), Transition-Safe `darkfactory` `l1_cmd` & Real Engine Routing Verification (`W2R-P1-R1-01`, `R1-11`, `W2R-P1-R52-R1-01`, `R1-02`)
- **Depends on:** None (root ticket of `wave2-rebrand-phase1-rest-v4`, runs with `preferred_model: "codex/gpt-6.3-astra"` so `codex` worker + `Opus` `5B` + `Neon` `5A` (or `Opus` `5A` if Neon < 5%) requalify the `Q28`/`D19` 2-file baseline `460e82a4..HEAD` natively BEFORE `W2R-P1-01b` runs!).
- **Allowed Paths (1 primary source file + 3 test files):**
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/cmd/df3/cutover_test.go`
  - `v3/cmd/df3/portfolio_test.go`
  - `v3/internal/engine/quota_test.go`
- **Requirements:**
  1. Update `darkfactory`'s `l1_cmd` in `v3/ops/cutover/fleet-prod.json` to `"if [ -d v3 ]; then d=v3; elif [ -d dfc ]; then d=dfc; else echo missing_go_module_dir >&2; exit 2; fi; cd \"$d\" && go vet ./... && go test -race -count=1 ./..."` while keeping the `D19` `seats` & `role_providers` configuration (`critic: ["agy/claude-opus-5.5", "agy/gemini-4-neon"]`).
  2. In `v3/cmd/df3/cutover_test.go`, add a test that invokes `generate-fleet.sh` with `--registry`, pinned `--image sha256:...`, and `--output`, reads the rendered `fleet-prod.yaml`, extracts `darkfactory`'s `l1_cmd` directory selector, and executes it in 3 temp fixtures (`v3`-only → picks `v3`; `dfc`-only → picks `dfc`; neither exists → exits non-zero fail-closed!).
  3. **Controller requalification & real `engine` routing verification (`W2R-P1-R52-R1-01`, `R1-02`):** In `v3/internal/engine/quota_test.go` (directly inside package `engine`!), load the rendered/parsed `seats` and `role_providers` from `v3/ops/cutover/fleet-prod.json` (matching `v3/cmd/df3/portfolio_test.go` assertions!) and exercise the **real unexported `routeWorkerForTask`, `routeReviewForTask`, and `routeReviewWithPreference`** functions plus `specreview.SelectSeat` across all routing and fallback cases (preserving cross-family & `D-137` invariants): (a) `W2R-P1-05` (`preferred_model: "codex/gpt-6.3-astra"`, all 3 seats funded → `worker=codex/gpt-6.3-astra`, `5B=agy/claude-opus-5.5`, `5A=agy/gemini-4-neon`, and when `Neon < 5%` → `5A=agy/claude-opus-5.5`), (b) `W2R-P1-01b`/routine `feature` with `Neon >= 5%` (`worker=agy/gemini-4-neon`, `5B=agy/claude-opus-5.5`, `5A=agy/claude-opus-5.5`, zero `openai`!), (c) `feature` with `Neon < 5%` fallback (`worker=codex/gpt-6.3-astra`, `5B=agy/claude-opus-5.5`, `5A=agy/claude-opus-5.5`, no `errQuota` stall!), (d) `security_audit: true` with `Neon < 5%` fails closed with `errQuota` under `D-137` (excluding `openai`), and (e) Stage 3 `specreview.SelectSeat` ranks `codex/gpt-6.3-astra` ahead of `Opus` for non-audit plans and selects `Opus` when `security_audit: true` or `codex` is unavailable. Both `W2R-P1-05`'s 5B-visible `title` and plan `outcome` explicitly require `5B` to audit the full 2-file `Q28`/`D19` range `460e82a4..HEAD` across `v3/ops/cutover/fleet-prod.json` and `v3/cmd/df3/portfolio_test.go` without changing the controller scope base.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/... ./internal/engine/... ./internal/specreview/...`.

### `W2R-P1-06` · Runtime Go Launchers Dual-Export `DF_*` + Compat `DF3_*` Env (`W2R-P1-R1-01`)
- **Depends on:** `W2R-P1-04`
- **Allowed Paths (4 primary source files + 1 test file):**
  - `v3/internal/runtime/core.go`
  - `v3/internal/runtime/docker.go`
  - `v3/internal/runtime/herdr.go`
  - `v3/internal/runtime/sandbox.go`
  - `v3/internal/runtime/runtime_test.go`
- **Requirements:**
  1. Export BOTH canonical `DF_*` and 1-release compat `DF3_*` in `core.go` (`RUN_ID`, `RUN_RECEIPT`, `BASE_SHA`, `BASE_BRANCH`), `herdr.go` (`RUN_PROOF`), `docker.go` (`ARTIFACTS`), and `sandbox.go` (`ARTIFACTS`).
  2. Unit tests in `runtime_test.go` verifying dual export across all four launchers.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/...`.

### `W2R-P1-07` · `submit.go` & `ops/bin/pi-runner` Private FD 4 Dual-Proof Handoff & RO/RW `/.config/df*` Isolation (`W2R-P1-R1-04`, `R1-05`)
- **Depends on:** `W2R-P1-06`
- **Allowed Paths (2 primary source files + 4 test files):**
  - `v3/internal/runtime/submit.go`
  - `ops/bin/pi-runner`
  - `v3/internal/runtime/runtime_test.go`
  - `v3/internal/runtime/persist_test.go`
  - `v3/internal/runtime/pi_runner_bwrap_test.go`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements:**
  1. **`v3/internal/runtime/submit.go`:** Add `envCompatStrict(primary, legacy string) (string, bool)` failing closed on divergent pairs for `DF_BASE_SHA`/`DF3_BASE_SHA` (`CONFINED_BASE_MISSING`), `DF_RUN_RECEIPT`/`DF3_RUN_RECEIPT`, `DF_RUN_PROOF`/`DF3_RUN_PROOF`, `DF_RUN_ID`/`DF3_RUN_ID` (`RUN_ENV`), and `DF_CONFINED_GIT`/`DF3_CONFINED_GIT`.
  2. **`ops/bin/pi-runner` — Receipt & Proof Handoff (`W2R-P1-R1-04`):**
     - Pre-launch conflict checks (exit 2 without printing proof values!) for `DF_RUN_PROOF`/`DF3_RUN_PROOF`, `DF_RUN_ID`/`DF3_RUN_ID`, `DF_RUN_RECEIPT`/`DF3_RUN_RECEIPT`, `DF_BASE_SHA`/`DF3_BASE_SHA`, `DF_BASE_BRANCH`/`DF3_BASE_BRANCH`, `DF_SPEC_REVIEW_OUT`/`DF3_SPEC_REVIEW_OUT`, `DF_SPEC_REVIEW_CASE`/`DF3_SPEC_REVIEW_CASE`.
     - Capture resolved `RUN_PROOF` into a private shell variable, immediately `export -n DF_RUN_PROOF DF3_RUN_PROOF`, transfer ONLY the value over private FD 4 (`4<<<"${RUN_PROOF}"`, never argv/logs), and inside bwrap remove `.receipt-env` and restore BOTH `DF_RUN_PROOF` and `DF3_RUN_PROOF`.
     - Pass BOTH `DF_*` and compat `DF3_*` env vars into bwrap.
  3. **`ops/bin/pi-runner` — RO & RW `/.config/df*` Isolation (`W2R-P1-R1-05`):**
     - Reject raw AND resolved `*/.config/df`, `*/.config/df/*`, `*/.config/df3`, `*/.config/df3/*` with exit 2 in **BOTH** `validate_ro_bind_extra` (`pi-runner:502-549`) AND `--rw-bind-out` (`pi-runner:638`).
  4. **`ops/bin/pi-runner` — Version Banners:** Update to `df-pi-runner 1.1.0` and `df-pi-codex 1.2.0` (preserving `PI_RUNNER_COMPAT_NAME=pi-codex` dispatch & legacy restrictions) and update `persist_test.go:1286-1288` & `cutover_test.go:102-104`.
  5. **Unit & Real Bwrap Tests (`pi_runner_bwrap_test.go`, `runtime_test.go`, `persist_test.go`, `cutover_test.go`):**
     - Real `bwrap` submission tests for canonical-only, legacy-only, equal, and conflicting `DF_RUN_PROOF`/`DF3_RUN_PROOF` or `DF_RUN_ID`/`DF3_RUN_ID` (verifying zero proof leakage in argv/logs).
     - Writable `--rw-bind-out` negative tests using otherwise valid owned **`0700` directories outside runner `HOME`** under both `.../.config/df/out` and `.../.config/df3/out` (so they pass lines 585–588 and 625–634 and specifically prove the new guard!), PLUS a positive safe sibling `0700` directory control outside `.config/df*`!
     - Read-only `--ro-bind-extra` negative tests using regular files and symlink/resolved-parent paths under both `.config/df/` and `.config/df3/`, PLUS a positive staged transcript snapshot test!
- **Verification (L1, `W2R-P1-R52-R1-04`):** Linux + `bwrap --version` preflight MUST succeed (fail closed if `bwrap` missing or non-Linux), then `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./cmd/df3/... && go test -v -race -count=1 -tags=bwrap ./internal/runtime/...` with **recorded non-skipped `--- PASS:` results and ZERO `--- SKIP:` lines** for all required `pi-runner` bwrap proof/conflict and RO/RW `.config/df*` bind cases (any missing or skipped case blocks acceptance!).

### `W2R-P1-08` · SpecReview Store Resolution, Complete Hash-Matched Bundle Lookup & `/.config/df` Sandbox Guard (`W2R-P1-R1-07`)
- **Depends on:** `W2R-P1-07`
- **Allowed Paths (2 primary source files + 1 test file):**
  - `v3/internal/specreview/manifest.go`
  - `v3/internal/specreview/sandbox.go`
  - `v3/internal/specreview/specreview_test.go`
- **Requirements:**
  1. `manifest.go`: `DefaultStoreDir()` returns `<home>/.local/state/df-live/spec-reviews` when `df-live` exists or `df3-live` does not, falling back to `df3-live` only pre-migration. Export `CandidateStoreDirs(home string) []string` and `ResolveReviewBundle(roots []string, allowTemp bool, reportRelPath, reportSHA, specSHA, planSHA, ticketsSHA string) (ResolvedBundle, error)` requiring ONE complete, hash-matched report+snapshots bundle across candidate roots and failing closed `SPEC_REVIEW_STALE` on partial-only or conflicting copies.
  2. `sandbox.go`: deny BOTH `/.config/df*` and `/.config/df3*` (plus `df-live`/`df3-live` book files), pass BOTH `DF_SPEC_REVIEW_*` and `DF3_SPEC_REVIEW_*`, emit canonical `df.*` labels alongside compat `df3.*`, and use `df-sr-stage-*` temp prefix.
  3. Unit tests in `specreview_test.go` covering `DefaultStoreDir`, `ResolveReviewBundle` (legacy-only when both roots exist, partial, conflicting), and sandbox isolation.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/specreview/...`.

### `W2R-P1-09` · Engine & Release Branch (`df/T*`) and Run ID (`df-*`) Naming (`W2R-P1-R1-01`, `R1-06`)
- **Depends on:** `W2R-P1-08`
- **Allowed Paths (3 primary source files + 3 test files):**
  - `v3/internal/engine/engine.go`
  - `v3/internal/engine/enqueue.go`
  - `v3/internal/release/release.go`
  - `v3/internal/engine/enqueue_test.go`
  - `v3/internal/engine/engine_test.go`
  - `v3/internal/release/release_test.go`
- **Requirements:**
  1. New tasks in `engine.go` (`269, 272, 954, 958`), `enqueue.go` (`416`), AND rollback recovery tasks in `release/release.go` (`212`) use branch `"df/" + id`; new run IDs (`engine.go:627`) use `"df-" + strings.ToLower(rand.Text())`.
  2. Historical tasks, recovery records, and runs in append-only `book.db` retain their original `df3/*` names and remain 100% readable/executable.
  3. Unit tests in `enqueue_test.go`, `engine_test.go`, and `release_test.go` covering new `df/` branches (including rollback recovery) and `df-*` runs alongside existing `df3/*` records.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/... ./internal/release/...`.

### `W2R-P1-10` · Unified Stage 4 Enqueue & Stage 5A Review Evidence Continuity (`W2R-P1-R1-01`, `R1-07`, `R3-02`)
- **Depends on:** `W2R-P1-09`
- **Allowed Paths (2 primary source files + 4 test files):**
  - `v3/internal/engine/engine.go`
  - `v3/internal/engine/enqueue.go`
  - `v3/internal/engine/enqueue_test.go`
  - `v3/internal/engine/dual_review_test.go`
  - `v3/internal/engine/full_lifecycle_test.go`
  - `v3/internal/engine/profile_test.go`
- **Requirements:**
  1. Wire `specreview.ResolveReviewBundle` into BOTH `enqueue.go:814-855` (`verifyPermanentReport`, using explicit `cfg.StoreDir` when set, else `specreview.CandidateStoreDirs(home)`) AND `engine.go:541-559` (5A `spec_critic` snapshot loading) so both require ONE complete hash-matched bundle across `df-live` and `df3-live` and fail closed on partial or conflicting copies.
  2. **Stage 5A Success Fixtures (`W2R-P1-R3-02`):** Update `v3/internal/engine/full_lifecycle_test.go:515-593` and `v3/internal/engine/profile_test.go:599-637, 702-752` (which currently seed `SR1` without report/snapshot files or hashes while expecting successful dual review) to seed valid hash-matched review bundles for those success cases, while keeping missing/partial/conflicting evidence strictly fail-closed!
  3. Unit tests in `enqueue_test.go` and `dual_review_test.go` verifying legacy-only `df3-live` rounds succeed when both `df-live` and `df3-live` exist, while partial or conflicting copies fail closed.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/...`.

### `W2R-P1-11` · Control Room Web UI Rebrand & Complete Browser Credential Migration (`W2R-P1-R1-09`)
- **Depends on:** `W2R-P1-10`
- **Allowed Paths (3 primary source files + 1 test file):**
  - `v3/web/src/main.tsx`
  - `v3/web/src/panels.tsx`
  - `v3/web/src/style.css`
  - `v3/web/e2e/visual.spec.tsx`
- **Requirements:**
  1. `v3/web/src/main.tsx`: replace visible `DF3_OWNER_KEY` copy with `DF_OWNER_KEY`; read `df_owner_key` fallback `df3_owner_key`; on `Remember=true` login write `df_owner_key` and remove `df3_owner_key`; on `Remember=false` login remove BOTH `df_owner_key` and `df3_owner_key`; on logout remove BOTH; preserve mini-app isolation.
  2. `v3/web/src/panels.tsx` (`dfc meter`) & `v3/web/src/style.css` (`df3Spin` → `dfSpin`).
  3. `v3/web/e2e/visual.spec.tsx`: update `/tmp/df-visual-audit` and add E2E tests for legacy reload migration, `Remember=false` opt-out clearing both slots, logout clearing both slots, and mini-app isolation.
- **Verification (L1):** `cd v3 && make build && cd web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && npm test && npm run e2e` (ALL Playwright tests including the new migration cases MUST pass!).

### `W2R-P1-12` · Web Package Metadata, Lockfile & Smoke/Meter/Docker Test Harnesses (`W2R-P1-R1-10`, `R2-02`)
- **Depends on:** `W2R-P1-11`
- **Allowed Paths (2 primary files + 4 test files):**
  - `v3/web/package.json`
  - `v3/web/package-lock.json`
  - `v3/web/playwright.config.ts`
  - `v3/web/tests/smoke.mjs`
  - `v3/web/tests/meter.mjs`
  - `v3/web/tests/docker.mjs`
- **Requirements:**
  1. `package.json` and `package-lock.json` (lines 2, 7): update package name `df3-observatory` → `df-observatory` with zero dependency version drift.
  2. `playwright.config.ts`, `tests/smoke.mjs`, `tests/meter.mjs`, `tests/docker.mjs`: invoke `bin/dfc`, use `DF_OWNER_KEY`, `DF_MACHINE_KEY`, `DF_MACHINE_KEYS`, `DF_TEST_KEY` (fallback `DF3_TEST_KEY`), `DF_SOAK` (fallback `DF3_SOAK`), `DF_TEST_IMAGE` (fallback `DF3_TEST_IMAGE`), and `df-*` temp dirs.
- **Verification (L1):** `cd v3 && make check` (all Playwright cases including new migration tests + `smoke` + `meter`), PLUS `make docker-smoke` twice against the pinned local sandbox image (`DF_TEST_IMAGE=<pinned>` AND `unset DF_TEST_IMAGE; DF3_TEST_IMAGE=<pinned>`).

### `W2R-P1-13` · Herdr Panel Rebrand & Race-Free Single-Active-Book / Matching `serve.env` Selection (`W2R-P1-R1-03`, `R1-08`)
- **Depends on:** `W2R-P1-12`
- **Allowed Paths (4 primary source files + 2 test files):**
  - `ops/herdr/app/mods/factory-map/df3-model.js`
  - `ops/herdr/app/mods/factory-map/df3-view.js`
  - `ops/herdr/app/mods/factory-map/main.js`
  - `ops/herdr/app/mods/df-status/main.js`
  - `ops/herdr/herdr-df3-panel.test.mjs`
  - `ops/herdr/df-status.test.mjs`
- **Requirements:**
  1. **`df3-model.js`:** Export `DF_BOOK_REL`, `DF_SERVE_ENV_REL`, `DF_BIN_REL` (retaining `DF3_*` aliases). In POSIX `sh` helpers (zero escaped single quotes!):
     - Select active state dir strictly by `book.db` regular-file existence (NOT directory existence). Fail closed if BOTH `df-live/book.db` and `df3-live/book.db` exist OR if NEITHER exists.
     - Pass **`--existing-only`** to `dfc request` (backed by `book.OpenExisting` `mode=rw` from `W2R-P1-01/02`) so even if `book.db` disappears/moves between the shell check and `dfc` invocation, NO directory or second `book.db` can ever be created; keep `dfc status` on its read-only chain-verifying path (`mode=ro` + `query_only`)!
     - Load `serve.env` strictly from that same active state dir, and fail closed (exit non-zero, empty output, zero secret exposure) if `DF_OWNER_KEY` vs `DF3_OWNER_KEY` or `DF_PUBLIC_ORIGIN` vs `DF3_PUBLIC_ORIGIN` disagree.
  2. **UI Rebrand (`df3-view.js`, `main.js`, `df-status/main.js`):** Remove visible `"df3"`/`"v3"` strings (`Darkfactory` / `Book`, `DF_PUBLIC_ORIGIN`), keeping internal keys compatible with `herdr-map-v4.test.mjs` until Phase 2.
  3. **Tests (`herdr-df3-panel.test.mjs`, `df-status.test.mjs`):** Test POSIX sh syntax, `df-live/spec-reviews/` without `book.db`, both `book.db` fail-closed, missing `book.db` + disappearance race before `dfc request --existing-only --write` (proving zero files/dirs created!), and conflicting `serve.env` keys fail-closed without value disclosure.
- **Verification (L1):** `node --test ops/herdr/*.test.mjs`.

### `W2R-P1-14` · Herdr Deployer `--df-web-url` & `DF_WEB_URL`/`DF_PUBLIC_ORIGIN` Env Precedence (`W2R-P1-R1-03`, `R1-10`)
- **Depends on:** `W2R-P1-13`
- **Allowed Paths (1 primary source file + 1 test file):**
  - `ops/herdr/deploy-herdr.mjs`
  - `ops/herdr/herdr-ops.test.mjs`
- **Requirements:**
  1. Support canonical `--df-web-url URL` alongside 1-release compat alias `--df3-web-url URL` (fail closed on conflicting CLI values) and canonical `DF_WEB_URL`/`DF_PUBLIC_ORIGIN` env defaults with 1-release fallback to `DF3_WEB_URL`/`DF3_PUBLIC_ORIGIN` (fail closed on divergent canonical/legacy env values, keeping strict HTTPS-only validation).
  2. Unit tests in `herdr-ops.test.mjs` covering CLI aliases, conflicts, env precedence, fallback, divergent env rejection, and HTTPS checks.
- **Verification (L1):** `node --test ops/herdr/*.test.mjs`.

## 3. Pre-Merge Candidate Verification, Safe Cutover/Rollback (`W2R-P1-R1-02`, `R1-12..14`, `R2-02`) & Release (`D-116`, `D-118`)

1. **Pre-Merge Full Candidate Verification (BEFORE moving `main`, `W2R-P1-R1-02`, `R2-02`, `W2R-P1-REST-R1-01`, `R1-03`):**
   - Confirm fresh Stage 3 `PASS` for `w2r-p1-r52` matching `wave2-rebrand-phase1-rest-v4` `manifest_sha256`, a fresh `dfc enqueue --write` receipt (`R52+`) mapping all 14 new task IDs to `W2R-P1-05` (root) → `W2R-P1-01b` → `W2R-P1-02..04` → `W2R-P1-06..14`, and that all **14 tickets** in the linear chain achieved native controller `book.Proof` receipts (confirming explicit `5B` review evidence for BOTH full historical 2-file audit ranges: `W2R-P1-05` auditing `460e82a4..<submitted_sha>` across `v3/ops/cutover/fleet-prod.json` + `v3/cmd/df3/portfolio_test.go`, AND `W2R-P1-01b` auditing `a814e821..<submitted_sha>` across `v3/internal/book/{book.go,events_test.go}` — running a clean zero-leakage blind cross-family `5B` supplement if either controller `5B` report only audited `Main..<submitted_sha>`! If `main` moved or rework occurred, run fresh controller rework + L1 + dual L2 + `book.Proof` on the updated SHA).
   - On the **clean final proof candidate SHA** (before advancing `main`!), execute ALL extra candidate gates:
     - `cd v3 && make check` (Go `vet`, `17/17` Go `-race`, `tsc`, `vitest`, **100% of ALL Playwright E2E cases including the new browser credential migration tests**, `smoke.mjs`, `meter.mjs`),
     - `cd v3 && DF_TEST_IMAGE=<pinned_local_image> make docker-smoke` AND `cd v3 && env -u DF_TEST_IMAGE DF3_TEST_IMAGE=<pinned_local_image> make docker-smoke`,
     - **Fail-closed real Linux/`bwrap` gate (`W2R-P1-R52-R1-04`):** Run preflight `test "$(uname -s)" = "Linux" && command -v bwrap && bwrap --version`, then `cd v3 && go test -v -race -count=1 -tags=bwrap ./internal/runtime/...` and verify recorded **`--- PASS:`** lines with **ZERO `--- SKIP:`** lines for ALL required `pi-runner` bwrap proof/conflict and RO/RW `/.config/df*` bind cases (matching the ticket SHA gate on `W2R-P1-07`; any missing or skipped case FAILS CLOSED and blocks promotion!),
     - `node --test ops/herdr/*.test.mjs`,
     - `dfc hygiene-check --repo <candidate> --range github/main..HEAD --json` (`0 hits`).
   - Only after ALL candidate gates pass, promote that **exact unchanged SHA** onto `main` via `git merge --ff-only <final_proof_sha>`.
2. **Stage First → Quiesce Without Cancellation → Fence Under Idle → Stop Writers & Capture Final Watermark → Atomic Swap → Verify Continuity & Effective Fleet → Resume (`D15`, `W2R-P1-R1-12`, `R1-13`, `R5-01`, `R5-02`, `W2R-P1-REST-R1-02`, `R1-04`):**
   - **Stage artifacts & preserve pre-cutover fleet input (zero live mutation yet):**
     - Record `PRE_W2R_P1_SHA=$(git rev-parse main)` BEFORE `ff-only` promotion (or from the prior `main` commit before promotion) and save a backup of the pre-cutover fleet input `v3/ops/cutover/fleet-prod.json` to `~/.config/df3/fleet-prod.json.bak-pre-w2r-p1` alongside backups `*.bak-pre-w2r-p1` of `~/.local/bin/dfc`, `~/.config/df3/fleet-prod.yaml`, `~/.config/systemd/user/df3-daemon.service.d/bootstrap-w1.conf`, `~/.agents/bin/pi-runner`, and `~/.agents/bin/pi-codex`.
     - Build `v3/bin/dfc`, render staged fleet YAML to `/tmp/fleet-prod.w2r-p1.staged.yaml` using real `--registry ~/.local/state/herdr-core/default/docs.json --resolve-image`, and verify the staged `darkfactory` `l1_cmd`.
   - **Check pre-existing operator fence & quiesce naturally (NEVER set `STOP` while runnable work exists!):**
     1. Record whether `~/.local/state/df3-live/STOP` ALREADY exists (`PREEXISTING_STOP=1` vs `0`). If `PREEXISTING_STOP=1`, NEVER remove that pre-existing operator fence at the end of cutover!
     2. **Quiesce ALL admission paths and drain ALL pending intake & runnable/reachable work (`W2R-P1-REST-R1-02`):** Pause operator/CLI admissions (`dfc enqueue`, `dfc request`, bridge/API write admissions — briefly stop `df3-hilbert-bridge` if needed during the pre-fence window so no external bridge intake races in, while keeping `df3-live-serve` running for the authenticated read-only probe), and wait until `~/.local/state/df3-live/book.db` satisfies ALL of the following across the ENTIRE fleet:
        - `0` tasks in ANY active or runnable state (`queued|rework|running|checking|reviewing|arbitrating|releasing`),
        - `0` **runnable or reachable `waiting_deps` tasks** (per `v3/internal/scheduler/queue.go:75-86` and `v3/internal/book/actions.go:122-160`, where stopping a root task leaves downstream tasks permanently `waiting_deps` with `Blocked="deps"`): evaluate EVERY `waiting_deps` task transitively over its `deps` graph — a `waiting_deps` task is exempted ONLY if at least one transitive dependency has status `stopped` or `failed`, OR has status `waiting_owner` with **zero** open `book.Question` referencing that ancestor (covering superseded `R50` `T67..T79` blocked on stopped `T66`, superseded `R51` `T81..T93` blocked on stopped `T80`, and historical closed/stopped chains `R34`, `R40..R43`). ANY `waiting_deps` task lacking such a terminal/unrunnable ancestor (including any task whose deps are all `done`, active/runnable, or `waiting_owner` with an open question) **FAILS CLOSED and blocks the cutover fence**.
        - **Mandatory fence-predicate self-test (`W2R-P1-REST-R1-02`):** Before applying the fence check to live `book.db`, run deterministic self-tests on the predicate script against synthetic fixtures proving: (a) a snapshot containing only permanently-blocked `waiting_deps` (e.g., `T67..T79` depending on stopped `T66`) passes when active/intake counts are 0, (b) injecting an unrelated `queued` task OR a `waiting_deps` task whose dep is `done`, `running`, or `waiting_owner`+open-question FAILS CLOSED and blocks the fence, and (c) injecting an unprocessed non-board `intake` request FAILS CLOSED.
        - `0` outstanding non-board requests in `intake` (per `v3/internal/book/actions.go:80-83` and `v3/internal/engine/engine.go:246-257`) or `new|queued|running|planning` (explicitly distinguishing parked `waiting_spec_review` requests from unprocessed `intake` requests),
        - `0` active unexpired leases, and `0` open receipt sockets.
        *(With zero unprocessed `intake` requests and zero runnable/reachable tasks, even a dispatch pass that sampled `STOP` as absent milliseconds earlier has nothing to claim, preventing any synchronous `STOP`-triggered `red_stop`!)*
     3. Once fleet-wide idle is confirmed, record `pre_fence_seq`, `pre_fence_sha256` (at `pre_fence_seq`), and `fence_ts` (epoch ms), then set the temporary cutover fence `~/.local/state/df3-live/STOP` (only if `PREEXISTING_STOP=0`).
     4. **Poll continuously (every `2s`, timeout `60s`) for daemon fence acknowledgement (`W2R-P1-R1-13`):**
        - On **EVERY** `2s` polling iteration, check `~/.local/state/df3-live/book.db` for ANY intervening `book.Task/start`, `book.Lease`, newly admitted `queued|rework` task, OR newly arrived `intake` request with `seq > pre_fence_seq` — if detected, **immediately abort without replacing any live artifact** (removing ONLY our own temporary fence if `PREEXISTING_STOP=0` and restarting `df3-hilbert-bridge` if paused!).
        - Wait for a fresh post-fence `book.Queue/dispatch` row with `seq > pre_fence_seq`, `At > fence_ts`, `Killed == true`, AND an **explicitly present `"Chosen"` JSON key equal to `""`** (matching `book.Queue.Chosen`).
     5. **Post-acknowledgement idle recheck:** Re-verify ZERO intervening `book.Task/start`, `book.Lease`, or new task/`intake` request admissions after `pre_fence_seq`, `0` active/runnable tasks, `0` runnable/reachable `waiting_deps` tasks (under the exact verified predicate above), `0` outstanding non-board `intake` (or `new|queued|running|planning`) requests (parked `waiting_spec_review` distinguished), `0` active unexpired leases, and `0` open receipt sockets. Abort on any race or `60s` timeout before replacing any live artifact!
   - **Start bounded continuous authenticated probe → cleanly stop all Book writers (bounded) → capture O(1) indexed head watermark (`D15`, `W2R-P1-R5-02`, `W2R-P1-REST-R1-04`, `W2R-P1-REST-R2-01`, `W2R-P1-REST-R3-02`):**
     - Start a background continuous authenticated probe (`0.5s` cadence, per-request timeout `--max-time 2`, against `GET http://127.0.0.1:7313/api/state?mode=live`) **BEFORE** stopping any service or swapping any binary, confirming healthy `HTTP 200` pre-swap and logging monotonic timestamps + HTTP status of every probe continuously through shutdown, startup, and (if triggered) pre-swap abort or rollback.
     - Because `STOP` blocks dispatch but NOT `df3-daemon` `heartbeat` (`v3/internal/engine/portfolio.go:167-185, 244-252`) or `quota` writes, cleanly stop all background writers first while `:7313` is still serving (`timeout 15s systemctl --user stop df3-daemon df3-hilbert-bridge df3-meter`, polling with a `15s` bound until all 3 report `inactive` and `MainPID=0`).
       - **Early still-serving writer-stop abort (`W2R-P1-R52-R3-01`):** If stopping `df3-{daemon,hilbert-bridge,meter}` times out BEFORE `df3-live-serve` is ever stopped: NEVER touch or restart the healthy `:7313` `df3-live-serve` listener and NEVER touch `~/.local/bin/dfc` or `~/.agents/bin/*`. Keep `STOP` set, confirm the live continuous probe shows uninterrupted `HTTP 200` on `:7313`, query `systemctl --user list-jobs --no-legend` and cancel **ONLY verified numeric job IDs matching `df3-{daemon,hilbert-bridge,meter}.service` with `stop` type** (skipping cancel if none exist — NEVER call bare `systemctl --user cancel`!), run `systemctl --user reset-failed df3-daemon df3-hilbert-bridge df3-meter`, pin `df3-daemon.service.d/bootstrap-w1.conf` `ExecStartPre` `--input` to `~/.config/df3/fleet-prod.json.bak-pre-w2r-p1`, restore `~/.config/df3/fleet-prod.yaml` from `~/.config/df3/fleet-prod.yaml.bak-pre-w2r-p1`, run `systemctl --user daemon-reload`, start unchanged `df3-daemon df3-hilbert-bridge df3-meter` (`timeout 15s`), verify effective `~/.config/df3/fleet-prod.yaml` & `darkfactory` `l1_cmd` match the pre-cutover config AND `dfc status --json` continuity against `pre_fence_seq`/`pre_fence_sha256` (reporting `final_stopped_seq=UNCAPTURED_EARLY_WRITER_STOP_ABORT`), stop the probe, and **STOP before Phase 2** (exit non-zero).
     - Record `last_pre_shutdown_200_ts` (from the live continuous probe's latest `HTTP 200`) and `serve_stop_ts`, stop `df3-live-serve` (`timeout 3s systemctl --user stop df3-live-serve`, polling bounded to `3s` until `inactive` and `MainPID=0`), and verify `0` live processes hold `~/.local/state/df3-live/book.db` open (`timeout 1s` `fuser`/`lsof` check).
     - Immediately capture the **final post-shutdown committed head watermark** (`final_stopped_seq`, `final_stopped_sha256`, plus `sha256` at `pre_fence_seq`) using ONLY O(1) primary-key indexed read-only SQLite `mode=ro` lookups (`SELECT seq, sha256 FROM book_events ORDER BY seq DESC LIMIT 1` and `SELECT sha256 FROM book_events WHERE seq = ?`; **NO `SELECT COUNT(*)` and NO full ledger scan during the `:7313` outage window**!), strictly bounded against the remaining `10.0s` D15 budget from `last_pre_shutdown_200_ts` (aborting into the Post-listener-stop pre-swap abort path immediately if remaining budget to `last_pre_shutdown_200_ts + 10.0s` drops below `3.0s` so listener restart has priority!), asserting `final_stopped_seq >= pre_fence_seq` and `sha256` at `pre_fence_seq` equals `pre_fence_sha256`. Row count + full ledger scan are deferred until after `df3-live-serve` recovers!
     - **Post-listener-stop pre-swap abort path — Listener-First Priority under Running D15 Budget (if `df3-live-serve` stop times out, `fuser`/`lsof` fails or shows live writers, OR head watermark capture fails / exhausts remaining budget AFTER `last_pre_shutdown_200_ts` is recorded and BEFORE any binary swap, when `final_stopped_seq`/`final_stopped_sha256` do NOT exist yet, `W2R-P1-REST-R3-02`, `W2R-P1-R52-R1-03`, `W2R-P1-R52-R3-01`):**
       1. Keep `STOP` in place AND keep the continuous authenticated probe running; NEVER touch `~/.local/bin/dfc` or `~/.agents/bin/{pi-runner,pi-codex}` (pre-cutover binaries remain untouched!).
       2. **Priority #1 — Restore unchanged `:7313` listener FIRST (BEFORE any daemon-only config work, budgeted against `last_pre_shutdown_200_ts`!):** Because `df3-live-serve` does NOT read `fleet-prod.yaml` or run `bootstrap-w1.conf`, inspect `timeout 1s systemctl --user list-jobs --no-legend` and cancel **ONLY verified numeric job IDs whose unit is exactly `df3-live-serve.service` and job type is `stop`** (`timeout 1s systemctl --user cancel <job_id>`, skipping cancel if no matching numeric job ID exists — NEVER call bare `systemctl --user cancel`!), run `systemctl --user reset-failed df3-live-serve`, and **immediately start unchanged `df3-live-serve`** (`timeout 4s systemctl --user start df3-live-serve`). Wait (bounded to `last_pre_shutdown_200_ts + 15.0s` hard cap) for 3 consecutive stable authenticated `HTTP 200` responses while enforcing the **running `<= 10.0s` D15 gap invariant** across EVERY consecutive `HTTP 200` pair since `last_pre_shutdown_200_ts`: if any gap exceeds `10.0s` or the `15.0s` cap expires, record an explicit **`D15_DEADLINE_BREACH`** error (still completing unchanged service restoration and exiting non-zero before Phase 2 for Owner review!).
       3. **Priority #2 — ONLY AFTER `:7313` is back up and serving 3 consecutive `HTTP 200`s**, cancel ONLY verified numeric stop job IDs matching `df3-{daemon,hilbert-bridge,meter}.service` (skip if none; NEVER bare `cancel`), run `reset-failed` on those 3 units, **pin `df3-daemon.service.d/bootstrap-w1.conf` `ExecStartPre` `--input` to the saved pre-promotion `~/.config/df3/fleet-prod.json.bak-pre-w2r-p1`**, restore `~/.config/df3/fleet-prod.yaml` from `~/.config/df3/fleet-prod.yaml.bak-pre-w2r-p1`, run `systemctl --user daemon-reload`, and start unchanged `df3-daemon df3-hilbert-bridge df3-meter` (`timeout 15s`), then stop the probe and record its complete timeline.
       4. Verify BOTH: (a) effective `~/.config/df3/fleet-prod.yaml` (after `df3-daemon` `ExecStartPre` runs!) and its `darkfactory` `l1_cmd` match the saved pre-cutover fleet config (confirming `ExecStartPre` did NOT load the promoted `fleet-prod.json`), AND (b) full hash-chain continuity via `dfc status --book ~/.local/state/df3-live/book.db --json` against the **last valid captured checkpoint (`pre_fence_seq` / `pre_fence_sha256`)** — explicitly reporting `final_stopped_seq=UNCAPTURED_PRE_SWAP_ABORT` (plus exact measured `max_gap_s` and `D15_DEADLINE_BREACH` if `> 10.0s`) rather than claiming a missing watermark — and **STOP before Phase 2** (exit non-zero).
       5. **Mandatory pre-cutover self-test (`W2R-P1-REST-R3-02`, `W2R-P1-R52-R1-03`, `W2R-P1-R52-R3-01`):** Exercise the pre-swap abort harness against a promoted checkout tree in THREE deterministic subcases: (a) post-listener-stop injected pre-capture timeout recovering within `<= 10.0s` — verifying listener start runs BEFORE daemon config pinning/reload, only matching numeric `df3-live-serve.service` stop job IDs are cancelled, binaries stay untouched, `ExecStartPre` runs real `generate-fleet.sh` with `fleet-prod.json.bak-pre-w2r-p1` producing the pre-cutover `l1_cmd`, probe gap passes `<= 10.0s`, continuity checks `pre_fence_seq`/`pre_fence_sha256` without claiming a missing `final_stopped_seq`, and exits non-zero; (b) post-listener-stop injected delayed stop/capture causing a `> 10.0s` probe gap — verifying explicit `D15_DEADLINE_BREACH` reporting while still restoring unchanged services and exiting non-zero; AND (c) **early background-writer stop timeout with an unrelated pending systemd job** — verifying `df3-live-serve` stays uninterrupted (never stopped/restarted), the unrelated pending job ID is NEVER cancelled and survives, only matching numeric writer stop job IDs are cancelled, binaries stay untouched, `ExecStartPre` is pinned to pre-promotion `fleet-prod.json.bak-pre-w2r-p1`, continuity verifies `pre_fence_seq`/`pre_fence_sha256`, and abort exits non-zero.
   - **Atomic swap & bounded start (`W2R-P1-R5-01`, `W2R-P1-REST-R2-01`):**
     - Install BOTH tracked `ops/bin/pi-runner` AND sibling shim `ops/bin/pi-codex` (NEVER symlink `pi-codex` directly to `pi-runner`!), atomically install staged `~/.local/bin/dfc`, and confirm `df3-daemon.service.d/bootstrap-w1.conf` `ExecStartPre` points to the promoted checkout's `v3/ops/cutover/fleet-prod.json` so `ExecStartPre` generates the verified Phase 1 `~/.config/df3/fleet-prod.yaml` cleanly on this start AND on all subsequent restarts.
     - Immediately start `df3-live-serve` first (`timeout 10s systemctl --user start df3-live-serve`), then the 3 background services (`timeout 15s systemctl --user start df3-daemon df3-hilbert-bridge df3-meter`).
   - **Post-restart verification with running D15 deadline (BEFORE removing our cutover fence; ANY failure or timeout immediately triggers rollback while the probe keeps running!):**
     - **Running D15 availability & bounded recovery check (`D15`, `W2R-P1-R5-02`, `W2R-P1-REST-R2-01`):** Wait with a **hard `15s` recovery deadline** from `serve_stop_ts` for **3 consecutive authenticated `HTTP 200` responses** from the continuous probe, continuously evaluating the running gap since the last `HTTP 200`:
       - If the `15s` recovery deadline expires without 3 consecutive `HTTP 200`s, OR if **ANY** gap between consecutive authenticated `HTTP 200` responses across the entire window from the last pre-shutdown `HTTP 200` through the 3rd consecutive stable post-restart `HTTP 200` exceeds **`10.0s`** (closing the flaky-`200`-at-`+2s`-then-`20s`-outage loophole!), **immediately trigger rollback** (keeping the continuous probe running through rollback!).
       - Only stop the probe AFTER all post-restart checks pass (or after rollback completes its own stable recovery check).
     - `4/4` services `active`, `4/4` `/proc/<MainPID>/exe` SHA-256 `EXACT_MATCH` against installed `~/.local/bin/dfc`.
     - **Effective fleet verification (`W2R-P1-R5-01`):** Inspect the live `~/.config/df3/fleet-prod.yaml` generated by `df3-daemon`'s `ExecStartPre` and verify its `darkfactory` `l1_cmd` matches the verified transition selector (confirming `ExecStartPre` did not revert or corrupt it, and persists across restarts).
     - **`book_events` full chain & post-shutdown watermark continuity (`W2R-P1-REST-R1-04`):** NOW that `:7313` is up and serving, run the full read-only hash-chain verification `dfc status --book ~/.local/state/df3-live/book.db --json` (`v3/cmd/df3/status.go:40-82`, zero errors, zero writes), and confirm `post_max_seq >= final_stopped_seq` AND exact `sha256` match at `seq == final_stopped_seq` (proving zero committed events — including post-`STOP` heartbeats up through writer shutdown — were lost or altered).
     - Installed runner checks (`W2R-P1-R1-12`):
       - `~/.agents/bin/pi-runner --version` → `df-pi-runner 1.1.0`; native `pi-runner --sandbox bwrap-rw` without valid 40-hex SHA exits `2`.
       - `~/.agents/bin/pi-codex --version` → `df-pi-codex 1.2.0`; installed `pi-codex` rejects `--sandbox bwrap-rw` (even with valid 40-hex SHA!) with exit `2` AND rejects `--persistent` with exit `2`.
     - `hc-space-doctor` (`0 failures`).
   - **Resume ONLY after all post-restart checks pass:** stop the continuous probe (recording its full log in the Release Manifest) and remove `~/.local/state/df3-live/STOP` ONLY if `PREEXISTING_STOP=0` (never remove a pre-existing operator fence!).
   - **Rollback contract (on ANY failure or D15 deadline breach, `W2R-P1-R5-01`, `W2R-P1-REST-R1-04`, `W2R-P1-REST-R2-01`):** Keep `STOP` in place AND **keep the continuous authenticated probe running throughout rollback**. Cleanly stop all 4 `df3-*` services (bounded `15s` background writers + `5s` `df3-live-serve`, `0` writer PIDs on `book.db`), capture `rollback_stopped_seq` / `rollback_stopped_sha256` via O(1) read-only SQLite `mode=ro` query (asserting `rollback_stopped_seq >= final_stopped_seq` and intact `final_stopped_sha256`), restore `~/.local/bin/dfc`, `~/.agents/bin/{pi-runner,pi-codex}`, and `~/.config/df3/fleet-prod.yaml` from `*.bak-pre-w2r-p1`, AND repoint `df3-daemon.service.d/bootstrap-w1.conf` `ExecStartPre` `--input` to `~/.config/df3/fleet-prod.json.bak-pre-w2r-p1` (followed by `systemctl --user daemon-reload`) so `df3-daemon` `ExecStartPre` regenerates ONLY the pre-cutover fleet config on restart and all subsequent restarts (never silently overwriting it with the new checkout's `fleet-prod.json`!). Start `df3-live-serve` first (`timeout 10s`), then the 3 background services (`timeout 15s`), wait (bounded `15s` rollback recovery deadline) for 3 consecutive stable authenticated `HTTP 200`s from the continuous probe, then stop the probe and record its full timeline, verify effective `~/.config/df3/fleet-prod.yaml` and `l1_cmd` match the pre-cutover config AND full `dfc status --json` hash-chain integrity through `rollback_stopped_seq` (`post_rollback_max_seq >= rollback_stopped_seq >= final_stopped_seq`, exact `sha256` preserved at both `final_stopped_seq` and `rollback_stopped_seq`; NEVER revert `book.db`), and **STOP before Phase 2**.
3. **Release Manifest, `D-116` Push, Live Laptop Verify & `D-118` Owner Acceptance Pack (`W2R-P1-R1-14`):**
   - Assemble the multi-artifact Release Manifest for the exact verified candidate SHA and verify `D-116` eligibility before `git push github main`.
   - Deploy `ops/herdr/app` to online `laptop` via `deploy-herdr.mjs --df-web-url ...`, verify zero unresolved placeholders, ESM syntax, and live panel fetch against `cloud-worker` (recording any unreachable/pending hosts honestly, e.g. `cloud-hub`).
   - Present the **`D-118` Owner Acceptance Pack** and obtain explicit Owner sign-off before declaring Phase 1 accepted and starting **Wave 2-R Phase 2**.
