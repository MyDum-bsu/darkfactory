# Wave 2-A0 Specification: Operational 3-Family Fleet (`agy/claude-opus-5.5` Reserve + Seat-Level Routing) & OpenCode Zen Runtime Prep

Status: D13 (`W2A0-R4-01` approved by Owner on `2026-12-18` — ship `W2-A0` as a 3-family verified fleet `Astra` + `Neon` + `AGY Opus` with zero `Devin`, and defer enrolling OpenCode Zen `pi/deepseek/deepseek-v4.1-flash-free` in `fleet-prod.json` to a separate follow-up ticket once OpenCode Zen credentials and a live canary pass; follows Stage 1 Grilling `Q6 A`, `D-139`, `Devin` retirement; revised post-`SR46` closing `W2A0-R4-01` via `D13` and `W2A0-R4-02` in §3).

## 1. Objective & Verified Runtime Facts

After retiring `Devin` from active fleet pools, `dfc` had only 2 active model families (`openai` and `google`), leaving narrow `D-137` audits (where `openai` is excluded) and `DEADLOCK` arbitrations without a 3rd independent family. Live probes on `cloud-worker` (`2026-12-18`) confirmed:
1. **`agy` CLI supports `Claude Opus 5.5` live today**, using hyphenated CLI model name `claude-opus-5-5` with `--effort` in `{low, medium, high}` (`agy --model claude-opus-5-5 --effort low --no-server -p "Reply OK"` returned `OK`; `--model claude-opus-5.5` fails with `invalid model selection`, and `agy models` lists only `claude-opus-5-5-{low,medium,high}`, no `xhigh`). Live `agy usage --json` reports two independent quota groups: `"Gemini Models"` (Google seats) and `"Claude and GPT models"` (Anthropic `agy/claude-opus-5.5` seat).
2. **OpenCode Zen (`https://opencode.ai/zen/v1/models`) exposes `$0` `deepseek-v4.1-flash-free`** (`ctx=200000`, `out=32000`, `https://opencode.ai/inference/openai/v1`, canonical `deepseek/deepseek-v4.1-flash-1214`), which currently returns HTTP `429 FreeUsageLimitError` both unauthenticated and when probed with the existing cancelled `opencode-go` key (`2026-12-18` live check). No active `opencode-zen` credentials exist on `cloud-worker`, `specreview/sandbox.go` `mountCLIAuthRO` does not stage Pi auth, and `v3/internal/runtime/cli.go:201-207` disallows `pi` on `hardened` projects without `ExternalSandbox`.
   - **Owner-Confirmed Scoping Decision (`D13` closing `W2A0-R4-01`; `W2A0-R1-07`, `W2A0-R3-01`, `W2A0-R3-02` closed structurally):** Per trusted Book Decision `D13`, `W2-A0` completes as a **3-family verified fleet release** (`Astra`, `Neon`, `AGY Opus`, zero `Devin`). `pi/deepseek/deepseek-v4.1-flash-free` is added ONLY to the runtime seat catalog & CLI argv mapping (`W2-A0-01`, with `Eligible("spec_review") == false`) and is **NOT enrolled in `v3/ops/cutover/fleet-prod.json` `seats` or `arbiter`** until active OpenCode Zen credentials, project-home `models.json` registration, and a verified free-model `bwrap-ro` canary exist in a separate follow-up ticket (`[CODE ONLY — NOT ENROLLED IN FLEET UNTIL OPENCODE ZEN CREDENTIALS & CANARY]`). Zero risk of unready Zen selection, quota bypass, or hardened Pi launch failure!

Therefore, `W2-A0` transitions the live fleet cleanly to **3 operational, verified independent families** (`openai/gpt-6.3-astra`, `google/gemini-4-neon`, `anthropic/claude-opus-5.5` via `agy`, **zero `devin`**) across 3 serialized, `D-103`-compliant tickets:
- **Routine primary slots stay strictly `codex/gpt-6.3-astra` and `agy/gemini-4-neon`** (`teamlead`, `worker`, `critic`, `spec_review` use exact seat keys `agy/gemini-4-neon`, NOT bare `"agy"`!).
- **`agy/anthropic/claude-opus-5.5`** is wired as the operational **3rd-family reserve** in `arbiter` (works on BOTH `feature` and `hardened`, Stage 3 and Stage 5, `D-137` audits, primary critic outages, and `DEADLOCK` arbitration, with independent `"Claude and GPT models"` quota tracking and stale-signal invalidation) and allowed as an explicit opt-in `worker` per `D-139`.
- Both legacy `devin` seats are removed from `v3/ops/cutover/fleet-prod.json`.

