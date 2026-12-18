# Wave 2-A0 Specification: Provider Expansion (`agy/claude-opus-5.5` + OpenCode Zen `pi/deepseek-v4.1-flash-free`) & Seat-Level Reserve Routing

Status: active (Stage 1 Grilling `Q6 A` approved by Owner on `2026-12-18`; follows Owner `D-139` allowing `Claude Opus 5.5` as critic or worker, Owner `2026-12-18 07:18 UTC` directive retiring `Devin`, and Owner `2026-12-18 08:22 UTC` directive to wire free OpenCode Zen `DeepSeek`; revised post-`SR41` closing `W2A0-R1-01..08`).

## 1. Objective & Verified Runtime Facts

After retiring `Devin` from active fleet pools, `dfc` had only 2 active model families (`openai` and `google`), leaving narrow `D-137` audits (where `openai` is excluded) without a 3rd independent family. Live probes on `cloud-worker` (`2026-12-18`) confirmed:
1. **`agy` CLI supports `Claude Opus 5.5` live today**, using hyphenated CLI model name `claude-opus-5-5` with `--effort` in `{low, medium, high}` (`agy --model claude-opus-5-5 --effort low --no-server -p "Reply OK"` returned `OK`; `--model claude-opus-5.5` fails with `invalid model selection`, and `agy models` lists only `claude-opus-5-5-{low,medium,high}`, no `xhigh`). Live `agy usage --json` reports two independent quota groups: `"Gemini Models"` (Google seats) and `"Claude and GPT models"` (Anthropic `agy/claude-opus-5.5` seat).
2. **OpenCode Zen (`https://opencode.ai/zen/v1/models`) exposes `$0` `deepseek-v4.1-flash-free`** (`ctx=200000`, `out=32000`, `https://opencode.ai/inference/openai/v1`, canonical `deepseek/deepseek-v4.1-flash-1214`), which requires OpenCode Zen credentials/auth (unauthenticated probes fail with HTTP `429 FreeUsageLimitError`). No `opencode-zen` provider credentials are configured on `cloud-worker` yet, so `pi/deepseek-v4.1-flash-free` MUST remain **fail-closed / unavailable** (zero verified quota, zero paid `opencode-go` fallback) until OpenCode Zen credentials are provisioned (`[CODE ONLY — AWAITING OPENCODE ZEN CREDENTIALS]`).

Therefore, `W2-A0` wires both seats across 3 serialized, `D-103`-compliant tickets with strict primary-vs-reserve isolation and per-seat quota isolation:
- **Routine primary slots stay strictly `codex/gpt-6.3-astra` and `agy/gemini-4-neon`** (`worker`, `critic`, `spec_review`, `teamlead` match exact seat keys `agy/gemini-4-neon`, NOT all `agy` seats!).
- **`agy/anthropic/claude-opus-5.5`** is wired as an operational **3rd-family reserve** in `arbiter` (activated automatically on `D-137` offensive audits or primary critic `429`/outage, with independent `"Claude and GPT models"` quota tracking) and allowed as an explicit opt-in `worker` per `D-139`.
- **`pi/deepseek/deepseek-v4.1-flash-free`** is wired as a **4th-family reserve** in `arbiter` (code + argv + fail-closed per-seat quota; unavailable until explicit OpenCode Zen credentials + per-seat quota feed are configured — never falls back to paid `opencode-go`).
- Both legacy `devin` seats are removed from `v3/ops/cutover/fleet-prod.json`.

## 2. Ticket Contracts

