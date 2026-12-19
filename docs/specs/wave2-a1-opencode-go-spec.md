# Spec: Wave A-1 (`W2A1`) — Lego Wiring of Paid `OpenCode Go DeepSeek` & Parked `Devin Free` (`D-141`, `D-143`, `D-144`)

- **Project:** `darkfactory` (`~/projects/darkfactory`)
- **Profile:** `feature` (`D-103` three-ticket chain: `W2A1-01` → `W2A1-02` → `W2A1-03`, each `<= 4` primary source files)
- **Owner Decisions:**
  - `D-141`: Park `Devin` on Free tier without deleting provider adapters; toggling any provider/seat MUST be a 1-line Lego config toggle (`"enabled": true|false`) in `fleet-prod.json`.
  - `D-143`: Wire paid `OpenCode Go` (`opencode-go/deepseek-v4.1-flash` primary, `opencode-go/deepseek-v4-pro` heavy option; distinct from free `opencode-zen/deepseek-v4.1-flash-free`) into `dfc` (`~/.pi/agent/auth.json` already has `opencode-go` API key verified live `HTTP 200`; API requires `x-opencode-session` header so Pi MUST NOT receive `--no-session` for `opencode-go/*`). Keep `AGY Gemini 7d` shielded (`teamlead` only).
  - `D-144` (DeepSeek role matrix): `quick` workers, `feature` workers when Codex `< 20%`, Stage `5A` (`spec_critic`), 2nd cross-family `5B` (`critic`) paired with `agy/claude-opus-5.5`, and Stage 3 (`spec_review`). **NEVER** assign DeepSeek to `teamlead`, `arbiter`, or `hardened` security `5B`.

---

## 1. Ticket Specifications