## 2. Ticket Contracts

### `W2-A0-01` · Runtime & Stage 3 Seat Catalog, Cross-Package `MatchesRoleEntry`, Scoped `D-139` AGY Opus Worker Eligibility, and `agy`/`pi` CLI Mapping
- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/internal/runtime/policy.go`
  - `v3/internal/runtime/persist.go`
  - `v3/internal/runtime/cli.go`
  - `v3/internal/specreview/sandbox.go`
  - `v3/internal/runtime/persist_test.go`
  - `v3/internal/specreview/specreview_test.go`
  - `v3/internal/engine/enqueue_test.go`
- **Requirements:**
  1. **`v3/internal/runtime/policy.go`:**
     - Add `{"agy", "anthropic", "claude-opus-5.5"}` and `{"pi", "deepseek", "deepseek-v4.1-flash-free"}` to `pool`.
     - Export shared matcher `MatchesRoleEntry(s Seat, entry string) bool`: returns `s.Provider == entry || (s.Provider+"/"+s.Model) == entry`.
     - Narrow `D-139` worker permission strictly to the intended AGY seat: in `Seat.Eligible("worker")`, allow `s.Provider == "agy" && s.Family == "anthropic" && s.Model == "claude-opus-5.5"` alongside existing non-anthropic non-hydrogen seats; keep `devin/anthropic/claude-opus-5.5`, `pi/anthropic/claude-opus-5.5`, and `gemini-4-hydrogen` **ineligible** for `worker`, and keep `teamlead` unchanged (`s.Family != "anthropic" && s.Model != "gemini-4-hydrogen"`).
     - Exclude `pi/deepseek/deepseek-v4.1-flash-free` from `spec_review` (`Seat.Eligible("spec_review") == false` when `s.Provider == "pi" && s.Family == "deepseek"`) until Pi sandbox auth staging exists.
     - Update `v3/internal/engine/enqueue_test.go`: enroll `{Provider: "agy", Family: "anthropic", Model: "claude-opus-5.5"}` in the positive enqueue fixture, add a positive case accepting `preferred_model: "agy/claude-opus-5.5"`, and **retain** the negative `PLAN_MODEL` cases for `devin/claude-opus-5.5` and `agy/gemini-4-hydrogen`.
  2. **`v3/internal/runtime/persist.go`:**
     - Export `AgyCLIModel(model string) string` (`"claude-opus-5.5"` -> `"claude-opus-5-5"`, else unchanged) and `AgyCLIEffort(model, effort string) string` (for `"claude-opus-5.5"`, clamps `"xhigh"` and `"persistent"` -> `"high"`, leaving `"low"`, `"medium"`, `"high"` unchanged; else unchanged). Wire both into `buildAgyInteractiveArgv` and `buildAgyHeadlessPersistArgv`.
     - Wire `PiModelSpec(j.Seat)` into `buildPiCodexArgv` (`persist.go:399-434`) AND into the non-Astra fallback branch of `piPersistentTarget` (`persist.go:299`), preserving `"openai/gpt-6.3-astra-persistent"` unchanged.
  3. **`v3/internal/runtime/cli.go`:**
     - Export `PiModelSpec(s Seat) string`: returns `"opencode-zen/deepseek-v4.1-flash-free"` when `s.Family == "deepseek" && s.Model == "deepseek-v4.1-flash-free"`, else `s.Family + "/" + s.Model`. Wire into `case "pi":`.
  4. **`v3/internal/specreview/sandbox.go`:**
     - In `BuildSandboxArgv`: use `runtime.AgyCLIModel(spec.Seat.Model)` and `runtime.AgyCLIEffort(spec.Seat.Model, "high")` in `case "agy":`, and `runtime.PiModelSpec(spec.Seat)` in `case "pi":`. `mountCLIAuthRO` stays unchanged (`BuildSandboxArgv` rejects `pi/deepseek-v4.1-flash-free` via `!spec.Seat.Eligible("spec_review")`).
  5. **Unit Tests (`persist_test.go`, `specreview_test.go`, `enqueue_test.go`):**
     - Test `MatchesRoleEntry`, `agy/anthropic/claude-opus-5.5` eligibility (worker/critic/spec_critic/arbiter/spec_review = true; teamlead = false; `devin/claude-opus-5.5` & `pi/claude-opus-5.5` worker = false), `pi/deepseek-v4.1-flash-free` eligibility (`spec_review` = false), `AgyCLIModel`/`AgyCLIEffort`, `buildAgyInteractiveArgv`, `buildAgyHeadlessPersistArgv`, `PiModelSpec`, `newLaunch` with configured `pi-runner` + `--sandbox bwrap-ro` verifying `--model opencode-zen/deepseek-v4.1-flash-free` and Astra persistent alias preservation, and `specreview.BuildSandboxArgv` (`agy/claude-opus-5.5` -> `claude-opus-5-5` and `pi/deepseek-v4.1-flash-free` rejected with `SANDBOX_SEAT`).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./internal/specreview/... ./internal/engine/...`.

