# Wave 2-A0 Specification: Provider Expansion (`agy/claude-opus-5.5` + OpenCode Zen `pi/deepseek-v4.1-flash-free`) & Seat-Level Reserve Routing

Status: active (Stage 1 Grilling `Q6 A` approved by Owner on `2026-12-18`; follows Owner `D-139` allowing `Claude Opus 5.5` as critic or worker, Owner `2026-12-18 07:18 UTC` directive retiring `Devin`, and Owner `2026-12-18 08:22 UTC` directive to wire free OpenCode Zen `DeepSeek`; revised post-`SR44` closing `W2A0-R1-04`, `W2A0-R1-05`, `W2A0-R1-07`, `W2A0-R2-01`, `W2A0-R2-02`).

## 1. Objective & Verified Runtime Facts

After retiring `Devin` from active fleet pools, `dfc` had only 2 active model families (`openai` and `google`), leaving narrow `D-137` audits (where `openai` is excluded) without a 3rd independent family. Live probes on `cloud-worker` (`2026-12-18`) confirmed:
1. **`agy` CLI supports `Claude Opus 5.5` live today**, using hyphenated CLI model name `claude-opus-5-5` with `--effort` in `{low, medium, high}` (`agy --model claude-opus-5-5 --effort low --no-server -p "Reply OK"` returned `OK`; `--model claude-opus-5.5` fails with `invalid model selection`, and `agy models` lists only `claude-opus-5-5-{low,medium,high}`, no `xhigh`). Live `agy usage --json` reports two independent quota groups: `"Gemini Models"` (Google seats) and `"Claude and GPT models"` (Anthropic `agy/claude-opus-5.5` seat).
2. **OpenCode Zen (`https://opencode.ai/zen/v1/models`) exposes `$0` `deepseek-v4.1-flash-free`** (`ctx=200000`, `out=32000`, `https://opencode.ai/inference/openai/v1`, canonical `deepseek/deepseek-v4.1-flash-1214`), which requires OpenCode Zen credentials/auth (unauthenticated probes fail with HTTP `429 FreeUsageLimitError`). No `opencode-zen` provider credentials are configured on `cloud-worker` yet, and `specreview/sandbox.go` `mountCLIAuthRO` does not stage Pi auth. Therefore:
   - `pi/deepseek-v4.1-flash-free` is excluded from Stage 3 `spec_review` (`Eligible("spec_review") == false`) until sandbox Pi auth staging is implemented, AND
   - In `collector.go`, `pi/deepseek-v4.1-flash-free` requires BOTH an explicit per-seat quota signal AND an explicit readiness gate (`ZenReady`) verifying `opencode-zen` provider registration/credentials (remaining strictly **fail-closed / unavailable** with zero paid `opencode-go` fallback until provisioned: `[CODE ONLY — AWAITING OPENCODE ZEN CREDENTIALS]`).

Therefore, `W2-A0` wires both seats across 3 serialized, `D-103`-compliant tickets with strict primary-vs-reserve isolation, seat-key admission/routing parity, and fail-closed per-seat quota invalidation:
- **Routine primary slots stay strictly `codex/gpt-6.3-astra` and `agy/gemini-4-neon`** (`worker`, `critic`, `spec_review`, `teamlead` match exact seat keys `agy/gemini-4-neon`, NOT all `agy` seats!).
- **`agy/anthropic/claude-opus-5.5`** is wired as an operational **3rd-family reserve** in `arbiter` (activated automatically on `D-137` offensive audits, primary critic `429`/outage, or `DEADLOCK` arbitration, with independent `"Claude and GPT models"` quota tracking) and allowed as an explicit opt-in `worker` per `D-139`.
- **`pi/deepseek/deepseek-v4.1-flash-free`** is wired as a **4th-family reserve** in `arbiter` (code + argv + explicit readiness gate + fail-closed per-seat quota; excluded from Stage 3 `spec_review` until Pi sandbox auth staging exists).
- Both legacy `devin` seats are removed from `v3/ops/cutover/fleet-prod.json`.

## 2. Ticket Contracts