### Ticket 1: `W2A1-01` — Paid `opencode-go` DeepSeek Seats, Eligibility (`D-144`), `x-opencode-session` Safety & Stage 3 `bwrap-ro`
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
     - Add `{"pi", "deepseek", "deepseek-v4.1-flash"}` and `{"pi", "deepseek", "deepseek-v4-pro"}` to `pool` while preserving all existing seats (including `devin` adapters and `{"pi", "deepseek", "deepseek-v4.1-flash-free"}`).
     - Update `(s Seat) Eligible(role string) bool` to enforce `D-144`:
       - `check`: all valid seats (`true`).
       - `worker`: keep existing rule (paid `opencode-go` DeepSeek seats return `true`).
       - `critic`, `spec_critic`: keep existing rule (`s.Model != "gemini-4-hydrogen"`, so paid `opencode-go` DeepSeek seats return `true`).
       - `spec_review`: reject `s.Model == "gemini-4-hydrogen"` AND reject free Zen `s.Provider == "pi" && s.Family == "deepseek" && s.Model == "deepseek-v4.1-flash-free"`, while **allowing** paid `opencode-go` DeepSeek seats (`deepseek-v4.1-flash`, `deepseek-v4-pro`).
       - `teamlead`, `arbiter`: **reject** `s.Family == "deepseek"` (`false` for all DeepSeek seats per `D-144`, alongside existing `anthropic` / `gemini-4-hydrogen` exclusions).
  2. **`v3/internal/runtime/cli.go`:**
     - Update `PiModelSpec(s Seat)` so:
       - `s.Family == "deepseek" && s.Model == "deepseek-v4.1-flash-free"` → `"opencode-zen/deepseek-v4.1-flash-free"`
       - `s.Family == "deepseek" && (s.Model == "deepseek-v4.1-flash" || s.Model == "deepseek-v4-pro")` → `"opencode-go/" + s.Model`
       - default → `s.Family + "/" + s.Model`.
  3. **`ops/bin/pi-runner` (`D-143` `x-opencode-session` safety):**
     - In `build_pi_cmd()`, when `PERSISTENT == 0`: if `TARGET_PROVIDER == "opencode-go"` (i.e. `MODEL` starts with `opencode-go/`), **OMIT `--no-session`** (`CMD=("${pi_bin}")`) so Pi writes an ephemeral session inside the isolated sandbox `/tmp/pi-agent` and automatically transmits the required `x-opencode-session` HTTP header. Keep `--no-session` for all other non-persistent providers (including `openai/*` and `opencode-zen/*`) so existing wrapper contracts remain intact.
  4. **`v3/internal/specreview/sandbox.go`:**
     - Route eligible paid `pi/deepseek/*` seats (`spec.Seat.Provider == "pi" && spec.Seat.Family == "deepseek"`) through `pi-runner --sandbox bwrap-ro` with `--model runtime.PiModelSpec(spec.Seat)` (matching the `openai` `pi-runner` path at lines 540–568: `--thinking high`, `--cwd spec.Repo`, `--sandbox bwrap-ro`, `--interactive`, `--ro-bind-extra spec.StagedTranscript`, optional `--ro-bind-extra spec.StagedPrompt`, optional `--rw-bind-out outDirClean`, `--tools read,grep,find,ls,bash`, `--`, `spec.PromptText`), so `pi-runner` filters ONLY `opencode-go` credentials from `auth.json` (stripping refresh keys), omits `--no-session`, and confines the reviewer inside `bwrap-ro` with zero host `$HOME` exposure.
     - Also in the controller-`bwrap` `case "pi":` fallback branch (lines 612–622), omit `--no-session` whenever `strings.HasPrefix(runtime.PiModelSpec(spec.Seat), "opencode-go/")`.
  5. **Tests (`persist_test.go`, `bwrap_linux_test.go`, `specreview_test.go`):**
     - Assert `Pool` validity, `MatchesRoleEntry`, `PiModelSpec`, and `Eligible` for `deepseek-v4.1-flash`, `deepseek-v4-pro`, and `deepseek-v4.1-flash-free` (including `teamlead=false`, `arbiter=false`, `spec_review=true` for paid `opencode-go` vs `false` for `deepseek-v4.1-flash-free`).
     - Assert `newLaunch` for paid `pi/deepseek-v4.1-flash` (`critic`/`spec_critic` `bwrap-ro`, `feature` `bwrap-rw` + `--persistent`, `quick` direct/non-persistent).
     - Assert `ops/bin/pi-runner` omits `--no-session` for `--model opencode-go/deepseek-v4.1-flash` in `bwrap-ro` (while keeping `--no-session` for `openai/gpt-6.3-astra`), and stages ONLY `opencode-go` from `auth.json` under Linux `bwrap`.
     - Assert `specreview.BuildSandboxArgv` routes `pi/deepseek/deepseek-v4.1-flash` via `pi-runner --model opencode-go/deepseek-v4.1-flash --sandbox bwrap-ro`, while `pi/deepseek/deepseek-v4.1-flash-free` remains rejected with `SANDBOX_SEAT`.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./internal/specreview/...` (plus Linux `-tags=bwrap` gate).

---

### Ticket 2: `W2A1-02` — `OpenCode Go` Quota Binding & `D-144` Engine Routing Matrix
- **Depends on:** `W2A1-01`
- **Allowed Paths (3 primary source files + 2 test files):**
  - `v3/internal/engine/windows.go`
  - `v3/internal/engine/collector.go`
  - `v3/internal/engine/quota.go`
  - `v3/internal/engine/collector_test.go`
  - `v3/internal/engine/quota_test.go`
- **Requirements:**
  1. **`v3/internal/engine/windows.go`:**
     - Add `"opencode-go": {"opencode-go", "opencode"}` to `keys` and treat `provider == "opencode" || provider == "opencode-go"` identically in `usagePercent(raw, provider, now)`, computing `min(rolling, weekly, monthly)` remaining percent across both modern (`usage.{rolling,weekly,monthly}.percent`) and legacy (`{rollingUsage,weeklyUsage,monthlyUsage}.usagePercent`) shapes as well as `windows[].usedPercent` and `quotaPct`.
  2. **`v3/internal/engine/collector.go`:**
     - Define `isOpenCodeGoSeat(s runtime.Seat) bool` matching `s.Provider == "pi" && s.Family == "deepseek" && (s.Model == "deepseek-v4.1-flash" || s.Model == "deepseek-v4-pro")`.
     - Keep `pi/deepseek-v4.1-flash-free` (`piDeepSeekFreeSeatID`) strictly isolated: it MUST NEVER inherit generic `pi` or `opencode-go` quota.
     - When `c.collect(ctx, "pi")` runs and `c.Seats` contains at least one `isOpenCodeGoSeat`, resolve live `OpenCode Go` remaining percentage (`opencodePct, opencodeKnown`) via strict precedence:
       1. Explicit per-seat `source.Headers[id]` or `source.Remaining[id]` from the `pi` probe (highest precedence).
       2. Dedicated `OpenCode Go` feed: `c.Probes["opencode-go"]` (if configured), else `c.Probes["opencode"]` (if configured), else `opencode-usage --json` if found on `PATH`, else `~/.local/state/darkfactory/opencode-usage.json` (regular non-symlink file, `<= 5m` fresh). Parse raw payload via plain integer, `source.Percent`, or `usagePercent(raw, "opencode-go", time.Now())` (`min(rolling, weekly, monthly)`). **Fail-closed:** if an explicit `opencode-go`/`opencode` probe is configured OR `opencode-usage` exists on `PATH` OR `~/.local/state/darkfactory/opencode-usage.json` exists on disk (`os.Lstat` succeeds) and fails/is stale/invalid, DO NOT fall back to `100` — leave `opencodeKnown = false`!
       3. ONLY when NO explicit `opencode-go`/`opencode` probe, NO `opencode-usage` command, and NO `opencode-usage.json` file exist on disk, check `openCodeGoAuthReady()` (verifying `~/.pi/agent/auth.json` is a regular `0600` non-symlink JSON object containing a non-empty string `opencode-go.key` without ever returning or logging the secret value): if ready, report `opencodePct = 100, opencodeKnown = true` (matching `devinAuthReady` fallback pattern; runtime HTTP 429 is already suppressed for 5m via `quota:<seat>=0`).
     - Notice: if `c.Probes["pi"]` is absent/empty (normal on hosts without `pi-usage.json`), `c.collect(ctx, "pi")` MUST STILL collect and emit `out[id]` for enrolled `isOpenCodeGoSeat` entries rather than returning early at line 316!
  3. **`v3/internal/engine/quota.go` (`D-144` routing matrix):**
     - Define `const codexLowQuotaThreshold = 20` and `const piDeepSeekFlashSeatID = "pi/deepseek-v4.1-flash"`.
     - In `routeWorkerForTask(t book.Task, q map[string]int, excluded []string)`:
       - When `t.Profile == book.ProfileHardened`: exclude `s.Family == "deepseek"` (or `s.Provider == "pi"` when `!e.ExternalSandbox`, preserving `cli.go:215` fail-closed hardened boundary).
       - When `t.Preferred == ""`:
         - If `t.Profile == book.ProfileQuick` and `e.hasWorkerSeat(piDeepSeekFlashSeatID)`: prefer `piDeepSeekFlashSeatID` (so `quick` tasks route to DeepSeek Flash by default!).
         - If `t.Profile == book.ProfileFeature` and `e.hasWorkerSeat(piDeepSeekFlashSeatID)`: if Codex (`codex/gpt-6.3-astra`) quota is `< codexLowQuotaThreshold` (or absent) AND `q[piDeepSeekFlashSeatID] >= 5`: prefer `piDeepSeekFlashSeatID` (overflowing `feature` workers from low Codex to DeepSeek Flash!).
     - In `criticPoolForTask(role string, t book.Task, diff string)`:
       - When `role == "critic"` AND `t.Profile == book.ProfileHardened`: filter out any seat with `s.Family == "deepseek"` (`D-144`: NEVER assign DeepSeek to `hardened` security `5B`, even as fallback!).
  4. **Tests (`collector_test.go`, `quota_test.go`):**
     - `collector_test.go`: test modern `usage.{rolling,weekly,monthly}` (`min` window), legacy `{rollingUsage,weeklyUsage,monthlyUsage}` (`min` window), explicit `Probes["opencode-go"]` and `Probes["opencode"]`, `opencode-usage.json` fresh vs stale/corrupt fail-closed (no fallback to 100 when file exists!), `openCodeGoAuthReady()` fallback when no feed/file exists (valid `0600` regular `auth.json` with `opencode-go.key` vs wrong perms `0644` / symlink / missing key), and `pi/deepseek-v4.1-flash-free` remaining completely isolated.
     - `quota_test.go`: test `quick` worker -> `pi/deepseek-v4.1-flash`, `feature` worker with Codex `>= 20%` -> `codex/gpt-6.3-astra`, `feature` worker with Codex `< 20%` (e.g. `7%`) -> `pi/deepseek-v4.1-flash`, `5A` (`spec_critic`) -> `pi/deepseek-v4.1-flash` + `5B` (`critic`) -> `agy/claude-opus-5.5` (and vice versa when DeepSeek is worker: `5B` = Opus!), `hardened` `5B` excluding DeepSeek even when Opus is 0%, and `arbiter`/`teamlead` never selecting DeepSeek.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/...`.