### `W2-A0-02` · Seat-Level Admission & Reserve Routing and Per-Seat AGY Quota Isolation with Stale-Signal Invalidation (`W2A0-R1-05`)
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
  1. **Seat-Level Admission & Routing (`engine.go`, `enqueue.go`, `specreview/controller.go`):**
     - Wire `runtime.MatchesRoleEntry` into `engine.go` (`validatePolicy`, `pool`), `enqueue.go` (`workerEligibleSeats` at lines 228, 606–615, 700–710), and `specreview/controller.go` (`SelectSeat`).
     - With production `critic: ["codex", "agy/gemini-4-neon"]` and `arbiter: ["agy/claude-opus-5.5", "codex", "agy/gemini-4-neon"]`:
       - Routine `5A`/`5B` stay strictly on `Astra <-> Neon` (`Opus` untouched during healthy routine runs!).
       - `D-137` offensive audit (`openai` excluded, `Neon` worker): `criticPoolForTask` appends `arbiter` → `Opus` serves `5B` & `5A` (`SharedCriticFamily: true` on 3-family fleet, works identically on BOTH `feature` and `hardened` without hitting Pi's hardened restriction!).
       - Primary critic outage (`Astra` or `Neon` exhausted): `routeReviewForTask` falls back to `arbiter` → `Opus`.
       - `DEADLOCK` arbitration: selects `Opus` (independent 3rd family) when available, failing closed with `errQuota` when no eligible 3rd family has quota.
     - In `specreview/controller.go` (`SelectSeat`): match `roleProviders["spec_review"]` via `runtime.MatchesRoleEntry`, and when `securityAudit == true` OR no primary `spec_review` candidate has eligible quota, fall back cleanly to `roleProviders["arbiter"]` (enforcing `s.Eligible("spec_review")`, `AuthorFamilies`, and `D-137` OpenAI exclusion, failing closed when no eligible seat has quota).
  2. **Per-Seat AGY Quota Isolation & Scoped `subscription:<id>` Invalidation (`collector.go`, `W2A0-R1-05`):**
     - Replace single-group `agyQuota(raw)` with `agyGroupQuotas(raw []byte) map[string]int` parsing `"Gemini Models"` -> `"google"` and `"Claude and GPT models"` -> `"anthropic"` independently (each taking minimum `floor(100 * remaining_fraction)` over its own buckets; nil/`<0`/`>1` invalidates that group fail-closed).
     - In `Collector.collect` for `provider == "agy"`: map each `agy` seat strictly to `agyGroups[s.Family]` (unless explicit `source.Remaining[id]` or `source.Headers[id]` is present); NEVER fall back to bare provider-level `pct` or broadcast one family's group to another!
     - In `Collector.collect` for `provider == "pi"`: for `id == "pi/deepseek-v4.1-flash-free"`, NEVER inherit generic provider-level `pct` (require explicit per-seat `source.Remaining[id]` or `source.Headers[id]`, else omit).
     - **Scoped AGY Invalidation in `Collector.Refresh` (`book.Signal{ID, Kind, Ref, At}` — `W2A0-R1-05`):** Inside the `o.provider == "agy"` transaction (`collector.go:355-367`), for every enrolled `agy` seat `s` in `c.Seats` whose `id = key(s)` is **missing** from `o.values` (missing group, malformed JSON, or stale AGY file), if `x.Signals["subscription:"+id]` exists with `Ref != "0"`, write `book.Signal{ID: "subscription:" + id, Kind: "subscription", At: x.At, Ref: "0"}`. NEVER overwrite or delete the separate `quota:<id>` zero receipt (preserving its 5-minute cooldown precedence in `engine/quota.go:293-305`), and NEVER apply blanket invalidation to `codex` or `devin` observations (preserving the stale Codex grace in `portfolio_test.go:127-163` and operator-set Devin balance in `collector_test.go:420-453`!).
  3. **Unit Tests (`quota_test.go`, `collector_test.go`, `enqueue_test.go`, `portfolio_test.go`, `specreview_test.go`):**
     - `enqueue_test.go`: with `worker: ["codex", "agy/gemini-4-neon"]`, verify `agy/gemini-4-neon` is accepted, `agy/claude-opus-5.5` is rejected (`PLAN_MODEL`), and when `worker` explicitly includes `"agy/claude-opus-5.5"`, `agy/claude-opus-5.5` is accepted through admission and dispatch!
     - `portfolio_test.go`: update `TestProviderRefresh` (`portfolio_test.go:97-140`) to supply AGY group JSON (`"Gemini Models"`) or per-seat `Remaining["agy/gemini-4-neon"]: 42` instead of bare `42`, preserving stale-source (`codex` grace) and cooldown coverage!
     - `quota_test.go`: test exact 3-seat production topology (`Astra`, `Neon`, `Opus`) for (a) routine dual review (`Astra <-> Neon`, `Opus` untouched), (b) `D-137` audit on BOTH `feature` and `hardened` (`Neon` worker -> `Opus`), (c) primary critic outage -> `Opus` fallback, (d) `DEADLOCK` arbitration with `Opus` and fail-closed `errQuota` when `Opus` exhausted, and (e) invalidated AGY `subscription:<id>` `Ref:"0"` -> immediate `errQuota`.
     - `collector_test.go`: test divergent AGY groups (`Gemini Models: 19%`, `Claude and GPT models: 68%`), positive AGY `Refresh` followed by missing-group / malformed / stale AGY `Refresh` writing `subscription:<id>` `Ref:"0"` and immediately blocking BOTH `engine` and `specreview` routing while preserving `quota:<id>` rate-limit receipt and existing `devin`/`codex` fallback behavior, plus `pi/deepseek-v4.1-flash-free` not inheriting generic `pi` percent.
     - `specreview_test.go`: test seat-key `spec_review: ["codex", "agy/gemini-4-neon"]` + `arbiter` fallback (`D-137` audit picks `Opus`, invalidated AGY `subscription` fails closed).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/engine/... ./internal/specreview/...`.

### `W2-A0-03` · Fleet Config (3 Operational Families, Zero Devin) & Generator Seat-Key Support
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
     - Remove both legacy `devin` entries from `seats` and enroll the 3 operational verified seats:
       - `{"provider": "agy", "family": "google", "model": "gemini-4-neon"}`
       - `{"provider": "codex", "family": "openai", "model": "gpt-6.3-astra"}`
       - `{"provider": "agy", "family": "anthropic", "model": "claude-opus-5.5"}`
       *(Note: `pi/deepseek-v4.1-flash-free` stays unenrolled in `fleet-prod.json` until OpenCode Zen credentials + free-model canary are provisioned.)*
     - Set `role_providers`:
       - `teamlead: ["agy/gemini-4-neon"]`
       - `worker: ["codex", "agy/gemini-4-neon"]`
       - `critic: ["codex", "agy/gemini-4-neon"]`
       - `spec_review: ["codex", "agy/gemini-4-neon"]`
       - `arbiter: ["agy/claude-opus-5.5", "codex", "agy/gemini-4-neon"]`
  3. **Unit Tests (`portfolio_test.go`, `cutover_test.go`):**
     - `portfolio_test.go`: assert the 3 operational seats (`google`, `openai`, `anthropic` via `agy`), zero `devin`, exact seat-key `role_providers`, and generated `fleet-prod.yaml` parses cleanly via `readPolicy`.
     - `cutover_test.go`: update lines 302–311 (assert enrolled `agy/anthropic/claude-opus-5.5` seat instead of removed `devin`) and lines 3007–3042 (retain role-provider injection coverage using enrolled seats without injecting removed `devin`), plus test unknown seat-key rejection in `generate-fleet.sh`.
- **Verification (L1):** `bash v3/ops/cutover/generate-fleet.sh --validate-only && cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

## 3. Post-Proof Live Verification (`D-118`, Closing `W2A0-R4-02`) & Push (`D-116`)
1. Integrate all 3 `book.Proof` commits `ff-only` onto `main`, verify `cd v3 && make check` and `dfc hygiene-check --repo ~/projects/darkfactory --range github/main..HEAD --json` (`0 hits` over the full outgoing range!).
2. Rebuild/install `~/.local/bin/dfc`, regenerate `~/.config/df3/fleet-prod.yaml` via `bash v3/ops/cutover/generate-fleet.sh --input v3/ops/cutover/fleet-prod.json --home "$HOME" --registry ~/.local/state/herdr-core/default/docs.json --resolve-image --use-hc-rpc --ensure-spaces --mkdirs --output ~/.config/df3/fleet-prod.yaml`, restart all 4 `df3-*` daemons, confirm `4/4 active` and `hc-space-doctor` `0 failures`.
3. **Verify Running Binary Digests (`W2A0-R4-02`):** Record `sha256sum ~/.local/bin/dfc` (built from the approved integrated HEAD) and verify that `sha256sum /proc/<MainPID>/exe` for ALL 4 running `df3-*` systemd services (`df3-daemon`, `df3-live-serve`, `df3-hilbert-bridge`, `df3-meter`) matches the exact installed `~/.local/bin/dfc` digest (zero stale binaries).
4. **Verify Live 3-Family Fleet & Controller Opus Reserve Canary (`W2A0-R4-02`):**
   - **Live quota observation in `book.db`:** After `df3-daemon` completes a collector refresh tick, inspect `~/.local/state/df3-live/book.db` and confirm fresh independent `subscription:agy/gemini-4-neon` (from `"Gemini Models"`) and `subscription:agy/claude-opus-5.5` (from `"Claude and GPT models"`) signals are recorded with non-zero live percentages matching `agy usage --json`.
   - **Routine non-Opus selection:** `dfc spec-review` dry-run with real `~/.config/df3/fleet-prod.yaml` and `~/.local/state/df3-live/book.db` on a routine Google-authored non-audit spec confirms routing selects `codex/gpt-6.3-astra` (NOT Opus).
   - **Benign Controller Opus Sandbox Canary (live proof):** Copy live `~/.local/state/df3-live/book.db` (preserving live `df3-daemon` quota signals without polluting production `book.db`) to an isolated scratch DB and run the installed `~/.local/bin/dfc spec-review --write` against the real `~/.config/df3/fleet-prod.yaml` (`--project darkfactory`, real `ProjectHome` and `bwrap-ro` sandbox) on a benign local canary packet marked `security_audit: true` with `--author-family google`. Confirm end-to-end that `dfc` observes `subscription:agy/claude-opus-5.5`, selects `agy/claude-opus-5.5` via `arbiter` fallback, launches `agy --model claude-opus-5-5 --effort high` inside the project sandbox, and completes cleanly with a valid JSON review result (cleaning up the scratch copy and Herdr canary tab afterward). If the live controller canary fails or Opus quota cannot be observed, report the `agy/claude-opus-5.5` reserve honestly as `[UNVERIFIED — NOT OPERATIONAL]` rather than operational.
   - **OpenCode Zen status (`D13`):** `pi/deepseek-v4.1-flash-free` stays honestly reported as `[CODE ONLY — NOT ENROLLED IN FLEET UNTIL OPENCODE ZEN CREDENTIALS & CANARY]` (deferred by Owner `D13` to a separate follow-up ticket).
5. Push `main` to `github` per `D-116`.
