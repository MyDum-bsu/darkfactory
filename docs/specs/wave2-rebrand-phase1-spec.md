# Wave 2-R Phase 1 Specification: Drop `"3"`/`"v3"`/`"df3"` Compatibility & Naming Prep (Pre-Cutover)

Status: active (Owner `2026-12-18 08:31 UTC` directive to remove `"3"` from Darkfactory across the entire project; Stage 1 Grilling `Q7 A` approved full 2-phase `W2-R` rollout; Owner `2026-12-18 11:11 UTC` confirmed executing `W2-R` before `opencode` provider integration).

## 1. Objective & 2-Phase Safety Architecture

Owner decision `Q7 A` mandates removing `"3"`, `"v3"`, and `"df3"` across the entire Darkfactory codebase, host state, systemd units, Control Room UI, Herdr panel, and docs, using a safe 2-phase transition with 1-release `DF3_*` compat reads and zero downtime / zero lost `book.db` events:

- **Phase 1 (this specification, 5 `D-103`-compliant tickets running on the current `v3/` tree):**
  1. Introduce canonical `DF_*` environment variables with 1-release `DF3_*` fallback (fail-closed on conflicting distinct non-empty values for security-sensitive keys/run identity) across CLI, telemetry, checks, runtime, `pi-runner`, and `specreview`.
  2. Switch `darkfactory`'s `l1_cmd` in `v3/ops/cutover/fleet-prod.json` to a transition-safe directory selector (`d=dfc; [ -d v3 ] && d=v3; cd "$d" && ...`) so Phase 2's atomic `git mv v3 dfc` passes Docker L1 seamlessly without a chicken-and-egg failure.
  3. Switch new task branches to `df/<id>` and new run IDs to `df-<nonce>` while preserving full read/replay compatibility with existing historical `df3/T*` branches and `df3-*` runs in append-only `book.db` (NEVER rewriting historical `book_events`).
  4. Extend sandbox security guards (`specreview/sandbox.go` and `ops/bin/pi-runner`) to deny BOTH `/.config/df` and legacy `/.config/df3` and to support both `~/.local/state/df-live` and legacy `~/.local/state/df3-live` (`DefaultStoreDir()` selects `df-live` once created or when `df3-live` is absent, falling back to `df3-live` only pre-migration).
  5. Rebrand visible `"df3"`/`"v3"` UI text, hints, and test invocations in `v3/web/` (Control Room) and `ops/herdr/` (Herdr Panel & `deploy-herdr.mjs`), with dual-path `df-live` → `df3-live` fallback and `DF_*` → `DF3_*` env/localStorage migration so live clients keep working seamlessly across Phase 1 and Phase 2 cutover.
- **Phase 2 (separate follow-up spec after Phase 1 is deployed live):** Atomic `git mv v3 dfc`, `module df3` → `module df`, `cmd/df3` → `cmd/dfc`, `df-{daemon,live-serve,hilbert-bridge,meter}.service`, atomic SQLite `book.db` migration `~/.local/state/df3-live` → `~/.local/state/df-live` + `~/.config/df3` → `~/.config/df` + `hilbert-hq-relay.service` update + docs (`AGENTS.md`, `TEAM_LEAD_ROLE_CONTRACT.md`, `lead-intake.md`).

## 2. Ticket Contracts

