# Wave 2-A0 Specification: Provider Expansion (`agy/claude-opus-5.5` + OpenCode Zen `pi/deepseek-v4.1-flash-free`) & Devin Retirement

Status: active (Stage 1 Grilling `Q6 A` approved by Owner on `2026-12-18`; follows Owner `D-139` allowing `Claude Opus 5.5` as critic or worker, Owner `2026-12-18 07:18 UTC` directive retiring `Devin`, and Owner `2026-12-18 08:22 UTC` directive to wire free OpenCode Zen `DeepSeek`).

## 1. Objective & Verified Runtime Facts

After retiring `Devin` from active fleet pools, `dfc` had only 2 active model families (`openai` and `google`), leaving narrow `D-137` audits (where `openai` is excluded) without a 3rd independent family. Live probes on `cloud-worker` (`2026-12-18`) confirmed:
1. **`agy` CLI supports `Claude Opus 5.5` live today**, using hyphenated CLI model name `claude-opus-5-5` with `--effort` in `{low, medium, high}` (`agy --model claude-opus-5-5 --effort low --no-server -p "Reply OK"` returned `OK`; `--model claude-opus-5.5` fails with `invalid model selection`, and `agy models` lists only `claude-opus-5-5-{low,medium,high}`, no `xhigh`).
2. **OpenCode Zen (`https://opencode.ai/zen/v1/models`) exposes `$0` `deepseek-v4.1-flash-free`** (`ctx=200000`, `out=32000`, `https://opencode.ai/inference/openai/v1`, canonical `deepseek/deepseek-v4.1-flash-1214`), which requires an OpenCode Zen key / OpenCode auth in Pi (`opencode-zen` provider) and returns `429 FreeUsageLimitError` with an unauthenticated `Bearer public` token.

Therefore, `W2-A0` wires BOTH seats cleanly into `dfc` across 2 disjoint, `D-103`-compliant tickets:
- `agy/anthropic/claude-opus-5.5` becomes an active 3rd family seat (ordered after `agy/google/gemini-4-neon` so routine primary work stays on `Astra` / `Neon`, while `5B` dual review and `arbiter` seamlessly gain `Anthropic`!).
- `pi/deepseek/deepseek-v4.1-flash-free` becomes a validated 4th family reserve seat (`arbiter` only — never burning routine worker/critic slots before OpenCode Zen credentials are configured).
- Both legacy `devin` seats are removed from `v3/ops/cutover/fleet-prod.json`.

## 2. Ticket Contracts

