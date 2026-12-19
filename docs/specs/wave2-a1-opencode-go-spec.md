# Spec: Wave A-1 (`W2A1`) — Lego Wiring of Paid `OpenCode Go DeepSeek` & Parked `Devin Free` (`D-141`, `D-143`, `D-144`)

- **Project:** `darkfactory` (`~/projects/darkfactory`)
- **Profile:** `feature` (`D-103` three-ticket chain: `W2A1-01` → `W2A1-02` → `W2A1-03`, each `<= 4` primary source files)
- **Owner Decisions:**
  - `D-141`: Park `Devin` on Free tier without deleting provider adapters; toggling any provider/seat MUST be a **1-line Lego config toggle** (`"enabled": true|false`) in `fleet-prod.json` that actually updates both `seats` and role routing without code rewrites.
  - `D-143`: Wire paid `OpenCode Go` (`opencode-go/deepseek-v4.1-flash` primary, `opencode-go/deepseek-v4-pro` heavy option; distinct from free `opencode-zen/deepseek-v4.1-flash-free`) into `dfc` (`~/.pi/agent/auth.json` has verified `opencode-go` key; API requires `x-opencode-session` header so Pi MUST NOT receive `--no-session` for `opencode-go/*`). Keep `AGY Gemini 7d` shielded (`teamlead` only).
  - `D-144` (DeepSeek role matrix): `quick` workers, `feature` workers when Codex `< 20%`, Stage `5A` (`spec_critic`), 2nd cross-family `5B` (`critic`) paired with `agy/claude-opus-5.5`, and Stage 3 (`spec_review`). **NEVER** assign DeepSeek to `teamlead`, `arbiter`, or `hardened` (`worker`, `5A`, or `5B`).

---

## SR69 Round 1 Finding Resolution Map

| Finding ID | Resolution in Revised Spec & Plan |
|---|---|
| `W2A1-R1-01` | Removed the `auth.json` key-presence → `100%` fallback completely. Missing, stale, or corrupt `opencode` usage stays **unknown** (never routable). Both paid seats (`pi/deepseek-v4.1-flash`, `pi/deepseek-v4-pro`) bind strictly to the observed live `min(rolling, weekly, monthly)` reading from the trusted `opencode` feed. Tests cover non-100% readings AND key-present-with-no-feed staying unroutable. Live cutover §2 explicitly requires provisioning/syncing a real live `opencode-usage.json` feed (`<= 5m` fresh) and verifying observed headroom rather than a constant `100%`. |
| `W2A1-R1-02` | Extended `Collector.Refresh` (`v3/internal/engine/collector.go`) so when `o.provider == "pi"`, any enrolled paid `opencode-go` seat (`pi/deepseek-v4.1-flash`, `pi/deepseek-v4-pro`) absent from `o.values` has its `subscription:<id>` invalidated to `"0"` (matching `agy` invalidation) **without** clearing unrelated `pi` seats (e.g., `pi/gpt-6.3-astra`). Tests verify valid → stale/corrupt transitions through `Refresh`, `routeWorkerForTask`, and `specreview.SelectSeat`. |
| `W2A1-R1-03` | Standardized on **`opencode`** (already accepted by `v3/cmd/df3/portfolio.go:33-36`) as the sole manifest probe key for `OpenCode Go` (removing the unsupported `opencode-go` manifest key). Added an end-to-end daemon manifest configuration test (`readPolicy` → `quota.opencode` → `Collector.Refresh`) in `v3/cmd/df3/portfolio_test.go` (`W2A1-03`). |
| `W2A1-R1-04` | In `v3/internal/engine/quota.go`, on `t.Profile == book.ProfileHardened` (without referencing any non-existent `e.ExternalSandbox` field), unconditionally exclude `s.Provider == "pi"` (and `s.Family == "deepseek"`) from **`worker`**, **`critic` (`5B`)**, AND **`spec_critic` (`5A`)** (including retries/fallbacks), so local hardened tasks always select launchable seats (`codex` worker + `agy/claude-opus-5.5` 5A/5B). Added full funded hardened dual-review (`worker` + `5B` + `5A` + `newLaunch` with `ExternalSandbox=false`) test. |
| `W2A1-R1-05` | Added conditional seat-level `"roles"` membership in `v3/ops/cutover/fleet-prod.json` & `generate-fleet.sh`: base `role_providers` holds always-enabled baseline seats, while optional seats (`deepseek-v4.1-flash`, `deepseek-v4-pro`, `devin/swe-2.1`) declare `"enabled": true|false` and `"roles": [...]`. Flipping ONE boolean `"enabled"` line cleanly adds/removes the seat from BOTH `seats` and its configured roles, while dangling explicit references in top-level `role_providers` still fail closed. Tested single-flag disable (Flash) and re-enable (Pro/Devin) through `generate-fleet.sh` → YAML → `Engine` dispatch. |
| `W2A1-R1-06` | Aligned launch contract with `v3/internal/runtime/persist.go:295-328` (`piPersistentTarget` sets `--persistent` ONLY for `openai/gpt-6.3-astra`): paid `opencode-go` workers launch via confined `pi-runner --sandbox bwrap-rw` **without** `--persistent` and **without** `--no-session`. Tests verify paid sessions omit both `--persistent` and `--no-session`. |
| `W2A1-R1-07` | In `ops/bin/pi-runner`, derive `TARGET_PROVIDER="${MODEL%%/*}"` immediately after `MODEL` normalization (BEFORE any `build_pi_cmd()` call, including non-`bwrap` direct/dry-run paths under `set -u`). Added direct and read-only (`bwrap-ro`) dry-run tests for both `opencode-go/deepseek-v4.1-flash` and `openai/gpt-6.3-astra`. |
| `W2A1-R1-08` | In `v3/internal/runtime/cli.go` (`case "pi":`), local non-read-only `pi` workers (BOTH `feature` AND `quick`!) MUST launch via confined `pi-runner --sandbox bwrap-rw` (non-persistent) when `!cfg.ExternalSandbox` — NEVER falling through to bare `pi` bypassing `pi-runner`, filtered `auth.json`, and confined Git — failing closed with `book.ErrDenied` if `pi-runner` is unavailable. Bare `pi` is permitted ONLY when `cfg.ExternalSandbox == true`. Added confined `quick` launch and missing-`pi-runner` fail-closed tests. |