### `W2R-P1-01` · CLI, Telemetry, Checks `DF_*` Env Compat & Transitional `l1_cmd`
- **Allowed Paths (7 source files + 3 test files):**
  - `v3/cmd/df3/main.go`
  - `v3/cmd/df3/decide.go`
  - `v3/cmd/df3/meter.go`
  - `v3/cmd/df3/internal/agent/entry.go`
  - `v3/internal/telemetry/keys.go`
  - `v3/internal/engine/checks.go`
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/cmd/df3/decide_test.go`
  - `v3/cmd/df3/cutover_test.go`
  - `v3/internal/telemetry/guards_test.go`
- **Requirements:**
  1. **`v3/cmd/df3/main.go`:** Add an `envCompat(primary, legacy string) string` helper returning trimmed/raw `os.Getenv(primary)` if non-empty, else `os.Getenv(legacy)`. Wire it for `DF_MINI_ORIGIN`/`DF3_MINI_ORIGIN`, `DF_PUBLIC_ORIGIN`/`DF3_PUBLIC_ORIGIN`, `DF_TAILSCALE_OWNER`/`DF3_TAILSCALE_OWNER`, `DF_OWNER_KEY`/`DF3_OWNER_KEY`, `DF_METER_KEYS_FILE`/`DF3_METER_KEYS_FILE`, and `DF_MACHINE_KEYS`/`DF3_MACHINE_KEYS`. Update temp demo dir prefix to `df-demo-` and error messages to name `DF_*` (mentioning compat `DF3_*` where helpful, without breaking existing error codes).
  2. **`v3/cmd/df3/decide.go`:**
     - Run-env guard (`decide.go:34`) MUST reject invocation when ANY of `DF_RUN_ID`, `DF3_RUN_ID`, `DF_RUN_RECEIPT`, or `DF3_RUN_RECEIPT` is non-empty.
     - Authoritative `serve.env` loader (`decide.go:200-230`): accept `DF_OWNER_KEY` and/or legacy `DF3_OWNER_KEY`. Fail closed with `OWNER_AUTH` if the same key appears twice OR if both `DF_OWNER_KEY` and `DF3_OWNER_KEY` are present with **different** non-empty values (identical values allowed for smooth dual-key `serve.env` transition!).
     - Presented owner-key file parser (`decide.go:243`): strip either `DF_OWNER_KEY=` or `DF3_OWNER_KEY=` prefix.
  3. **`v3/cmd/df3/meter.go` & `v3/cmd/df3/internal/agent/entry.go`:**
     - Read `DF_METER_KEY_FILE`/`DF3_METER_KEY_FILE` and `DF_MACHINE_KEY`/`DF3_MACHINE_KEY`.
     - In `entry.go:18`, accept `os.Args[1]` in `{"agent", "df-agent", "df3-agent"}`.
  4. **`v3/internal/telemetry/keys.go`:**
     - Support BOTH `DF_MACHINE_KEYS` and `DF3_MACHINE_KEYS` as JSON objects and BOTH `DF_MACHINE_KEY` and `DF3_MACHINE_KEY` in key files (rejecting conflicting distinct values for the same machine fail-closed with `METER_KEYS`).
  5. **`v3/internal/engine/checks.go`:**
     - Accept BOTH `DF_PREVIEW=` and compat `DF3_PREVIEW=` output lines; reference `DF_ARTIFACTS` / `DF_PREVIEW` in diagnostic text (preserving fault codes `L3_OUTPUT`, `L3_MISSING`).
  6. **`v3/ops/cutover/fleet-prod.json`:**
     - Update the `darkfactory` project entry's `l1_cmd` to `"d=dfc; [ -d v3 ] && d=v3; cd \"$d\" && go vet ./... && go test -race -count=1 ./..."` so Docker L1 works identically before and after Phase 2's `v3/ -> dfc/` move.
  7. **Unit Tests (`decide_test.go`, `cutover_test.go`, `guards_test.go`):**
     - Test `DF_*` primary and `DF3_*` compat fallback across `decide` (`serve.env` with `DF_OWNER_KEY`, with `DF3_OWNER_KEY`, with identical dual keys, and fail-closed `OWNER_AUTH` on conflicting dual keys; run-env rejection for `DF_RUN_ID`/`DF_RUN_RECEIPT`), `telemetry/keys.go` (`DF_MACHINE_KEYS`/`DF_MACHINE_KEY` + compat `DF3_*`), and `generate-fleet.sh --validate-only`.
- **Verification (L1):** `bash v3/ops/cutover/generate-fleet.sh --validate-only && cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/... ./internal/telemetry/... ./internal/engine/...`.

### `W2R-P1-02` · Runtime & `pi-runner` Dual `DF_*`+`DF3_*` Env, `/.config/df` Sandbox Guard, and `df-pi-runner` Version
- **Depends on:** `W2R-P1-01`
- **Allowed Paths (6 source files + 3 test files):**
  - `v3/internal/runtime/core.go`
  - `v3/internal/runtime/docker.go`
  - `v3/internal/runtime/herdr.go`
  - `v3/internal/runtime/sandbox.go`
  - `v3/internal/runtime/submit.go`
  - `ops/bin/pi-runner`
  - `v3/internal/runtime/runtime_test.go`
  - `v3/internal/runtime/persist_test.go`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements:**
  1. **Dual Export (`core.go`, `docker.go`, `herdr.go`, `sandbox.go`):**
     - `core.go:126-129`: export BOTH canonical `DF_RUN_ID`, `DF_RUN_RECEIPT`, `DF_BASE_SHA`, `DF_BASE_BRANCH` AND 1-release compat `DF3_RUN_ID`, `DF3_RUN_RECEIPT`, `DF3_BASE_SHA`, `DF3_BASE_BRANCH`.
     - `herdr.go:406`: export BOTH `DF_RUN_PROOF` and `DF3_RUN_PROOF`.
     - `docker.go:94` & `sandbox.go:65`: export BOTH `DF_ARTIFACTS=/artifacts` and `DF3_ARTIFACTS=/artifacts` when `j.Artifacts != ""`.
  2. **Compat & Conflict-Checked Read (`submit.go`):**
     - Add `envCompatStrict(primary, legacy string) (string, bool)` returning `(val, true)` when one is set or both are equal, and `("", false)` when both are non-empty and **differ** (fail-closed!).
     - Use it in `submit.go` for `DF_BASE_SHA`/`DF3_BASE_SHA`, `DF_RUN_RECEIPT`/`DF3_RUN_RECEIPT`, `DF_RUN_PROOF`/`DF3_RUN_PROOF`, `DF_RUN_ID`/`DF3_RUN_ID`, and `DF_CONFINED_GIT`/`DF3_CONFINED_GIT` (`CONFINED_BASE_MISSING` / `RUN_ENV` on mismatch).
  3. **`ops/bin/pi-runner`:**
     - Strip BOTH `DF_RUN_PROOF` and `DF3_RUN_PROOF` (`export -n DF_RUN_PROOF DF3_RUN_PROOF`).
     - Deny BOTH `*/.config/df` / `*/.config/df/*` AND `*/.config/df3` / `*/.config/df3/*` in output path confinement (`pi-runner:638`).
     - Resolve `BASE_SHA` from `DF_BASE_SHA` / `DF3_BASE_SHA`, `RECEIPT_SOCKET` from `DF_RUN_RECEIPT` / `DF3_RUN_RECEIPT`, and `BASE_BRANCH` from `DF_BASE_BRANCH` / `DF3_BASE_BRANCH` — failing closed (exit 2) if both canonical and legacy vars are non-empty and disagree!
     - Pass BOTH `DF_*` and compat `DF3_*` env vars (`DF_RUN_ID`, `DF_RUN_RECEIPT`, `DF_SPEC_REVIEW_OUT`, `DF_SPEC_REVIEW_CASE`, `DF_BASE_SHA`, `DF_CONFINED_GIT` and their `DF3_*` twins) into bwrap.
     - Update version banners to `df-pi-runner 1.1.0` and `df-pi-codex 1.2.0` and update the version assertions in `v3/internal/runtime/persist_test.go:1286-1288` and `v3/cmd/df3/cutover_test.go:102-104`.
  4. **Unit Tests (`runtime_test.go`, `persist_test.go`, `cutover_test.go`):**
     - Verify `DF_*` + `DF3_*` dual export in `core.go`/`herdr.go`/`sandbox.go`, `submit.go` conflict fail-closed, `pi-runner` stripping both `DF_RUN_PROOF`/`DF3_RUN_PROOF`, blocking `*/.config/df/*` output paths, and rejecting mismatched `DF_BASE_SHA` vs `DF3_BASE_SHA`.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./cmd/df3/...`.

### `W2R-P1-03` · Engine & SpecReview `df/T*` Branches, `df-*` Run IDs, `df-live` Store Defaults & `/.config/df` Sandbox Guards
- **Depends on:** `W2R-P1-02`
- **Allowed Paths (4 source files + 3 test files):**
  - `v3/internal/engine/engine.go`
  - `v3/internal/engine/enqueue.go`
  - `v3/internal/specreview/manifest.go`
  - `v3/internal/specreview/sandbox.go`
  - `v3/internal/engine/enqueue_test.go`
  - `v3/internal/engine/engine_test.go`
  - `v3/internal/specreview/specreview_test.go`
- **Requirements:**
  1. **`v3/internal/engine/engine.go` & `v3/internal/engine/enqueue.go`:**
     - New tasks created by `engine.go` (`269, 272, 954, 958`) and `enqueue.go` (`416`) use branch `"df/" + id` (instead of `"df3/" + id`).
     - New run IDs created in `engine.go:627` use `"df-" + strings.ToLower(rand.Text())`.
     - Historical tasks/runs already in `book.db` with `df3/T*` branches and `df3-*` run IDs MUST remain 100% readable/executable without mutating `book.db` history.
     - Trusted `spec-reviews` roots in `engine.go:543-546` MUST include BOTH `<home>/.local/state/df-live/spec-reviews` AND compat `<home>/.local/state/df3-live/spec-reviews`.
  2. **`v3/internal/specreview/manifest.go`:**
     - `DefaultStoreDir()` returns `<home>/.local/state/df-live/spec-reviews` whenever `<home>/.local/state/df-live` exists OR `<home>/.local/state/df3-live` does not exist; it falls back to `<home>/.local/state/df3-live/spec-reviews` ONLY while legacy `<home>/.local/state/df3-live` exists and `<home>/.local/state/df-live` has not yet been created.
  3. **`v3/internal/specreview/sandbox.go`:**
     - Extend path denial (`sandbox.go:222, 370`) to reject BOTH `/.config/df` / `/.config/df/` AND `/.config/df3` / `/.config/df3/`.
     - Pass BOTH `DF_SPEC_REVIEW_OUT`/`DF_SPEC_REVIEW_CASE` AND compat `DF3_SPEC_REVIEW_OUT`/`DF3_SPEC_REVIEW_CASE` into bwrap and Herdr env (`sandbox.go:727, 942-943`).
     - Emit canonical Herdr labels `df.role`, `df.project`, `df.case`, `df.run` alongside compat `df3.role`, `df3.project`, `df3.case`, `df3.run` (`sandbox.go:766-769`), and change temp staging prefix (`sandbox.go:887`) to `df-sr-stage-*`.
  4. **Unit Tests (`enqueue_test.go`, `engine_test.go`, `specreview_test.go`):**
     - Assert new enqueued/planned tasks get `df/T*` branch and `df-*` run IDs while existing `df3/T*` tasks still work cleanly.
     - Test `DefaultStoreDir()` selection across all 3 directory states (neither exists → `df-live`; only `df3-live` exists → `df3-live`; both or only `df-live` exist → `df-live`).
     - Test `specreview/sandbox.go` rejects `/.config/df/fleet-prod.yaml` and `/.local/state/df-live/book.db` inside sandbox, and passes both `DF_SPEC_REVIEW_*` and `DF3_SPEC_REVIEW_*`.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/... ./internal/specreview/...`.

### `W2R-P1-04` · Web Control Room UI (`v3/web/`) Rebrand & `DF_*` Test Migration
- **Depends on:** `W2R-P1-01`
- **Allowed Paths (8 files):**
  - `v3/web/package.json`
  - `v3/web/src/main.tsx`
  - `v3/web/src/panels.tsx`
  - `v3/web/src/style.css`
  - `v3/web/playwright.config.ts`
  - `v3/web/e2e/visual.spec.tsx`
  - `v3/web/tests/smoke.mjs`
  - `v3/web/tests/meter.mjs`
- **Requirements:**
  1. `v3/web/package.json`: set `"name": "df-observatory"`.
  2. `v3/web/src/main.tsx`: replace visible `DF3_OWNER_KEY` UI strings with `DF_OWNER_KEY`; read owner token from `localStorage` key `df_owner_key` with transparent fallback migration from legacy `df3_owner_key` (writing back to `df_owner_key` on save, clearing both on sign-out).
  3. `v3/web/src/panels.tsx`: change `df3 meter` hint to `dfc meter`.
  4. `v3/web/src/style.css`: rename `@keyframes df3Spin` → `dfSpin` and its animation reference.
  5. `v3/web/playwright.config.ts` & `v3/web/e2e/visual.spec.tsx`: launch `../bin/dfc serve --demo --write --addr 127.0.0.1:17313` with `DF_OWNER_KEY` (reading `DF_TEST_KEY` fallback `DF3_TEST_KEY`), and update visual audit temp dir to `/tmp/df-visual-audit`.
  6. `v3/web/tests/smoke.mjs` & `v3/web/tests/meter.mjs`: launch `../../bin/dfc` with `DF_OWNER_KEY`, `DF_MACHINE_KEY`, `DF_MACHINE_KEYS`, and `DF_SOAK` (fallback `DF3_SOAK`), temp dirs `df-smoke-` / `df-meter-`.
- **Verification (L1):** `cd v3 && make build && cd web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && npm test && npm run e2e && cd .. && make smoke`.

### `W2R-P1-05` · Herdr Panel & Deployer UI Rebrand with Dual `df-live`/`df3-live` & `DF_*`/`DF3_*` Compat
- **Depends on:** `W2R-P1-01`
- **Allowed Paths (8 files):**
  - `ops/herdr/app/mods/factory-map/df3-model.js`
  - `ops/herdr/app/mods/factory-map/df3-view.js`
  - `ops/herdr/app/mods/factory-map/main.js`
  - `ops/herdr/app/mods/df-status/main.js`
  - `ops/herdr/deploy-herdr.mjs`
  - `ops/herdr/herdr-df3-panel.test.mjs`
  - `ops/herdr/herdr-ops.test.mjs`
  - `ops/herdr/df-status.test.mjs`
- **Requirements:**
  1. **`ops/herdr/app/mods/factory-map/df3-model.js`:**
     - Export canonical path constants `DF_BOOK_REL = ".local/state/df-live/book.db"`, `DF_SERVE_ENV_REL = ".local/state/df-live/serve.env"`, `DF_BIN_REL = ".local/bin/dfc"` while keeping exported legacy aliases `DF3_BOOK_REL`, `DF3_SERVE_ENV_REL`, `DF3_BIN_REL` for 1-release module compat.
     - Update the POSIX `sh` worker probe scripts (preserving the strict zero-escaped-single-quote invariant!) to prefer `.local/state/df-live/{book.db,serve.env}` and `.local/bin/dfc`, falling back cleanly to `.local/state/df3-live/{book.db,serve.env}` and `.local/bin/df3` when `df-live` does not yet exist, and reading BOTH `DF_OWNER_KEY`/`DF_PUBLIC_ORIGIN` and legacy `DF3_OWNER_KEY`/`DF3_PUBLIC_ORIGIN` from `serve.env`!
  2. **`ops/herdr/app/mods/factory-map/{df3-view.js,main.js}` & `ops/herdr/app/mods/df-status/main.js`:**
     - Remove visible `"df3"` / `"v3"` labels from UI tabs, buttons, and error banners (e.g., show `Darkfactory` / `Book` instead of `df3`, and `DF_PUBLIC_ORIGIN` instead of `DF3_PUBLIC_ORIGIN`), while keeping internal tab/shared keys compatible with `herdr-map-v4.test.mjs` until Phase 2.
  3. **`ops/herdr/deploy-herdr.mjs`:**
     - Accept canonical `--df-web-url URL` alongside 1-release compat alias `--df3-web-url URL` (failing closed if both are provided with different values, and still enforcing HTTPS-only `df_web_url_invalid` / `df3_web_url_invalid` rejection).
  4. **Unit Tests (`herdr-df3-panel.test.mjs`, `herdr-ops.test.mjs`, `df-status.test.mjs`):**
     - Update assertions for the rebranded UI copy, `--df-web-url` + compat `--df3-web-url`, POSIX sh dual `df-live`/`df3-live` & `DF_OWNER_KEY`/`DF3_OWNER_KEY` probe, and verify all Herdr tests (`node --test ops/herdr/*.test.mjs`) pass with `0` PII/tailnet/secret hits.
- **Verification (L1):** `node --test ops/herdr/*.test.mjs`.

## 3. Post-Proof Live Verification (`D-118`) & Push (`D-116`)
1. Integrate all 5 `book.Proof` commits `ff-only` onto `main`, verify full `cd v3 && make check`, `cd v3 && go test -race -count=1 -tags=bwrap ./internal/runtime/...`, `node --test ops/herdr/*.test.mjs`, and `dfc hygiene-check --repo ~/projects/darkfactory --range github/main..HEAD --json` (`0 hits`).
2. Install updated `~/.agents/bin/pi-runner` (and `pi-codex` compat link), rebuild/install `~/.local/bin/dfc`, regenerate `~/.config/df3/fleet-prod.yaml` (now carrying the transition-safe `l1_cmd` that handles both `v3/` and `dfc/`!), restart all 4 `df3-*` services, verify `4/4 active`, exact SHA-256 binary digest match on all 4 `/proc/<MainPID>/exe`, and `hc-space-doctor` `0 failures`.
3. Verify live Control Room UI (loopback HTTP 200, rebranded copy), verify `pi-runner --version` prints `df-pi-runner 1.1.0`, and deploy updated `ops/herdr/app` mods to `laptop` via `deploy-herdr.mjs`.
4. Push `main` to `github` per `D-116`, then immediately proceed to **Wave 2-R Phase 2** (`v3/ -> dfc/`, `module df`, `df-*.service`, atomic `book.db` migration to `~/.local/state/df-live`).