### `W2-A0-01` · Runtime & Stage 3 Seat Catalog, `D-139` Worker Eligibility, and `agy`/`pi` CLI Mapping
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
     - Align `Seat.Eligible("worker")` with Owner Decision `D-139`: allow `anthropic` (`claude-opus-5.5`) for `worker` role (`return s.Model != "gemini-4-hydrogen"` for `worker`, keeping `teamlead` unchanged with `s.Family != "anthropic" && s.Model != "gemini-4-hydrogen"`). Update `v3/internal/engine/enqueue_test.go:548-550` (`preferred_model_not_worker_eligible_anthropic` -> verify `claude-opus-5.5` is now accepted for `worker` per `D-139` while `gemini-4-hydrogen` stays rejected with `PLAN_MODEL`).
  2. **`v3/internal/runtime/persist.go`:**
     - Export deterministic helpers:
       - `AgyCLIModel(model string) string`: maps `"claude-opus-5.5"` -> `"claude-opus-5-5"`; returns all other models unchanged.
       - `AgyCLIEffort(model, effort string) string`: for `"claude-opus-5.5"`, clamps `"xhigh"` and `"persistent"` to `"high"` (leaving `"low"`, `"medium"`, `"high"` unchanged); returns `effort` unchanged for other models.
     - Use `AgyCLIModel(j.Seat.Model)` and `AgyCLIEffort(j.Seat.Model, effort)` in BOTH `buildAgyInteractiveArgv` and `buildAgyHeadlessPersistArgv` (passing mapped model & effort to `agy` and `agy-persistent` `--model`/`--effort`).
  3. **`v3/internal/runtime/cli.go`:**
     - Export `PiModelSpec(s Seat) string`: maps `s.Family == "deepseek" && s.Model == "deepseek-v4.1-flash-free"` -> `"opencode-zen/deepseek-v4.1-flash-free"`; returns `s.Family + "/" + s.Model` for all other seats.
     - Use `PiModelSpec(j.Seat)` in `case "pi":` (and ensure `buildPiPersistentArgv` / `buildPiReadOnlyArgv` in `persist.go` also use `PiModelSpec(j.Seat)` whenever `j.Seat.Provider == "pi"`!).
  4. **`v3/internal/specreview/sandbox.go`:**
     - In `BuildSandboxArgv`:
       - `case "agy":` use `runtime.AgyCLIModel(spec.Seat.Model)` and `runtime.AgyCLIEffort(spec.Seat.Model, "high")`.
       - `case "pi":` use `runtime.PiModelSpec(spec.Seat)` instead of `spec.Seat.Family + "/" + spec.Seat.Model`.
  5. **Unit Tests (`persist_test.go`, `specreview_test.go`):**
     - Test `agy/anthropic/claude-opus-5.5` validity, `Eligible("worker")`, `Eligible("critic")`, `Eligible("spec_review")`, `AgyCLIModel` (`claude-opus-5-5`), `AgyCLIEffort` (`xhigh`/`persistent` -> `high`), `buildAgyInteractiveArgv`, `buildAgyHeadlessPersistArgv`, and `specreview.BuildSandboxArgv`.
     - Test `pi/deepseek/deepseek-v4.1-flash-free` validity, eligibility, `PiModelSpec` (`opencode-zen/deepseek-v4.1-flash-free`), `cli.go` `case "pi":` argv, and `specreview.BuildSandboxArgv` (`case "pi":`).
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./internal/specreview/... ./internal/engine/...`.

### `W2-A0-02` · Wire `agy/claude-opus-5.5` and `pi/deepseek-v4.1-flash-free` Reserve into `fleet-prod.json`
- **Depends on:** `W2-A0-01`
- **Allowed Paths (1 primary config file + 1 test file):**
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/cmd/df3/portfolio_test.go`
- **Requirements:**
  1. Update `v3/ops/cutover/fleet-prod.json`:
     - Replace the 2 legacy `devin` entries in `seats` with:
       - `{"provider": "agy", "family": "anthropic", "model": "claude-opus-5.5"}` (ordered after `agy/google/gemini-4-neon` and `codex/openai/gpt-6.3-astra`),
       - `{"provider": "pi", "family": "deepseek", "model": "deepseek-v4.1-flash-free"}`.
     - Keep `teamlead: ["agy"]`, `worker: ["codex", "agy"]`, `critic: ["codex", "agy"]`, `spec_review: ["codex", "agy"]`, and set `arbiter: ["agy", "pi", "codex"]` (activating `pi/deepseek` as 4th reserve family for `D-137` audits / outages while keeping zero `devin` anywhere).
  2. Update `v3/cmd/df3/portfolio_test.go`:
     - Assert generated `fleet-prod.yaml` contains the 4 expected seats (`agy/gemini-4-neon`, `codex/gpt-6.3-astra`, `agy/claude-opus-5.5`, `pi/deepseek-v4.1-flash-free`), zero `devin` seats/providers, `arbiter: ["agy", "pi", "codex"]`, and `critic`/`spec_review`/`worker` unchanged on `["codex", "agy"]`.
- **Verification (L1):** `bash v3/ops/cutover/generate-fleet.sh --validate-only && cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

## 3. Post-Proof Live Verification (`D-118`) & Push (`D-116`)
1. Integrate `book.Proof` commits `ff-only` onto `main`, verify `cd v3 && make check` and `dfc hygiene-check` (`0 hits`).
2. Rebuild/install `~/.local/bin/dfc`, regenerate `~/.config/df3/fleet-prod.yaml` via `generate-fleet.sh --resolve-image --use-hc-rpc --ensure-spaces --mkdirs --output ~/.config/df3/fleet-prod.yaml`, restart all 4 `df3-*` daemons, confirm `4/4 active` and `hc-space-doctor` `0 failures`.
3. Verify live `agy --model claude-opus-5-5 --effort high --no-server -p "Reply OK"` succeeds and `dfc spec-review` dry-run sees the new 4-family fleet cleanly.
4. Push `main` to `github` per `D-116`.