### `W2-A0-01` · Runtime & Stage 3 Seat Catalog, Cross-Package `MatchesRoleEntry`, Scoped `D-139` AGY Opus Worker Eligibility, and `agy`/`pi` CLI Mapping (`W2A0-R1-06`, `W2A0-R1-07`, `W2A0-R1-08`, `W2A0-R2-01`)
- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/internal/runtime/policy.go`
  - `v3/internal/runtime/persist.go`
  - `v3/internal/runtime/cli.go`
  - `v3/internal/specreview/sandbox.go`
  - `v3/internal/runtime/persist_test.go`
  - `v3/internal/specreview/specreview_test.go`
  - `v3/internal/engine/enqueue_test.go`
- **Requirements:**
  1. **`v3/internal/runtime/policy.go` (`W2A0-R1-07`, `W2A0-R1-08`, `W2A0-R2-01`):**
     - Add `{"agy", "anthropic", "claude-opus-5.5"}` and `{"pi", "deepseek", "deepseek-v4.1-flash-free"}` to `pool`.
     - Export shared matcher `MatchesRoleEntry(s Seat, entry string) bool`: returns `s.Provider == entry || (s.Provider+"/"+s.Model) == entry` (used across `engine`, `enqueue`, and `specreview`).
     - Narrow `D-139` worker permission strictly to the intended AGY seat: in `Seat.Eligible("worker")`, allow `s.Provider == "agy" && s.Family == "anthropic" && s.Model == "claude-opus-5.5"` alongside existing non-anthropic non-hydrogen seats; keep `devin/anthropic/claude-opus-5.5`, `pi/anthropic/claude-opus-5.5`, and `gemini-4-hydrogen` **ineligible** for `worker`, and keep `teamlead` unchanged (`s.Family != "anthropic" && s.Model != "gemini-4-hydrogen"`).
     - Exclude `pi/deepseek/deepseek-v4.1-flash-free` from `spec_review` (`Seat.Eligible("spec_review") == false` when `s.Provider == "pi" && s.Family == "deepseek"`) until Pi sandbox auth staging exists (`W2A0-R1-07`). Keep `critic`, `spec_critic`, and `arbiter` eligible for it.
     - Update `v3/internal/engine/enqueue_test.go`: enroll `{Provider: "agy", Family: "anthropic", Model: "claude-opus-5.5"}` in the positive enqueue fixture, add a positive case accepting `preferred_model: "agy/claude-opus-5.5"`, and **retain** the negative `PLAN_MODEL` cases for `devin/claude-opus-5.5` and `agy/gemini-4-hydrogen`.
  2. **`v3/internal/runtime/persist.go` (`W2A0-R1-06`):**
     - Export `AgyCLIModel(model string) string` (`"claude-opus-5.5"` -> `"claude-opus-5-5"`, else unchanged) and `AgyCLIEffort(model, effort string) string` (for `"claude-opus-5.5"`, clamps `"xhigh"` and `"persistent"` -> `"high"`, leaving `"low"`, `"medium"`, `"high"` unchanged; else unchanged). Wire both into `buildAgyInteractiveArgv` and `buildAgyHeadlessPersistArgv`.
     - Wire `PiModelSpec(j.Seat)` into `buildPiCodexArgv` (`persist.go:399-434`) AND into the non-Astra fallback branch of `piPersistentTarget` (`persist.go:299`), preserving `"openai/gpt-6.3-astra-persistent"` unchanged.
  3. **`v3/internal/runtime/cli.go` (`W2A0-R1-06`):**
     - Export `PiModelSpec(s Seat) string`: returns `"opencode-zen/deepseek-v4.1-flash-free"` when `s.Family == "deepseek" && s.Model == "deepseek-v4.1-flash-free"`, else `s.Family + "/" + s.Model`. Wire into `case "pi":`.
  4. **`v3/internal/specreview/sandbox.go` (`W2A0-R1-07`):**
     - In `BuildSandboxArgv`: use `runtime.AgyCLIModel(spec.Seat.Model)` and `runtime.AgyCLIEffort(spec.Seat.Model, "high")` in `case "agy":`, and `runtime.PiModelSpec(spec.Seat)` in `case "pi":`. `mountCLIAuthRO` stays unchanged (and `BuildSandboxArgv` naturally rejects `pi/deepseek-v4.1-flash-free` via `!spec.Seat.Eligible("spec_review")`!).
  5. **Unit Tests (`persist_test.go`, `specreview_test.go`, `enqueue_test.go`):**
     - Test `MatchesRoleEntry`, `agy/anthropic/claude-opus-5.5` eligibility (worker/critic/spec_critic/arbiter/spec_review = true; teamlead = false; `devin/claude-opus-5.5` & `pi/claude-opus-5.5` worker = false), `pi/deepseek-v4.1-flash-free` eligibility (critic/spec_critic/arbiter = true; `spec_review` = false), `AgyCLIModel`/`AgyCLIEffort`, `buildAgyInteractiveArgv`, `buildAgyHeadlessPersistArgv`, `PiModelSpec`, `newLaunch` with configured `pi-runner` + `--sandbox bwrap-ro` verifying `--model opencode-zen/deepseek-v4.1-flash-free` and Astra persistent alias preservation, and `specreview.BuildSandboxArgv` (`agy/claude-opus-5.5` -> `claude-opus-5-5` and `pi/deepseek-v4.1-flash-free` rejected with `SANDBOX_SEAT`).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./internal/specreview/... ./internal/engine/...`.

