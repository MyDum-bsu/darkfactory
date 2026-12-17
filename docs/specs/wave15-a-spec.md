# Wave 1.5-A Specification: Compaction Trust for `agent-catalog v2`, `pi-persistent` in `dfc`, `pi-runner` Naming & Stage 3 Hardening

Status: active
Policy Alignment (`W15A-R1-01` closure): Per Owner Decision `D-137` (`2026-12-17`, recorded in `~/.config/darkfactory/canon/owner-decisions-portfolio.md`, `~/.agents/RULES.md`, and now synced to `AGENTS.md` and `docs/TEAM_LEAD_ROLE_CONTRACT.md`), `D-88` OpenAI exclusion applies exclusively to live offensive testing/fuzzing harnesses; ordinary defensive engineering code, `bwrap` wrappers, sandboxes, auth, webhooks, and code/spec reviews (`W15-01`..`W15-04`) are explicitly permitted on OpenAI / `GPT-6.3 Astra`.

## 1. Objective & Evidence-Driven Motivation

Live verification (`D-118`) on `cloud-worker` after Wave 1 completion exposed four concrete integration gaps that MUST be closed before running the 3-way persistent benchmark (`Codex Persistent` vs `Pi Persistent` vs `Neon Persistent`):

1. **Compaction Restore Drops All `agent-catalog v2` Skills (`W15-01`):**
   - `agent-catalog v2` (`W1-10-ops`) stages immutable releases under `~/.local/share/agent-catalog/releases/<40-hex-sha>/{active,library}/...` and symlinks active routers (`catalog-router`, `design-router`, `sdlc-router`) from `~/.agents/skills/` into those release directories.
   - Live `/compact` E2E on `cloud-worker` (`80,060`-token Pi Persistent session `2026-12-17T14-53-02-285Z_...jsonl` and Codex session `rollout-2026-12-17T14-51-16-...jsonl`) proved BOTH `ops/pi/extensions/compaction-guard.ts` (`skillRoots`) and `ops/codex/hooks/post_compact_skill_restore.py` (`trusted_catalog_roots`) only trusted `~/.local/share/agent-catalog/{active,library}`, NOT `~/.local/share/agent-catalog/releases/<40-hex-sha>/{active,library}`, silently recording `"skills": []` on compaction.
   - Additionally, `.agents/skills/darkfactory-owner-decisions/SKILL.md` line 2 has an unquoted colon in YAML `description:`, emitting `[Skill warnings]` on every Pi startup in `darkfactory`.
2. **Isolated `dfc` Project CLI Homes Lack Pi Compaction Guard, `models.json`, `pi-persistent` & Safe `reserveTokens` (`W15-02`):**
   - `v3/ops/cutover/provision-cli-homes.sh` provisions Codex hooks, but leaves `<cli_root>/<project>/.pi/agent/` without `extensions/compaction-guard.ts`, without host `models.json` (`contextWindow: 1000000` for Astra), without `pi-persistent` in `packages` / `enabledModels`, and without clamping `reserveTokens` against `contextWindow` (which caused `reserveTokens: 400000` on default `272k` Astra to loop infinitely in `Auto-compacting...`).
3. **`pi-persistent` Integration in `dfc`, Unambiguous `pi-runner` Naming & Flake Hardening (`W15-03`):**
   - `v3/internal/runtime/persist.go` currently blocks persistent/heavy worker routing on Pi (`RequiresNativeCodex`), and the wrapper name `pi-codex` confuses operators about whether Pi or Codex is running.
   - Live runs also hit Devin `"Model returned no response"` idle stalls and a `TestHerdrWaitDevinRateLimitAutoRetry` `80ms` idle-timeout flake under full parallel `go test -race ./...` CPU load.