---

### Ticket 3: `W2A1-03` — 1-Line Lego Toggle in `fleet-prod.json` & `generate-fleet.sh` (`D-141`, `D-143`, `D-144`)
- **Depends on:** `W2A1-02`
- **Allowed Paths (2 primary config/script files + 3 test files):**
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/ops/cutover/generate-fleet.sh`
  - `v3/cmd/df3/portfolio_test.go`
  - `v3/cmd/df3/cutover_test.go`
  - `v3/internal/engine/quota_test.go`
- **Requirements:**
  1. **`v3/ops/cutover/generate-fleet.sh` (`D-141` 1-line Lego toggle):**
     - Support optional JSON boolean `"enabled"` on each object in `seats[]` (default `true` when omitted; reject non-boolean values fail-closed).
     - Exclude any seat with `"enabled": false` from emitted YAML `seats`, `seat_providers`, `seat_families`, and `seat_keys`, so flipping `"enabled": false` ↔ `"enabled": true` is a single-line config toggle with zero code edits.
     - Preserve fail-closed validation: `len(active_seat_families) >= 2`, and any `role_providers[role]` entry referencing a disabled/unenrolled seat fails closed!
  2. **`v3/ops/cutover/fleet-prod.json` (`D-141`, `D-143`, `D-144`):**
     - Configure `seats`:
       - `{"provider": "agy", "family": "anthropic", "model": "claude-opus-5.5", "enabled": true}`
       - `{"provider": "agy", "family": "google", "model": "gemini-4-neon", "enabled": true}`
       - `{"provider": "codex", "family": "openai", "model": "gpt-6.3-astra", "enabled": true}`
       - `{"provider": "pi", "family": "deepseek", "model": "deepseek-v4.1-flash", "enabled": true}`
       - `{"provider": "pi", "family": "deepseek", "model": "deepseek-v4-pro", "enabled": false}` *(1-line Lego toggle for heavy reasoning)*
       - `{"provider": "devin", "family": "devin", "model": "swe-2.1", "enabled": false}` *(parked on Devin Free per `D-141`, 1-line Lego toggle)*
     - Configure `role_providers` (keeping `AGY Gemini 7d` shielded to `teamlead` only!):
       - `"teamlead": ["agy/gemini-4-neon"]`
       - `"worker": ["codex", "pi/deepseek-v4.1-flash"]`
       - `"spec_critic": ["pi/deepseek-v4.1-flash", "agy/claude-opus-5.5"]`
       - `"critic": ["agy/claude-opus-5.5", "pi/deepseek-v4.1-flash"]`
       - `"spec_review": ["pi/deepseek-v4.1-flash", "agy/claude-opus-5.5", "codex"]`
       - `"arbiter": ["agy/claude-opus-5.5", "codex"]`
  3. **Tests (`portfolio_test.go`, `cutover_test.go`, `quota_test.go`):**
     - Update fleet assertions to expect the 4 active enabled seats (`agy/claude-opus-5.5`, `agy/gemini-4-neon`, `codex/gpt-6.3-astra`, `pi/deepseek-v4.1-flash`) across 4 independent families, verify disabled seats (`devin/swe-2.1`, `pi/deepseek-v4-pro`) are omitted from generated YAML and fail closed if referenced in `role_providers`, verify non-boolean `"enabled"` fails closed, and verify the live `D-144` routing matrix on the real `fleet-prod.json` (`quick`, `feature` Codex `>= 20%` vs `< 20%`, `hardened` excluding DeepSeek `5B`, `5A`/`5B` cross-family pairs, `spec_review`, `arbiter`, and `AGY Gemini 7d` shield).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/... ./internal/engine/... ./internal/specreview/...`.

---

## 2. Cutover & Live Canary Verification (`D-116`, `D-118`)

1. All 3 tickets (`W2A1-01` → `W2A1-02` → `W2A1-03`) earn native controller `book.Proof`s, followed by full candidate gates (`make check`, Linux `-tags=bwrap` `0 SKIP`, `dfc hygiene-check` `0 hits`).
2. Promote exact verified SHA via `ff-only`, build `v3/bin/dfc`, install `ops/bin/pi-runner` + `dfc`, restart `df3-*` cleanly (verifying `4/4` `/proc/<MainPID>/exe` match and `book.db` shows `subscription:pi/deepseek-v4.1-flash = 100`!).
3. Run a real read-only `bwrap-ro` live canary of `pi-runner --model opencode-go/deepseek-v4.1-flash --sandbox bwrap-ro` (verifying `HTTP 200` with `x-opencode-session` and zero `--no-session`), push `github/main` (`D-116`), and immediately proceed to **Wave A-2** (`Skills in dfc/bwrap-ro + Cap 3 spec-review + ops/herdr 0.1.21`) running on `100%` paid `OpenCode Go DeepSeek` + `Opus`!