### `W2-A0-02` · Seat-Level Admission & Reserve Routing, Quota Invalidation & Zen Readiness Gate (`W2A0-R1-04`, `W2A0-R1-05`, `W2A0-R1-07`, `W2A0-R2-01`, `W2A0-R2-02`)
- **Depends on:** `W2-A0-01`
- **Allowed Paths (4 primary source files + 5 test files):**
  - `v3/internal/engine/engine.go`
  - `v3/internal/engine/enqueue.go`
  - `v3/internal/engine/collector.go`
  - `v3/internal/specreview/controller.go`
  - `v3/internal/engine/quota_test.go`
  - `v3/internal/engine/collector_test.go`
  - `v3/internal/engine/enqueue_test.go`
  - `v3/internal/engine/portfolio_test.go`
  - `v3/internal/specreview/specreview_test.go`
- **Requirements:**
  1. **Seat-Level Admission & Routing (`engine.go`, `enqueue.go`, `specreview/controller.go`, `W2A0-R1-04`, `W2A0-R2-01`):**
     - Wire `runtime.MatchesRoleEntry` into `engine.go` (`validatePolicy`, `pool`), `enqueue.go` (`workerEligibleSeats` at lines 228, 606–615, 700–710), and `specreview/controller.go` (`SelectSeat`).
     - In `engine.go` / `quota.go`: `critic: ["codex", "agy/gemini-4-neon"]` restricts routine `5A`/`5B` strictly to `codex/gpt-6.3-astra` and `agy/gemini-4-neon` (NEVER consuming `agy/claude-opus-5.5` or `pi/deepseek-v4.1-flash-free` during healthy routine runs!). Reserve seats in `arbiter` activate strictly for: (1) `D-137` offensive audits (via `criticPoolForTask`, where `engine.go` selects `5B` first and `5A` second — yielding the unordered independent pair `{anthropic, deepseek}` i.e. `5B=Opus`, `5A=Zen` when both are ready, or `Opus` when Zen is unready), (2) primary critic outage/rate-limit fallback, and (3) `DEADLOCK` arbitration (selecting an independent arbiter seat excluding worker and conflicting critic families, failing closed with `errQuota` if no 3rd eligible family has quota).
     - In `specreview/controller.go` (`SelectSeat`): match `roleProviders["spec_review"]` via `runtime.MatchesRoleEntry`, and when `securityAudit == true` OR no primary `spec_review` candidate has eligible quota, fall back cleanly to `roleProviders["arbiter"]` (filtering by `s.Eligible("spec_review")` so Zen is excluded until Stage 3 Pi auth staging exists, enforcing `AuthorFamilies` and `D-137` OpenAI exclusion, and failing closed when no eligible seat has quota).
  2. **Per-Seat Quota Isolation, Stale-Signal Invalidation & Zen Readiness Gate (`collector.go`, `W2A0-R1-05`, `W2A0-R1-07`, `W2A0-R2-02`):**
     - Replace single-group `agyQuota(raw)` with `agyGroupQuotas(raw []byte) map[string]int` parsing `"Gemini Models"` -> `"google"` and `"Claude and GPT models"` -> `"anthropic"` independently (each taking minimum `floor(100 * remaining_fraction)` over its own buckets; nil/`<0`/`>1` invalidates that group fail-closed).
     - In `Collector.collect` for `provider == "agy"`: map each `agy` seat strictly to `agyGroups[s.Family]` (unless explicit `source.Remaining[id]` or `source.Headers[id]` is present); NEVER fall back to bare provider-level `pct` or another family's group!
     - **Explicit Zen Readiness Gate (`W2A0-R1-07`):** Add optional `ZenReady func() bool` on `Collector` (defaulting to checking non-symlink regular `~/.pi/agent/auth.json` — or `<Home>/.pi/agent/auth.json` when configured — for a non-empty `"opencode-zen"` credential object WITHOUT logging or copying any secret values; returns `false` when absent/unparseable). For `id == "pi/deepseek-v4.1-flash-free"`, NEVER inherit generic provider-level `pct`, AND emit a positive quota ONLY when BOTH `ZenReady()` is `true` AND an explicit per-seat `source.Remaining[id]` / `source.Headers[id]` entry exists!
     - **Active Invalidation on Missing/Malformed/Stale Signals (`W2A0-R1-05`):** In `Collector.Refresh`, for every enrolled seat `s` in `c.Seats` whose `id = key(s)` is **missing** from the freshly collected map `got`, check existing `s.Signals["subscription:"+id]` in Book: if an existing signal has `Remaining > 0` (meaning prior positive quota would otherwise be reused for 15m by `quota.go` or 1h by `specreview/controller.go`), write a fail-closed invalidation signal `Remaining: 0` (preserving any existing active rate-limit signal whose `Remaining == 0` and `Until > now` untouched so per-seat rate-limit cooldown precedence is 100% preserved!).
  3. **Unit Tests (`quota_test.go`, `collector_test.go`, `enqueue_test.go`, `portfolio_test.go`, `specreview_test.go`):**
     - `enqueue_test.go`: with `worker: ["codex", "agy/gemini-4-neon"]`, verify `agy/gemini-4-neon` is accepted, `agy/claude-opus-5.5` is rejected (`PLAN_MODEL`), and when `worker` explicitly includes `"agy/claude-opus-5.5"`, `agy/claude-opus-5.5` is accepted through admission and dispatch!
     - `portfolio_test.go`: update `TestProviderRefresh` (`portfolio_test.go:97-140`) to supply AGY group JSON (`"Gemini Models"`) or per-seat `Remaining["agy/gemini-4-neon"]: 42` instead of bare `42`, preserving stale-source and cooldown coverage!
     - `quota_test.go`: test exact 4-seat topology for (a) healthy routine dual review (`Astra <-> Neon`, `Opus`/`Zen` untouched), (b) `D-137` audit (`Neon` worker -> unordered independent `{Opus, Zen}` pair with `5B=Opus, 5A=Zen` when Zen ready, or `Opus` when Zen unready), (c) primary critic outage -> `Opus` fallback, (d) `DEADLOCK` arbitration with 3rd family (`Opus`) and fail-closed `errQuota` when no 3rd family available, and (e) invalidated quota signal -> immediate `errQuota`.
     - `collector_test.go`: test divergent AGY groups (`Gemini Models: 19%`, `Claude and GPT models: 68%`), positive `Refresh` followed by missing/malformed/stale `Refresh` invalidating `Remaining` to `0` (verified end-to-end through `engine` and `specreview` routing!) while preserving active per-seat rate-limit `Until`, AND positive per-seat Zen quota with `ZenReady() == false` staying invalidated/`0` vs `ZenReady() == true` succeeding.
     - `specreview_test.go`: test seat-key `spec_review: ["codex", "agy/gemini-4-neon"]` + `arbiter` fallback (`D-137` audit picks `Opus`, Zen never selected for Stage 3 even with positive quota, invalidated quota fails closed).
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
   - `pi/deepseek-v4.1-flash-free` remains honestly reported as `[CODE ONLY — AWAITING OPENCODE ZEN CREDENTIALS]` (fail-closed `ZenReady() == false`, zero paid `opencode-go` fallback, excluded from Stage 3) until OpenCode Zen credentials are added and verified via an explicit free-model `pi-runner --model opencode-zen/deepseek-v4.1-flash-free` canary.
4. Push `main` to `github` per `D-116`.