### `W2-A0-01` · Runtime & Stage 3 Seat Catalog, Scoped `D-139` AGY Opus Worker Eligibility, and `agy`/`pi` CLI Mapping (`W2A0-R1-06`, `W2A0-R1-07`, `W2A0-R1-08`)
- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/internal/runtime/policy.go`
  - `v3/internal/runtime/persist.go`
  - `v3/internal/runtime/cli.go`
  - `v3/internal/specreview/sandbox.go`
  - `v3/internal/runtime/persist_test.go`
  - `v3/internal/specreview/specreview_test.go`
  - `v3/internal/engine/enqueue_test.go`
- **Requirements:**
  1. **`v3/internal/runtime/policy.go` (`W2A0-R1-08`):**
     - Add `{"agy", "anthropic", "claude-opus-5.5"}` and `{"pi", "deepseek", "deepseek-v4.1-flash-free"}` to `pool`.
     - Narrow `D-139` worker permission strictly to the intended AGY seat: in `Seat.Eligible("worker")`, allow `s.Provider == "agy" && s.Family == "anthropic" && s.Model == "claude-opus-5.5"` alongside existing non-anthropic non-hydrogen seats; keep `devin/anthropic/claude-opus-5.5`, `pi/anthropic/claude-opus-5.5`, and `gemini-4-hydrogen` **ineligible** for `worker`, and keep `teamlead` unchanged (`s.Family != "anthropic" && s.Model != "gemini-4-hydrogen"`).
     - Update `v3/internal/engine/enqueue_test.go`: enroll `{Provider: "agy", Family: "anthropic", Model: "claude-opus-5.5"}` in the positive enqueue fixture, add a positive case accepting `preferred_model: "agy/claude-opus-5.5"`, and **retain** the negative `PLAN_MODEL` cases for `devin/claude-opus-5.5` and `agy/gemini-4-hydrogen`.
  2. **`v3/internal/runtime/persist.go` (`W2A0-R1-06`):**
     - Export `AgyCLIModel(model string) string` (`"claude-opus-5.5"` -> `"claude-opus-5-5"`, else unchanged) and `AgyCLIEffort(model, effort string) string` (for `"claude-opus-5.5"`, clamps `"xhigh"` and `"persistent"` -> `"high"`, leaving `"low"`, `"medium"`, `"high"` unchanged; else unchanged). Wire both into `buildAgyInteractiveArgv` and `buildAgyHeadlessPersistArgv`.
     - Wire `PiModelSpec(j.Seat)` into `buildPiCodexArgv` (`persist.go:399-434`, used for read-only `bwrap-ro` Pi critics/arbiters!) AND into the non-Astra fallback branch of `piPersistentTarget` (`persist.go:299`), preserving `"openai/gpt-6.3-astra-persistent"` unchanged.
  3. **`v3/internal/runtime/cli.go` (`W2A0-R1-06`):**
     - Export `PiModelSpec(s Seat) string`: returns `"opencode-zen/deepseek-v4.1-flash-free"` when `s.Family == "deepseek" && s.Model == "deepseek-v4.1-flash-free"`, else `s.Family + "/" + s.Model`. Wire into `case "pi":`.
  4. **`v3/internal/specreview/sandbox.go` (`W2A0-R1-07`):**
     - In `BuildSandboxArgv`: use `runtime.AgyCLIModel(spec.Seat.Model)` and `runtime.AgyCLIEffort(spec.Seat.Model, "high")` in `case "agy":`, and `runtime.PiModelSpec(spec.Seat)` in `case "pi":`. Scope of `pi` Stage 3 in `W2-A0` is strictly argv construction; `mountCLIAuthRO` is unchanged (no Pi auth staging until OpenCode Zen credentials are provisioned in a future activation step).
  5. **Unit Tests (`persist_test.go`, `specreview_test.go`, `enqueue_test.go`):**
     - Test `agy/anthropic/claude-opus-5.5` eligibility (worker/critic/spec_review = true; teamlead = false; `devin/claude-opus-5.5` worker = false), `AgyCLIModel`/`AgyCLIEffort`, `buildAgyInteractiveArgv`, `buildAgyHeadlessPersistArgv`, and `specreview.BuildSandboxArgv`.
     - Test `pi/deepseek/deepseek-v4.1-flash-free` eligibility, `PiModelSpec`, `newLaunch` with configured `pi-runner` + `--sandbox bwrap-ro` verifying exact `--model opencode-zen/deepseek-v4.1-flash-free`, preservation of `openai/gpt-6.3-astra-persistent` alias, and `specreview.BuildSandboxArgv` (`case "pi":`).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./internal/specreview/... ./internal/engine/...`.

### `W2-A0-02` · Seat-Level Reserve Routing & Per-Seat `agy`/`pi` Quota Isolation (`W2A0-R1-04`, `W2A0-R1-05`)
- **Depends on:** `W2-A0-01`
- **Allowed Paths (3 primary source files + 3 test files):**
  - `v3/internal/engine/engine.go`
  - `v3/internal/engine/collector.go`
  - `v3/internal/specreview/controller.go`
  - `v3/internal/engine/quota_test.go`
  - `v3/internal/engine/collector_test.go`
  - `v3/internal/specreview/specreview_test.go`