4. **Stage 3 `specreview` Terminal Name Limit & Project Home Precedence (`W15-04`):**
   - `v3/internal/specreview/sandbox.go` passes unbounded `runID` (`sr-<case>-r<N>-<12hex>`) directly as Herdr `params["name"]`, causing Herdr Core `invalid_params` whenever `--case-id` pushes length past 32 chars.
   - `v3/internal/specreview/sandbox.go` resolves `PI_CODING_AGENT_DIR` from host `$HOME/.pi/agent` instead of preferring `<project.Home>/.pi/agent`.

## 2. Ticket Contracts & Acceptance Criteria

### `W15-01` · Compaction Restore Trust for `agent-catalog v2` Releases & Skill YAML Fix
- **Allowed Paths:**
  - `ops/codex/hooks/post_compact_skill_restore.py`
  - `ops/codex/hooks/test_post_compact_skill_restore.py`
  - `ops/pi/extensions/compaction-guard.ts`
  - `ops/pi/extensions/compaction-guard.test.mjs`
  - `.agents/skills/darkfactory-owner-decisions/SKILL.md`
- **Requirements:**
  1. In `ops/codex/hooks/post_compact_skill_restore.py` (`trusted_catalog_roots`), discover immutable `agent-catalog v2` release skill directories under `$HOME/.local/share/agent-catalog/releases/<40-hex-sha>/{active,library}`:
     - Open `$HOME/.local/share/agent-catalog/releases` with `open_dir_nofollow_chain` (silently skip if absent or symlinked).
     - Scan up to 64 immediate child entries (deterministic sort), accepting ONLY non-symlink directories whose name strictly matches `^[0-9a-f]{40}$` (lowercase 40-hex SHA).
     - Append `<release>/active` and `<release>/library` to `candidates` (validated through `verified_roots`).
     - Reject any symlinked `releases` parent, non-40-hex directory name, traversal, or subdirectory outside `active`/`library` (e.g. `bin`).
  2. In `ops/pi/extensions/compaction-guard.ts` (`skillRoots`), implement the identical verified release discovery under `join(home, ".local/share/agent-catalog/releases")`:
     - Verify `releases` dir has `realpathSync(releasesDir) === releasesDir` and `lstatSync(releasesDir).isDirectory()`.
     - Enumerate up to 64 immediate child entries sorted deterministically, accepting ONLY non-symlink directories strictly matching `/^[0-9a-f]{40}$/`, and push `<release>/active` and `<release>/library` into `roots` (subject to the existing `realpathSync(root) === root` filter).
  3. Quote YAML `description:` on line 2 of `.agents/skills/darkfactory-owner-decisions/SKILL.md` so standard YAML parsers (including Pi `v1.10.0`) parse frontmatter with zero warnings.
  4. Add unit/regression tests in BOTH `ops/codex/hooks/test_post_compact_skill_restore.py` and `ops/pi/extensions/compaction-guard.test.mjs` covering:
     - Symlinked skill in `~/.agents/skills/<name>` pointing into `~/.local/share/agent-catalog/releases/<40-hex-sha>/active/<name>/SKILL.md` and `library/<cluster>/<name>/SKILL.md` restores cleanly across compaction.
     - Symlinked `releases` directory, non-40-hex release name (e.g. `latest` or `../evil`), and non-skill subdir `releases/<40-hex-sha>/bin/SKILL.md` are rejected.
- **Verification:** `python3 -m unittest -v ops/codex/hooks/test_post_compact_skill_restore.py && node --test ops/pi/extensions/compaction-guard.test.mjs` (plus repo Go L1).