---

## 1. Ticket Specifications

### Ticket 1: `W2A1-01` — Paid `opencode-go` DeepSeek Seats, Eligibility (`D-144`), Confined `bwrap-rw`/`bwrap-ro` Launch & `x-opencode-session` Safety
- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/internal/runtime/policy.go`
  - `v3/internal/runtime/cli.go`
  - `v3/internal/specreview/sandbox.go`
  - `ops/bin/pi-runner`
  - `v3/internal/runtime/persist_test.go`
  - `v3/internal/runtime/bwrap_linux_test.go`
  - `v3/internal/specreview/specreview_test.go`
- **Requirements:**
  1. **`v3/internal/runtime/policy.go`:**
     - Add `{"pi", "deepseek", "deepseek-v4.1-flash"}` and `{"pi", "deepseek", "deepseek-v4-pro"}` to `pool` (keeping all existing seats including `devin` adapters and `{"pi", "deepseek", "deepseek-v4.1-flash-free"}`).
     - Update `(s Seat) Eligible(role string) bool` (`D-144`):
       - `check`: all valid seats (`true`).
       - `worker`, `critic`, `spec_critic`: paid `opencode-go` DeepSeek seats return `true` (existing `gemini-4-hydrogen` exclusion preserved).
       - `spec_review`: allow paid `opencode-go` DeepSeek seats (`deepseek-v4.1-flash`, `deepseek-v4-pro`); keep free Zen `deepseek-v4.1-flash-free` (`false`) and `gemini-4-hydrogen` (`false`) rejected.
       - `teamlead`, `arbiter`: **reject** `s.Family == "deepseek"` (`false` for all DeepSeek seats per `D-144`, preserving existing `anthropic` / `gemini-4-hydrogen` exclusions).
  2. **`v3/internal/runtime/cli.go` (`R1-06`, `R1-08`):**
     - Update `PiModelSpec(s Seat)`:
       - `deepseek-v4.1-flash-free` → `"opencode-zen/deepseek-v4.1-flash-free"`
       - `deepseek-v4.1-flash` → `"opencode-go/deepseek-v4.1-flash"`
       - `deepseek-v4-pro` → `"opencode-go/deepseek-v4-pro"`
       - default → `s.Family + "/" + s.Model`.
     - Update `case "pi":` in `newLaunch` (`R1-08`):
       - Preserve `if j.Profile == book.ProfileHardened && !cfg.ExternalSandbox { return nil, book.ErrDenied }`.
       - For any non-read-only `pi` worker (`!j.ReadOnly`): when `!cfg.ExternalSandbox`, **ALWAYS** launch via `buildPiPersistentArgv(j, cfg, "", workerEffort, prompt)` (applying `quickEffort = "high"` when `j.Profile == book.ProfileQuick && effort == "xhigh"`), which uses confined `pi-runner --sandbox bwrap-rw` (with filtered `auth.json` and confined Git, **without** `--persistent` for non-Astra seats per `persist.go:295-328`, and failing closed with `book.ErrDenied` if `pi-runner` is unavailable!).
       - Permit direct bare `pi` worker launch **ONLY** when `cfg.ExternalSandbox == true` (keeping `launchMode = CodexModePiPersistent` for `shouldUsePiPersistent(j)` and `CodexModePiRunner` for local non-persistent `quick` `bwrap-rw` workers).
  3. **`ops/bin/pi-runner` (`D-143`, `R1-07`):**
     - Derive `TARGET_PROVIDER="${MODEL%%/*}"` immediately after `MODEL` normalization (BEFORE any call to `build_pi_cmd()`, so direct/dry-run and `bwrap` paths never reference an unbound variable under `set -u`!).
     - In `build_pi_cmd()`, when `PERSISTENT == 0`: if `TARGET_PROVIDER == "opencode-go"`, **omit `--no-session`** (`CMD=("${pi_bin}")`) so Pi creates an ephemeral session inside the sandbox `/tmp/pi-agent` and automatically transmits `x-opencode-session`. Keep `--no-session` for all other non-persistent providers (`openai`, `opencode-zen`, etc.).
  4. **`v3/internal/specreview/sandbox.go`:**
     - Route eligible paid `pi/deepseek/*` seats (`spec.Seat.Provider == "pi" && spec.Seat.Family == "deepseek"`) through `pi-runner --sandbox bwrap-ro` with `--model runtime.PiModelSpec(spec.Seat)` (matching `openai` at lines 540–568: `--thinking high`, `--cwd spec.Repo`, `--sandbox bwrap-ro`, `--interactive`, `--ro-bind-extra spec.StagedTranscript`, optional `--ro-bind-extra spec.StagedPrompt`, optional `--rw-bind-out outDirClean`, `--tools read,grep,find,ls,bash`, `--`, `spec.PromptText`).
     - Also in the controller-`bwrap` `case "pi":` fallback branch (lines 612–622), omit `--no-session` when `strings.HasPrefix(runtime.PiModelSpec(spec.Seat), "opencode-go/")`.
  5. **Tests (`persist_test.go`, `bwrap_linux_test.go`, `specreview_test.go`):**
     - Assert `Valid`, `MatchesRoleEntry`, `PiModelSpec`, and `Eligible` for `deepseek-v4.1-flash`, `deepseek-v4-pro`, and `deepseek-v4.1-flash-free` (`teamlead=false`, `arbiter=false`, `spec_review=true` for paid vs `false` for free).
     - Assert `newLaunch` for paid `pi/deepseek-v4.1-flash`: `critic`/`spec_critic` use `pi-runner --sandbox bwrap-ro`; local `feature` AND local `quick` workers BOTH use `pi-runner --sandbox bwrap-rw` WITHOUT `--persistent` (never bare `pi` when `!ExternalSandbox`); missing `pi-runner` with `!ExternalSandbox` fails closed (`book.ErrDenied`); `ExternalSandbox=true` `quick` uses direct `pi`.
     - Assert `ops/bin/pi-runner` direct (`--dry-run`) AND read-only (`--sandbox bwrap-ro --dry-run`) work cleanly under `set -u` for BOTH `opencode-go/deepseek-v4.1-flash` (omits `--no-session` and `--persistent`) AND `openai/gpt-6.3-astra` (retains `--no-session`), plus real Linux `bwrap` test verifying `auth.json` stages ONLY `opencode-go` and omits `--no-session`.
     - Assert `specreview.BuildSandboxArgv` routes `pi/deepseek/deepseek-v4.1-flash` via `pi-runner --model opencode-go/deepseek-v4.1-flash --sandbox bwrap-ro` while rejecting `deepseek-v4.1-flash-free` (`SANDBOX_SEAT`).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./internal/specreview/...` (plus Linux `-tags=bwrap` gate).

---

### Ticket 2: `W2A1-02` — Fail-Closed `OpenCode Go` Quota Binding, Per-Seat Invalidation & `D-144` Engine Routing
- **Depends on:** `W2A1-01`
- **Allowed Paths (3 primary source files + 2 test files):**
  - `v3/internal/engine/windows.go`
  - `v3/internal/engine/collector.go`
  - `v3/internal/engine/quota.go`
  - `v3/internal/engine/collector_test.go`
  - `v3/internal/engine/quota_test.go`
- **Requirements:**
  1. **`v3/internal/engine/windows.go`:**
     - Add `"opencode-go": {"opencode-go", "opencode"}` to `keys` and handle `provider == "opencode" || provider == "opencode-go"` identically in `usagePercent(raw, provider, now)`, computing `min(rolling, weekly, monthly)` remaining percentage across modern (`usage.{rolling,weekly,monthly}.percent`), legacy (`{rollingUsage,weeklyUsage,monthlyUsage}.usagePercent`), `windows[].usedPercent`, and `quotaPct`.
  2. **`v3/internal/engine/collector.go` (`R1-01`, `R1-02`, `R1-03`):**
     - Define `isOpenCodeGoSeat(s runtime.Seat) bool` matching `s.Provider == "pi" && s.Family == "deepseek" && (s.Model == "deepseek-v4.1-flash" || s.Model == "deepseek-v4-pro")`.
     - Keep `pi/deepseek-v4.1-flash-free` (`piDeepSeekFreeSeatID`) strictly isolated: NEVER inherits generic `pi` or `opencode` quota.
     - In `c.collect(ctx, "pi")`, when `c.Seats` includes any `isOpenCodeGoSeat`:
       - Resolve `opencodePct, opencodeKnown` strictly from a trusted live `opencode` feed (NEVER fabricating `100%` from `auth.json` key presence!):
         1. Explicit per-seat `source.Headers[id]` / `source.Remaining[id]` from `c.Probes["pi"]` (highest precedence).
         2. Else read the `opencode` feed: explicit `c.Probes["opencode"]` (matching `v3/cmd/df3/portfolio.go:33-36`!), else `opencode-usage --json` on `PATH`, else `~/.local/state/darkfactory/opencode-usage.json` (regular non-symlink file, `<= 5m` fresh), parsed via plain integer, `source.Percent`, or `usagePercent(raw, "opencode", time.Now())` (`min(rolling, weekly, monthly)`).
         3. Missing, stale, or corrupt feed stays **unknown** (`opencodeKnown = false`) — even if `~/.pi/agent/auth.json` contains an `opencode-go` key!
       - Do NOT return early from `c.collect(ctx, "pi")` when `pi-usage.json` is absent if `c.Seats` contains `isOpenCodeGoSeat` entries, so `opencode` quota is still collected and emitted for BOTH `pi/deepseek-v4.1-flash` and `pi/deepseek-v4-pro`.
     - **Per-seat invalidation in `Collector.Refresh` (`R1-02`):** When `o.provider == "pi"`, for every enrolled `s` in `c.Seats` where `s.Valid() && isOpenCodeGoSeat(s)`: if `key(s)` is NOT in `o.values` and `x.Signals["subscription:"+id]` exists with `Ref != "0"`, emit `book.Signal{ID: "subscription:"+id, Kind: "subscription", At: x.At, Ref: "0"}` — **without** touching unrelated `pi` seats (such as `pi/gpt-6.3-astra`)! This immediately invalidates stale/corrupt paid DeepSeek quota across BOTH `engine/quota.go` (15m grace) and `specreview/controller.go` (1h window).
  3. **`v3/internal/engine/quota.go` (`D-144`, `R1-04`):**
     - Define `const codexLowQuotaThreshold = 20` and `const piDeepSeekFlashSeatID = "pi/deepseek-v4.1-flash"`.
     - **Hardened profile exclusion (`R1-04`):** When `t.Profile == book.ProfileHardened`, unconditionally exclude `s.Provider == "pi"` (and `s.Family == "deepseek"`) from ALL launchable roles (`worker`, `critic` `5B`, AND `spec_critic` `5A`, including fallback/arbiter expansion!) so local hardened tasks never select a Pi seat that `runtime/cli.go:215` rejects.
     - **Worker routing (`routeWorkerForTask`):** When `t.Preferred == ""` and `t.Profile != book.ProfileHardened`:
       - On `t.Profile == book.ProfileQuick`: prefer `piDeepSeekFlashSeatID` if present in the eligible worker pool.
       - On `t.Profile == book.ProfileFeature`: if `codex/gpt-6.3-astra` remaining quota is `< codexLowQuotaThreshold` (or unknown) AND `q[piDeepSeekFlashSeatID] >= 5` AND `piDeepSeekFlashSeatID` is in the eligible worker pool, prefer `piDeepSeekFlashSeatID`.
     - **Stage `5A` (`spec_critic`) preference (`D-144`):** In `routeReviewWithPreference`, when `role == "spec_critic"` and `t.Profile != book.ProfileHardened` and `piDeepSeekFlashSeatID` is in the eligible `spec_critic` pool, prefer `piDeepSeekFlashSeatID` (still respecting worker/audit/distinct-family exclusions!).
  4. **Tests (`collector_test.go`, `quota_test.go`):**
     - `collector_test.go`: non-100% modern (`rolling=12%, weekly=28%, monthly=40%` → `60%`) and legacy `{rollingUsage,weeklyUsage,monthlyUsage}` readings populating BOTH `pi/deepseek-v4.1-flash` and `pi/deepseek-v4-pro` (without `pi-usage.json`); `auth.json` key present with NO feed remaining unknown & unroutable (`R1-01`); valid → stale/corrupt feed transition through `Collector.Refresh`, `routeWorkerForTask`, and `specreview.SelectSeat` proving immediate invalidation to `"0"` WITHOUT clearing `pi/gpt-6.3-astra` (`R1-02`); `pi/deepseek-v4.1-flash-free` remaining isolated.
     - `quota_test.go`: `quick` worker → DeepSeek Flash; `feature` worker Codex `>= 20%` → Codex vs Codex `< 20%` (e.g. `7%`) → DeepSeek Flash; `5A` → DeepSeek Flash + `5B` → Opus (and DeepSeek worker → Opus `5B`); full funded `hardened` dual review (`worker` + `5B` + `5A` + `runtime.Gateway` launch check with `ExternalSandbox=false`) proving zero Pi/DeepSeek selection and zero launch failure (`R1-04`); `arbiter`/`teamlead` never selecting DeepSeek.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/...`.

---

### Ticket 3: `W2A1-03` — True 1-Line Lego Toggle (`enabled` + Conditional `roles`) in `fleet-prod.json` & `generate-fleet.sh` + Daemon Manifest Integration Test
- **Depends on:** `W2A1-02`
- **Allowed Paths (2 primary config/script files + 3 test files):**
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/ops/cutover/generate-fleet.sh`
  - `v3/cmd/df3/portfolio_test.go`
  - `v3/cmd/df3/cutover_test.go`
  - `v3/internal/engine/quota_test.go`
- **Requirements:**
  1. **`v3/ops/cutover/generate-fleet.sh` (`D-141`, `R1-05`):**
     - Support optional JSON boolean `"enabled"` (default `true`; fail closed on non-boolean) and optional JSON list `"roles"` (validated subset of `{"teamlead", "worker", "spec_critic", "critic", "spec_review", "arbiter"}`; fail closed on unknown role or non-list) on each entry in `seats[]`.
     - Exclude seats with `"enabled": false` from emitted YAML `seats`, `seat_providers`, `seat_families`, and `seat_keys`.
     - Validate explicit top-level `role_providers[role]` against **active enabled** `seat_providers`/`seat_keys` (failing closed on any dangling reference to a disabled or unenrolled seat!).
     - Merge each **enabled** seat's `seat_key` (`provider/model`) into every role listed in its `"roles"` (deduplicated, preserving order) when emitting effective YAML `role_providers`, so flipping a single `"enabled": true|false` boolean cleanly toggles BOTH `seats` AND role routing without editing `role_providers`!
  2. **`v3/ops/cutover/fleet-prod.json` (`D-141`, `D-143`, `D-144`, `R1-05`):**
     - Keep always-enabled baseline seats (`agy/anthropic/claude-opus-5.5`, `agy/google/gemini-4-neon`, `codex/openai/gpt-6.3-astra`) in `seats[]` and base `role_providers`:
       - `"teamlead": ["agy/gemini-4-neon"]`
       - `"worker": ["codex"]`
       - `"spec_critic": ["agy/claude-opus-5.5"]`
       - `"critic": ["agy/claude-opus-5.5"]`
       - `"spec_review": ["agy/claude-opus-5.5", "codex"]`
       - `"arbiter": ["agy/claude-opus-5.5", "codex"]`
     - Declare Lego-toggleable seats with conditional `"roles"` in `seats[]`:
       - `{"provider": "pi", "family": "deepseek", "model": "deepseek-v4.1-flash", "enabled": true, "roles": ["worker", "spec_critic", "critic", "spec_review"]}`
       - `{"provider": "pi", "family": "deepseek", "model": "deepseek-v4-pro", "enabled": false, "roles": ["worker", "critic", "spec_review"]}`
       - `{"provider": "devin", "family": "devin", "model": "swe-2.1", "enabled": false, "roles": ["worker", "critic", "spec_review"]}`
  3. **Tests (`portfolio_test.go`, `cutover_test.go`, `quota_test.go`, `R1-03`, `R1-05`):**
     - **Daemon manifest quota integration test (`R1-03`):** In `portfolio_test.go`, load a YAML manifest with `quota: { opencode: { file: <temp-json> } }` through real `readPolicy` → `Collector{Probes: m.Quota, Seats: ...}.Refresh(...)` and verify non-100% `min(rolling, weekly, monthly)` updates `subscription:pi/deepseek-v4.1-flash` and `subscription:pi/deepseek-v4-pro` in `book.db` (and stale/corrupt file invalidates to `"0"`).
     - **Single-flag Lego toggle tests (`R1-05`):** Prove via real `generate-fleet.sh` → `readPolicy` → `Engine` dispatch that:
       1. Default `fleet-prod.json` emits 4 active seats (`opus`, `neon`, `codex`, `deepseek-v4.1-flash`), omits disabled `v4-pro` and `devin`, and routes `quick` / low-Codex `feature` / `5A` to `deepseek-v4.1-flash`;
       2. Flipping ONLY `"enabled": false` on `deepseek-v4.1-flash` succeeds cleanly and routes `feature` + `5A`/`5B` on `codex <-> Opus`;
       3. Flipping ONLY `"enabled": true` on `deepseek-v4-pro` or `devin/swe-2.1` adds it to both `seats` and its `roles` and makes it routable in `Engine`;
       4. Referencing a disabled seat explicitly in top-level `role_providers` fails closed; non-boolean `"enabled"` or invalid `"roles"` fails closed!
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/... ./internal/engine/... ./internal/specreview/...`.

---

## 2. Cutover, Live Feed Provisioning & Canary Verification (`D-116`, `D-118`, `R1-01`)

1. All 3 tickets (`W2A1-01` → `W2A1-02` → `W2A1-03`) earn native controller `book.Proof`s, followed by full candidate gates (`make check`, Linux `-tags=bwrap` `0 SKIP`, `dfc hygiene-check` `0 hits`).
2. Promote verified SHA via `ff-only`, build `v3/bin/dfc`, install `ops/bin/pi-runner` + `dfc`, restart `df3-*`, verify `4/4` `/proc/<MainPID>/exe` match, and push `github/main` (`D-116`).
3. **Live Canary & Honest Quota Feed Verification (`D-118`, `R1-01`):**
   - Run live read-only `bwrap-ro` canary: `~/.agents/bin/pi-runner --model opencode-go/deepseek-v4.1-flash --sandbox bwrap-ro --cwd ~/projects/darkfactory -- "Reply OK"` (confirming `HTTP 200` with `x-opencode-session`, zero `--no-session`, filtered `auth.json`).
   - Provision/sync the live `opencode-usage.json` feed (`<= 5m` fresh `usage.{rolling,weekly,monthly}` from `cloud-hub` / `opencode-usage`) into `~/.local/state/darkfactory/opencode-usage.json` and verify `book.db` `subscription:pi/deepseek-v4.1-flash` matches the observed `min(rolling, weekly, monthly)` reading (NEVER claiming live routing before the live feed is flowing; if the host feed sync from `cloud-hub` is still pending, label `OpenCode Go` routing `[AWAITING_LIVE_OPENCODE_USAGE_FEED]` while `codex <-> Opus` remains healthy!).
   - Proceed immediately to **Wave A-2** (`Skills in dfc/bwrap-ro + Cap 3 spec-review + ops/herdr 0.1.21`).