- **Requirements:**
  1. **Seat-Level `RoleProviders` Matching (`engine.go`, `specreview/controller.go`, `W2A0-R1-04`):**
     - Support both bare provider names (e.g. `"codex"`) AND exact seat keys (`"<provider>/<model>"`, e.g. `"agy/gemini-4-neon"`, `"agy/claude-opus-5.5"`, `"pi/deepseek-v4.1-flash-free"`) in `RoleProviders` via a shared helper `matchesRoleEntry(s runtime.Seat, entry string) bool` (`s.Provider == entry || s.Provider+"/"+s.Model == entry`).
     - Update `engine.go` (`validatePolicy` and `pool`) so `critic: ["codex", "agy/gemini-4-neon"]` restricts routine `5A`/`5B` strictly to `codex/gpt-6.3-astra` and `agy/gemini-4-neon` (NEVER consuming `agy/claude-opus-5.5` or `pi/deepseek-v4.1-flash-free` during healthy routine runs!), while `arbiter: ["agy/claude-opus-5.5", "pi/deepseek-v4.1-flash-free", "codex", "agy/gemini-4-neon"]` activates reserves strictly on `D-137` audits (via existing `criticPoolForTask`) or primary critic outage/rate-limit fallback.
     - Update `specreview/controller.go` (`SelectSeat`) to use the same `matchesRoleEntry` helper for `roleProviders["spec_review"]`, and when `securityAudit == true` OR no primary `spec_review` candidate has eligible quota, fall back cleanly to `roleProviders["arbiter"]` (still enforcing `AuthorFamilies` and `D-137` OpenAI exclusion, and failing closed with `QUOTA_EMPTY` / no eligible seat if none have verified quota).
  2. **Per-Seat Quota Isolation (`collector.go`, `W2A0-R1-05`):**
     - Replace single-group `agyQuota(raw)` with `agyGroupQuotas(raw []byte) map[string]int` parsing `"Gemini Models"` -> key `"google"` and `"Claude and GPT models"` -> key `"anthropic"` independently (each taking the minimum `floor(100 * remaining_fraction)` over its own buckets; any bucket with nil/`<0`/`>1` remaining invalidates that group fail-closed).
     - In `Collector.collect` for `provider == "agy"`: map each `agy` seat strictly to its family's group (`agyGroups[s.Family]`) unless overridden by explicit `source.Remaining[id]` or `source.Headers[id]`. If a family's group is absent or invalid, omit that seat from `out` (NEVER broadcast Gemini quota to Opus or Opus quota to Gemini!).
     - In `Collector.collect` for `provider == "pi"`: for `id == "pi/deepseek-v4.1-flash-free"` (OpenCode Zen reserve), NEVER inherit generic `pct` from a provider-level `pi` probe — require an explicit per-seat entry in `source.Remaining[id]` or `source.Headers[id]`, else omit it from `out` (fail-closed unavailable without verified Zen capacity!).
  3. **Unit Tests (`quota_test.go`, `collector_test.go`, `specreview_test.go`):**
     - `quota_test.go`: test the exact 4-seat production topology across (a) healthy routine dual review (`Neon` worker -> `Astra` 5A/5B, `Opus`/`Zen` untouched; `Astra` worker -> `Neon` 5A/5B, `Opus`/`Zen` untouched), (b) `D-137` offensive audit (`openai` excluded, `Neon` worker -> `Opus` 5A + `Zen` 5B when verified, or `Opus` when Zen unverified), (c) primary critic outage (`Astra` exhausted -> fallback to `Opus` from `arbiter`), and (d) all non-worker reserves exhausted/unverified -> explicit `errQuota` fail-closed.
     - `collector_test.go`: test divergent AGY groups (`Gemini Models: 19%`, `Claude and GPT models: 68%`), missing `Claude and GPT models` group (Opus omitted fail-closed while Gemini populated), missing `Gemini Models` group (Gemini omitted fail-closed while Opus populated), stale/malformed probe, and generic `pi` percent NOT leaking into `pi/deepseek-v4.1-flash-free` (while explicit per-seat `Remaining["pi/deepseek-v4.1-flash-free"]` succeeds).
     - `specreview_test.go`: test `SelectSeat` with seat-key `spec_review: ["codex", "agy/gemini-4-neon"]` + `arbiter: ["agy/claude-opus-5.5", ...]`: routine Google-authored spec picks `codex/gpt-6.3-astra` (not Opus), `D-137` audit with Google author falls back to `agy/claude-opus-5.5`, and exhausted/missing reserve quota fails closed.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/... ./internal/specreview/...`.

### `W2-A0-03` · Fleet Config & Generator Seat-Key Support (`W2A0-R1-02`, `W2A0-R1-04`)
- **Depends on:** `W2-A0-02`
- **Allowed Paths (2 primary files + 2 test files):**
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/ops/cutover/generate-fleet.sh`
  - `v3/cmd/df3/portfolio_test.go`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements:**
  1. **`v3/ops/cutover/generate-fleet.sh`:**
     - Extend `role_providers` validation (`generate-fleet.sh:220-226`) to accept either an enrolled provider (`p in seat_providers`) OR an exact enrolled seat key (`p in seat_keys`, where `seat_keys = {f"{prov}/{model}"}`). Reject unknown provider/seat keys fail-closed.
  2. **`v3/ops/cutover/fleet-prod.json`:**
     - Replace both legacy `devin` entries in `seats` with `{"provider": "agy", "family": "anthropic", "model": "claude-opus-5.5"}` and `{"provider": "pi", "family": "deepseek", "model": "deepseek-v4.1-flash-free"}`.
     - Set `role_providers`:
       - `teamlead: ["agy/gemini-4-neon"]`
       - `worker: ["codex", "agy/gemini-4-neon"]`
       - `critic: ["codex", "agy/gemini-4-neon"]`
       - `spec_review: ["codex", "agy/gemini-4-neon"]`
       - `arbiter: ["agy/claude-opus-5.5", "pi/deepseek-v4.1-flash-free", "codex", "agy/gemini-4-neon"]`
  3. **Unit Tests (`portfolio_test.go`, `cutover_test.go` — `W2A0-R1-02`):**
     - `portfolio_test.go`: assert the 4 seats, zero `devin`, exact seat-key `role_providers`, and generated `fleet-prod.yaml` parses cleanly via `readPolicy`.
     - `cutover_test.go`: update lines 302–311 (assert enrolled `agy/anthropic/claude-opus-5.5` seat instead of removed `devin`) and lines 3007–3042 (retain role-provider injection coverage using enrolled seats without injecting removed `devin`), plus test unknown seat-key rejection in `generate-fleet.sh`.