### `W15-02` · Provision Pi `compaction-guard.ts`, `models.json`, `pi-persistent` & Safe `reserveTokens`
- **Depends on:** `W15-01`
- **Allowed Paths:**
  - `v3/ops/cutover/provision-cli-homes.sh`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements:**
  1. Extend `v3/ops/cutover/provision-cli-homes.sh` (preserving `python3 -I`, `umask 077`, full `O_NOFOLLOW` traversal, and bounded regular-file reads):
     - Resolve canonical Pi compaction guard source from `DF3_PI_COMPACTION_GUARD_SRC` (default `${SCRIPT_DIR}/../../../ops/pi/extensions/compaction-guard.ts`); fail closed if missing, non-regular, symlinked, or oversized.
     - Atomically provision `<project_home>/.pi/agent/extensions/compaction-guard.ts` (`0600`) in every project CLI home, verifying SHA-256 parity and atomically refreshing on drift.
     - When host `$HOME/.pi/agent/models.json` exists as a bounded (`<= 65536` bytes) regular JSON file (verified via `O_NOFOLLOW`), parse/validate JSON and atomically copy it to `<project_home>/.pi/agent/models.json` (`0600`).
     - When syncing `<project_home>/.pi/agent/settings.json` from host `$HOME/.pi/agent/settings.json`:
       - Inspect host `packages` list (when present as a list of strings/objects) and preserve ONLY trusted `pi-persistent` package specifications (`"npm:pi-persistent"`, `"git:github.com/amidrent/pi-persistent"`, or a local path resolving cleanly to `$HOME/projects/pi-persistent` — rewriting relative paths like `"../../projects/pi-persistent"` into canonical absolute `"$HOME/projects/pi-persistent"` so they resolve identically from `<cli_root>/<project>/.pi/agent/`!). Never copy arbitrary untrusted packages.
       - If `pi-persistent` is provisioned and `enabledModels` contains `"openai/gpt-6.3-astra"` without `"openai/gpt-6.3-astra-persistent"`, append `"openai/gpt-6.3-astra-persistent"`.
       - Enforce a mechanical `reserveTokens` safety guard on `compaction.modelOverrides`: resolve the effective `contextWindow` for each model from the provisioned `models.json` (defaulting to `272000` when absent); if any override's `reserveTokens` is not an int, `<= 0`, or `>= contextWindow // 2`, clamp it to `32768`.
  2. Add comprehensive Go unit tests in `v3/cmd/df3/cutover_test.go` covering:
     - Provisioning and SHA-256 drift refresh of `extensions/compaction-guard.ts` (and fail-closed on missing source).
     - Copying valid host `models.json` (and rejecting symlinked `models.json`).
     - Rewriting relative `../../projects/pi-persistent` to absolute `$HOME/projects/pi-persistent`, dropping arbitrary untrusted packages, and auto-adding `"openai/gpt-6.3-astra-persistent"` to `enabledModels`.
     - Clamping unsafe `reserveTokens: 400000` to `32768` when `models.json` is absent, while preserving `32768` (or `< contextWindow / 2`) when valid.
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