- **Verification (L1):** `bash v3/ops/cutover/generate-fleet.sh --validate-only && cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

## 3. Post-Proof Live Verification (`D-118`) & Push (`D-116`) (`W2A0-R1-03`, `W2A0-R1-07`)
1. Integrate all 3 `book.Proof` commits `ff-only` onto `main`, verify `cd v3 && make check` and `dfc hygiene-check --repo ~/projects/darkfactory --range github/main..HEAD --json` (`0 hits` over the full outgoing range!).
2. Rebuild/install `~/.local/bin/dfc`, regenerate `~/.config/df3/fleet-prod.yaml` via `bash v3/ops/cutover/generate-fleet.sh --input v3/ops/cutover/fleet-prod.json --home "$HOME" --registry ~/.local/state/herdr-core/default/docs.json --resolve-image --use-hc-rpc --ensure-spaces --mkdirs --output ~/.config/df3/fleet-prod.yaml`, restart all 4 `df3-*` daemons, confirm `4/4 active` and `hc-space-doctor` `0 failures`.
3. Verify live operational seats (`3` operational families today: `openai/gpt-6.3-astra`, `google/gemini-4-neon`, `anthropic/claude-opus-5.5`):
   - `agy usage --json` reports both `"Gemini Models"` and `"Claude and GPT models"`,
   - `agy --model claude-opus-5-5 --effort high --no-server -p "Reply OK"` returns `OK`,
   - `dfc spec-review` dry-run confirms routine Google-authored specs route to `codex/gpt-6.3-astra` (not Opus),
   - `pi/deepseek-v4.1-flash-free` remains honestly reported as `[CODE ONLY — AWAITING OPENCODE ZEN CREDENTIALS]` (0 quota / fail-closed, zero paid `opencode-go` fallback) until OpenCode Zen credentials are added and verified via an explicit `pi-runner --model opencode-zen/deepseek-v4.1-flash-free` canary.
4. Push `main` to `github` per `D-116`.