### `W15-03` · Wire `pi-persistent` into `dfc` Runtime, Unambiguous `pi-runner` Naming & Flake Hardening
- **Depends on:** `W15-02`
- **Allowed Paths:**
  - `v3/internal/runtime/persist.go`
  - `v3/internal/runtime/cli.go`
  - `v3/internal/runtime/herdr.go`
  - `v3/internal/runtime/core.go`
  - `v3/internal/runtime/runtime_test.go`
  - `v3/cmd/df3/controller.go`
  - `v3/cmd/df3/portfolio_test.go`
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/ops/cutover/generate-fleet.sh`
  - `ops/bin/pi-runner`
- **Requirements:**
  1. **Wire `pi-persistent` into `dfc` (`persist.go`, `cli.go`, `generate-fleet.sh`):**
     - Add `CodexBackendPiPersistent = "pi-persistent"` to `ValidCodexBackend` and `VALID_CODEX_BACKENDS` in `generate-fleet.sh`, and `CodexModePiPersistent = "pi-persistent"`.
     - Add helper `shouldUsePiPersistent(j Job) bool`: returns `true` ONLY when `j.Role == "worker"` AND `!j.ReadOnly` AND (`j.Effort == "persistent"` OR `j.Profile == book.ProfileFeature || j.Profile == book.ProfileHardened || j.Profile == book.ProfileResearch`); returns `false` for `book.ProfileQuick` (unless explicit `j.Effort == "persistent"`) and ALWAYS returns `false` for read-only roles (`critic`, `spec_critic`, `teamlead`, `arbiter`).
     - In `case "pi":` of `newLaunch`:
       - When `shouldUsePiPersistent(j)` is true: if `j.Seat.Family == "openai" && j.Seat.Model == "gpt-6.3-astra"`, launch `pi --model openai/gpt-6.3-astra-persistent --persistent --thinking high -- <prompt>` and set `launchMode = CodexModePiPersistent`; for other Pi models (e.g. `google/gemini-4-neon`), keep physical model `--thinking <effort>` and set `launchMode = CodexModePiPersistent`. When `j.VerifyCmd != ""`, append concise Turn 1 guidance to use `/goal --verify` / `create_goal` while still finishing with `dfc submit`.
       - When `shouldUsePiPersistent(j)` is false (quick / read-only reviews): keep existing physical model `j.Seat.Family + "/" + j.Seat.Model` with `--thinking <effort>` and NO `--persistent` flag.
     - In `case "codex":` of `newLaunch`:
       - When effective backend policy is `CodexBackendPiPersistent` and `shouldUsePiPersistent(j)` is true and `j.Seat.Family == "openai" && j.Seat.Model == "gpt-6.3-astra"`: launch interactive `pi --model openai/gpt-6.3-astra-persistent --persistent --thinking high -- <prompt>` with `launchMode = CodexModePiPersistent` (falling back to normal `codex` / `pi-runner` for read-only reviews and non-matching profiles). Existing `codex`, `pi`, and `auto` backend policies MUST remain 100% backward-compatible with all existing tests.
  2. **Unambiguous `pi-runner` Naming (Zero-Breakage Compat):**
     - Create `ops/bin/pi-runner` (mode `0755`) as the canonical Pi sandbox wrapper (feature-complete equivalent of `ops/bin/pi-codex` with `pi-runner` usage/version/error prefix; `ops/bin/pi-codex` stays untouched in this batch so existing callers and tests stay green).
     - Add canonical `PiRunnerBin` (`yaml:"pi_runner_bin"`) on `enrollment`/`controller` and `runtime.Interactive`, `CodexModePiRunner = "pi-runner"`, and `ResolvePiRunnerBin(primary, legacy string) (string, bool)` which prefers `primary`, falls back to `legacy`, and falls back to `pi-runner` then `pi-codex` on `PATH` / `~/.agents/bin/`.
     - Update `v3/ops/cutover/fleet-prod.json` and `v3/ops/cutover/generate-fleet.sh` to emit canonical `bin_rel: ".local/bin/dfc"` and `pi_runner_bin_rel: ".agents/bin/pi-runner"` (while still emitting `pi_codex_bin` or accepting either in YAML parsing so existing `fleet-prod.yaml` parses cleanly).
  3. **Devin `"Model returned no response"` Auto-Nudge & Flake Stabilization (`herdr.go`, `runtime_test.go`):**
     - In `v3/internal/runtime/herdr.go`: detect `"Model returned no response"` on `t.Job.Seat.Provider == "devin"` screens using the same bounded count-deduped mechanism as rate-limit retry (max `3` nudges per run, `2s` settle delay, resetting `last = time.Now()` after `hc send` with a clear continue prompt).
     - In `v3/internal/runtime/runtime_test.go`: stabilize `TestHerdrWaitDevinRateLimitAutoRetry` idle timeout from `80ms` to `400ms` (with proportional mock accept sleep `650ms` and `devinRateLimitBuffer = 20ms`) so parallel `go test -race ./...` never flakes on shell fork latency, without weakening any assertion.
     - Add unit tests covering: `pi-persistent` worker vs quick/review argv & mode selection (`provider: "pi"` and `codex_backend: "pi-persistent"`), `ResolvePiRunnerBin` primary & legacy fallback, and Devin `"Model returned no response"` bounded auto-nudge.
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./cmd/df3/...`.

### `W15-04` · Stage 3 `specreview` Hardening (`<= 32`-Char Herdr Name, `<project.Home>/.pi/agent` & `pi-runner`)
- **Depends on:** `W15-03`
- **Allowed Paths:**
  - `v3/internal/specreview/sandbox.go`
  - `v3/internal/specreview/controller.go`
  - `v3/internal/specreview/specreview_test.go`
  - `v3/cmd/df3/spec_review.go`
- **Requirements:**
  1. Add `herdrTerminalName(runID string) string` in `v3/internal/specreview/sandbox.go`:
     - If `len(runID) <= 32`, return `runID` unchanged.
     - Otherwise return a deterministic `<= 32`-character lowercase identifier `sr-<cleanPrefix>-<sha256(runID)[:8]>` (strictly `[a-z0-9-]`, max length 32), while keeping the full unmodified `runID` in `labels["df3.run"]`.
  2. Add `ProjectHome string` and `PiRunnerBin string` to `specreview.Config` and `ExecuteRequest`, wiring `enrolled.PiRunnerBin` (alongside `enrolled.PiCodexBin`) in `v3/cmd/df3/spec_review.go` and forwarding `cfg.Home` + `cfg.PiRunnerBin` in `v3/internal/specreview/controller.go`.
  3. In `v3/internal/specreview/sandbox.go` (`Execute`):
     - Resolve OpenAI `PI_CODING_AGENT_DIR` in order: (1) explicit `os.Getenv("PI_CODING_AGENT_DIR")` if existing dir, (2) `filepath.Join(req.ProjectHome, ".pi", "agent")` if `req.ProjectHome != ""` and existing dir, (3) host `$HOME/.pi/agent` fallback.
     - Resolve wrapper binary via `runtime.ResolvePiRunnerBin(spec.PiRunnerBin, spec.PiCodexBin)`.
  4. Add unit tests in `v3/internal/specreview/specreview_test.go` verifying:
     - Long `runID` (> 32 chars) produces `len(params["name"]) <= 32`, deterministic output, and full `runID` preserved in `labels["df3.run"]`.
     - Short `runID` (<= 32 chars) is unchanged.
     - `ProjectHome/.pi/agent` is preferred over host `$HOME/.pi/agent` when `PI_CODING_AGENT_DIR` env is unset.
     - `PiRunnerBin` is preferred and falls back to `PiCodexBin`.
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./internal/specreview/... ./cmd/df3/...`.

## 3. Rollback & Live Verification (`D-118`)

- **Rollback:** All changes land as serialized `ff-only` commits from isolated `dfc` worktrees; rollback is `git revert` + `make install` + restart of `df3-*` daemons + re-run `provision-cli-homes.sh`.
- **Post-Promotion Live Verification (`D-118`):**
  1. Re-install `ops/codex/hooks/post_compact_skill_restore.py` to `~/.codex/hooks/` and `ops/pi/extensions/compaction-guard.ts` to `~/.pi/agent/extensions/`; install `ops/bin/pi-runner` to `~/.agents/bin/pi-runner`.
  2. Run `v3/ops/cutover/provision-cli-homes.sh` on `cloud-worker` and confirm all project CLI homes under `~/.local/state/df3-live/cli/*/.pi/agent/` contain `extensions/compaction-guard.ts`, `models.json`, absolute `pi-persistent` package entry, `openai/gpt-6.3-astra-persistent`, and safe `reserveTokens`.
  3. Rebuild & reinstall `~/.local/bin/dfc`, restart all 4 `df3-*` daemons, verify `/proc/<pid>/exe` parity, and re-run **LIVE `/compact` E2E** in BOTH Codex and Pi Persistent confirming `sdlc-router` (symlinked into `~/.local/share/agent-catalog/releases/<sha>/active/sdlc-router`) appears explicitly inside `darkfactory-compaction-guard.skills` (Pi) and post-compaction restored skills (Codex)!
  4. Only AFTER both live compaction E2E checks pass with non-empty restored skills, execute the 3-way head-to-head persistent benchmark (`Codex Persistent` vs `Pi Persistent` vs `Neon Persistent`).
