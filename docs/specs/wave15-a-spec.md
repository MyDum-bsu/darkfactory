# Wave 1.5-A Specification: Compaction Trust for `agent-catalog v2`, Confined `pi-persistent` in `dfc`, `pi-runner` Naming & Stage 3 Hardening

Status: active
Policy Alignment (`W15A-R1-01` closed): Per Owner Decision `D-137` (`2026-12-17`, recorded in `~/.config/darkfactory/canon/owner-decisions-portfolio.md`, `~/.agents/RULES.md`, `AGENTS.md`, and `docs/TEAM_LEAD_ROLE_CONTRACT.md`), `D-88` OpenAI exclusion applies exclusively to live offensive testing/fuzzing harnesses; ordinary defensive engineering code, `bwrap` wrappers, sandboxes, auth, webhooks, and code/spec reviews (`W15-01`..`W15-04`) are explicitly permitted on OpenAI / `GPT-6.3 Astra`.

## 1. Objective & Evidence-Driven Motivation

Live verification (`D-118`) on `cloud-worker` after Wave 1 completion exposed four concrete integration gaps that MUST be closed before running the 3-way persistent benchmark (`Codex Persistent` vs `Pi Persistent` vs `Neon Persistent`):

1. **Compaction Restore Drops All `agent-catalog v2` Skills on Host & Isolated Worker Homes (`W15-01`):**
   - `agent-catalog v2` (`W1-10-ops`) stages immutable releases under `~/.local/share/agent-catalog/releases/<40-hex-sha>/{active,library}/...` and symlinks active routers (`catalog-router`, `design-router`, `sdlc-router`) from `~/.agents/skills/` into those release directories.
   - Live `/compact` E2E on `cloud-worker` proved BOTH `ops/pi/extensions/compaction-guard.ts` (`skillRoots`) and `ops/codex/hooks/post_compact_skill_restore.py` (`trusted_catalog_roots`) missed `releases/<40-hex-sha>/{active,library}` (and did not scan `<AGENT_CATALOG_ROOT>/releases/<40-hex-sha>/{active,library}` when running under an isolated worker `HOME`!), silently recording `"skills": []`.
   - Additionally, `.agents/skills/darkfactory-owner-decisions/SKILL.md` line 2 has an unquoted colon in YAML `description:`, emitting `[Skill warnings]` on Pi startup.
2. **Isolated `dfc` Project CLI Homes Lack Pi Compaction Guard, Catalog Routers, `models.json`, `pi-persistent` & Safe `reserveTokens` (`W15-02`):**
   - `v3/internal/runtime/core.go` sets `HOME` to `<cli_root>/<project>`. Currently `<project_home>/.pi/agent/` lacks `extensions/compaction-guard.ts`, host `models.json`, `pi-persistent`, safe `reserveTokens` clamping, AND `<project_home>/.agents/skills/{catalog-router,design-router,sdlc-router}` symlinks needed for worker compaction restore.
3. **Confined `pi-persistent` Integration in `dfc`, Unambiguous `pi-runner` Naming & Flake Hardening (`W15-03`):**
   - `v3/internal/runtime/persist.go` currently blocks persistent/heavy worker routing on Pi (`RequiresNativeCodex`), and `pi-codex` naming confuses operators.
   - Worker confinement MUST NEVER be downgraded: `pi-persistent` workers on `ExternalSandbox=false` MUST run inside `ops/bin/pi-runner --sandbox bwrap-rw` (OS-level `bwrap` workspace-write isolation confining writes strictly to `j.Tree` + `$TMPDIR` + staged session dir, hiding host `$HOME`/`.ssh`/`book.db`), while `hardened` without `ExternalSandbox` retains native `codex` workspace-write confinement (or fails closed `book.ErrDenied` on explicit `codex_backend: "pi-persistent"`).
   - `v3/ops/cutover/fleet-prod.json` MUST wire confined `codex_backend: "pi-persistent"` on `darkfactory` (non-hardened `feature` project) so heavy workers actually activate Pi Persistent live through `dfc`, while `quick` and read-only `5A`/`5B` reviews stay non-persistent.
   - Live runs also hit Devin `"Model returned no response"` idle stalls and a `TestHerdrWaitDevinRateLimitAutoRetry` `80ms` idle-timeout flake under parallel `go test -race ./...`.
4. **Stage 3 `specreview` Terminal Name Limit & Project Home Precedence (`W15-04`):**
   - `v3/internal/specreview/sandbox.go` passes unbounded `runID` directly as Herdr `params["name"]` (>32 chars fails with Herdr `invalid_params`), and prefers host `$HOME/.pi/agent` over `<project.Home>/.pi/agent`.

## 2. Ticket Contracts & Acceptance Criteria

### `W15-01` · Compaction Restore Trust for `agent-catalog v2` Releases (Host + Isolated Worker Homes) & Skill YAML Fix
- **Allowed Paths:**
  - `ops/codex/hooks/post_compact_skill_restore.py`
  - `ops/codex/hooks/test_post_compact_skill_restore.py`
  - `ops/pi/extensions/compaction-guard.ts`
  - `ops/pi/extensions/compaction-guard.test.mjs`
  - `.agents/skills/darkfactory-owner-decisions/SKILL.md`
- **Requirements (closes `W15A-R2-03` hook side):**
  1. In `ops/codex/hooks/post_compact_skill_restore.py` (`trusted_catalog_roots`), discover immutable `agent-catalog v2` release skill roots under BOTH:
     - `Path.home() / ".local/share/agent-catalog/releases"`, AND
     - `Path(AGENT_CATALOG_ROOT) / "releases"` whenever `AGENT_CATALOG_ROOT` is set to a valid absolute non-symlink directory (so workers whose `HOME` is an isolated CLI home `<cli_root>/<project>` can verify catalog releases located in the host catalog store via `AGENT_CATALOG_ROOT`!).
     - Walk each `releases` parent via `open_dir_nofollow_chain` (skip silently if missing/symlinked), scan up to 64 immediate child entries sorted deterministically, accept ONLY non-symlink directories whose name strictly matches `^[0-9a-f]{40}$`, and append `<release>/active` and `<release>/library` (passed through `verified_roots`). Reject symlinked `releases` parents, non-40-hex names, traversal, and subdirectories outside `active`/`library` (e.g. `bin`).
  2. In `ops/pi/extensions/compaction-guard.ts` (`skillRoots`), implement the exact same verified release discovery under BOTH `join(home, ".local/share/agent-catalog/releases")` AND `join(resolve(AGENT_CATALOG_ROOT), "releases")` (when `AGENT_CATALOG_ROOT` is absolute, traversal-free, and `realpathSync(base) === base`):
     - Verify `releases` dir has `realpathSync(releasesDir) === releasesDir` and `lstatSync(releasesDir).isDirectory()`.
     - Enumerate up to 64 immediate child entries sorted deterministically, accept ONLY non-symlink directories strictly matching `/^[0-9a-f]{40}$/`, and push `<release>/active` and `<release>/library` (subject to the `realpathSync(root) === root` filter).
  3. Quote YAML `description:` on line 2 of `.agents/skills/darkfactory-owner-decisions/SKILL.md` so Pi `v1.10.0` loads it with zero `[Skill warnings]`.
  4. Add unit/regression tests in BOTH `ops/codex/hooks/test_post_compact_skill_restore.py` and `ops/pi/extensions/compaction-guard.test.mjs` covering:
     - Host-HOME mode: `~/.agents/skills/sdlc-router` -> `~/.local/share/agent-catalog/releases/<40-hex-sha>/active/sdlc-router/SKILL.md` (and `library/.../SKILL.md`) restores cleanly across compaction.
     - **Isolated worker `HOME` mode (`W15A-R2-03`):** `HOME=<isolated_cli_home>` containing `<isolated_cli_home>/.agents/skills/sdlc-router` symlinked to `<host_catalog_root>/releases/<40-hex-sha>/active/sdlc-router`, with `AGENT_CATALOG_ROOT=<host_catalog_root>`, restores `sdlc-router` cleanly in BOTH Codex and Pi hooks!
     - Negative tests: symlinked `releases` directory, non-40-hex release name (`latest`, `../evil`), and `releases/<40-hex-sha>/bin/SKILL.md` are all rejected.
- **Verification:** `python3 -m unittest -v ops/codex/hooks/test_post_compact_skill_restore.py && node --test ops/pi/extensions/compaction-guard.test.mjs`.

### `W15-02` · Provision Pi `compaction-guard.ts`, Catalog Router Links, `models.json`, `pi-persistent` & Safe `reserveTokens`
- **Depends on:** `W15-01`
- **Allowed Paths:**
  - `v3/ops/cutover/provision-cli-homes.sh`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements (closes `W15A-R2-03` provisioning side & `W15A-R2-04`):**
  1. Extend `v3/ops/cutover/provision-cli-homes.sh` (preserving `python3 -I`, `umask 077`, full `O_NOFOLLOW` traversal, and bounded regular-file reads):
     - Resolve canonical Pi compaction guard source from `DF3_PI_COMPACTION_GUARD_SRC` (default `${SCRIPT_DIR}/../../../ops/pi/extensions/compaction-guard.ts`); fail closed if missing, non-regular, symlinked, or oversized.
     - Atomically provision `<project_home>/.pi/agent/extensions/compaction-guard.ts` (`0600`) with SHA-256 drift check & atomic refresh.
     - **Worker Active Router Links (`W15A-R2-03`):** Create non-symlink directory `<project_home>/.agents/skills` (`0700`). When host `$HOME/.agents/skills/<router>` (for `catalog-router`, `design-router`, `sdlc-router`) exists and resolves cleanly into a verified `$HOME/.local/share/agent-catalog/releases/<40-hex-sha>/active/<router>` directory (checked with `O_NOFOLLOW` + 40-hex SHA regex + `SKILL.md` regular file check), atomically create/refresh symlink `<project_home>/.agents/skills/<router>` pointing to that exact verified real directory! Never link outside verified 40-hex release directories.
     - When host `$HOME/.pi/agent/models.json` exists as a bounded (`<= 65536` bytes) regular JSON file (verified via `O_NOFOLLOW`), validate JSON (and reject any explicit `contextWindow` that is non-int or `< 8192` — fail closed!) and atomically copy it to `<project_home>/.pi/agent/models.json` (`0600`).
     - When syncing `<project_home>/.pi/agent/settings.json` from host `$HOME/.pi/agent/settings.json`:
       - Preserve ONLY trusted `pi-persistent` entries from host `packages` (`"npm:pi-persistent"`, `"git:github.com/amidrent/pi-persistent"`, or a local path resolving cleanly to real directory `$HOME/projects/pi-persistent` — rewriting relative paths like `"../../projects/pi-persistent"` into canonical absolute `"$HOME/projects/pi-persistent"`). Drop all other untrusted packages and omit any object containing forbidden key `"extensions"`.
       - If `pi-persistent` is provisioned and `enabledModels` contains `"openai/gpt-6.3-astra"` without `"openai/gpt-6.3-astra-persistent"`, append `"openai/gpt-6.3-astra-persistent"`.
       - **Window-Safe `reserveTokens` Guard (`W15A-R2-04`):** For every entry in `compaction.modelOverrides` (and top-level `compaction.reserveTokens`), determine effective `contextWindow` from provisioned `models.json` (default `272000` if absent; fail closed if an explicit `contextWindow < 8192`). Define `safe_fallback(win) = min(32768, max(1024, win // 4))`, which is GUARANTEED `> 0` AND strictly `< win / 2` for every valid window `>= 8192` (e.g. `win=272000 -> 32768`, `win=32768 -> 8192`, `win=8192 -> 2048`). Whenever `reserveTokens` is non-int, `<= 0`, or `>= win // 2`, replace it with `safe_fallback(win)`.
  2. Add comprehensive Go unit tests in `v3/cmd/df3/cutover_test.go` covering:
     - Provisioning and SHA-256 drift refresh of `extensions/compaction-guard.ts` (fail-closed on missing source).
     - Provisioning `<project_home>/.agents/skills/{catalog-router,design-router,sdlc-router}` symlinks into verified 40-hex release dirs (and ignoring unverified/non-40-hex targets).
     - Copying valid host `models.json`, rejecting symlinked `models.json`, and rejecting unsupported small `contextWindow < 8192`.
     - Rewriting relative `../../projects/pi-persistent` to absolute `$HOME/projects/pi-persistent`, dropping arbitrary packages, and adding `"openai/gpt-6.3-astra-persistent"`.
     - Clamping unsafe `reserveTokens: 400000` on `272k` default -> `32768`, AND clamping `reserveTokens: 32768` on a small `32768`-token window override -> `8192` (`< 16384` half-window!).
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

### `W15-03` · Confined `pi-persistent` in `dfc` Runtime, Unambiguous `pi-runner` Naming, Env Propagation & Flake Hardening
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
- **Requirements (closes `W15A-R2-01`, `W15A-R2-02`, and `W15A-R2-03` env side):**
  1. **Canonical Confined `ops/bin/pi-runner` (with `--sandbox bwrap-rw` + `--persistent`):**
     - Create `ops/bin/pi-runner` (mode `0755`) as the canonical Pi sandbox wrapper (feature-parity successor to `ops/bin/pi-codex` with `pi-runner` usage/version/error prefix; `ops/bin/pi-codex` remains untouched in this batch).
     - Support `--sandbox bwrap-ro` (read-only worktree mount for Stage 3 / 5A / 5B reviews), `--sandbox bwrap-rw` (OS-level `bwrap` workspace-write isolation: mounts ONLY `--cwd` worktree read-write via `--bind`, keeps OS `/usr`/`/lib`/`/etc` read-only, isolates `$HOME` to staged tmp home with stripped/safe `.pi/agent` + `.agents/skills` + read-only `AGENT_CATALOG_ROOT`, hides host `.ssh`/`book.db`/`/etc/hilbert`, allows AF_UNIX `DF3_RUN_RECEIPT` and `pi-persistent` package mount read-only!), and `--persistent` flag forwarding to `pi` (explicitly rejecting `--persistent` combined with `--sandbox read-only` or `--sandbox bwrap-ro`!).
  2. **Confinement-Preserving `pi-persistent` Routing in `dfc` (`persist.go`, `cli.go`, `core.go`, `controller.go`, `fleet-prod.json`, `generate-fleet.sh`):**
     - Add `CodexBackendPiPersistent = "pi-persistent"` to `ValidCodexBackend` and `VALID_CODEX_BACKENDS` in `generate-fleet.sh`, and `CodexModePiPersistent = "pi-persistent"`, `CodexModePiRunner = "pi-runner"`.
     - Add `PiRunnerBin` (`yaml:"pi_runner_bin"`, `pi_runner_bin_rel: ".agents/bin/pi-runner"`) and `ResolvePiRunnerBin(primary, legacy string) (string, bool)` preferring `primary` -> `legacy` (`PiCodexBin`) -> `pi-runner` -> `pi-codex`.
     - Add helper `shouldUsePiPersistent(j Job) bool`: returns `true` ONLY when `j.Role == "worker"` AND `!j.ReadOnly` AND (`j.Effort == "persistent"` OR `j.Profile == book.ProfileFeature || j.Profile == book.ProfileResearch || j.Profile == book.ProfileHardened`); returns `false` for `book.ProfileQuick` (unless `j.Effort == "persistent"`) and ALWAYS `false` for read-only roles (`critic`, `spec_critic`, `teamlead`, `arbiter`).
     - **Strict Worker Confinement (`W15A-R2-01`):**
       - For `ProfileHardened` when `!cfg.ExternalSandbox`: NEVER drop native confinement; deny explicit `codex_backend: "pi-persistent"` (fail closed `book.ErrDenied`, matching `generate-fleet.sh:303`) and retain native `codex --sandbox workspace-write`.
       - For non-hardened workers routed to `pi-persistent` (`case "codex"` with `codex_backend == "pi-persistent"`, OR `case "pi"` when `shouldUsePiPersistent(j)`):
         - When `cfg.ExternalSandbox == true`: launch interactive `pi --model openai/gpt-6.3-astra-persistent --persistent --thinking high -- <prompt>` (or physical model for non-OpenAI Pi seats) with `launchMode = CodexModePiPersistent`.
         - When `cfg.ExternalSandbox == false`: MUST resolve `ops/bin/pi-runner` (`ResolvePiRunnerBin`) and launch `<piRunnerBin> --model openai/gpt-6.3-astra-persistent --persistent --thinking high --cwd <j.Tree> --sandbox bwrap-rw --interactive -- <prompt>` with `launchMode = CodexModePiPersistent`; if `pi-runner` binary is unavailable, FAIL CLOSED (`book.ErrDenied` — NEVER silently downgrade to unconfined plain `pi`!).
       - Existing `codex`, `pi`, and `auto` policies remain 100% backward-compatible for all existing tests.
     - **Opt-In Fleet Activation (`W15A-R2-02`):**
       - Update `v3/ops/cutover/fleet-prod.json` and `v3/ops/cutover/generate-fleet.sh` to:
         1. Use canonical `bin_rel: ".local/bin/dfc"` and `pi_runner_bin_rel: ".agents/bin/pi-runner"` (emitting both `pi_runner_bin` and compat `pi_codex_bin`),
         2. Explicitly opt `darkfactory` (non-hardened `feature` project) into `"codex_backend": "pi-persistent"` so real `dfc` heavy/feature worker tasks on `darkfactory` activate confined `pi-persistent`, while `quick` and read-only `5A`/`5B` review runs stay non-persistent (`bwrap-ro` `pi-runner`) and `hardened` projects (`hilbert-agent`, `personal-intel`) remain strictly `"codex"`!
     - **Worker `AGENT_CATALOG_ROOT` Propagation (`W15A-R2-03`):**
       - In `v3/internal/runtime/core.go` (`launchEnv`), when host `$HOME/.local/share/agent-catalog` exists as a non-symlink directory, export `AGENT_CATALOG_ROOT=<host_home>/.local/share/agent-catalog` into the worker environment so isolated project-HOME compaction hooks resolve verified 40-hex catalog releases seamlessly!
  3. **Devin `"Model returned no response"` Auto-Nudge & `-race` Test Stabilization (`herdr.go`, `runtime_test.go`):**
     - In `v3/internal/runtime/herdr.go`: detect `"Model returned no response"` on `t.Job.Seat.Provider == "devin"` screens using the same bounded count-deduped mechanism (max `3` nudges, `2s` settle delay, resetting `last = time.Now()` after `hc send`).
     - In `v3/internal/runtime/runtime_test.go`: stabilize `TestHerdrWaitDevinRateLimitAutoRetry` idle timeout from `80ms` to `400ms` (with proportional mock sleep `650ms`, preserving exact `1` `hc send` and `APPROVE` assertions) and add unit tests covering:
       - `pi-persistent` confined `bwrap-rw` launch vs `ExternalSandbox=true` vs fail-closed `ErrDenied` when `pi-runner` missing or `ProfileHardened` without `ExternalSandbox`,
       - `quick` and read-only `5A`/`5B` staying non-persistent,
       - `fleet-prod.json` `darkfactory` selecting `codex_backend: "pi-persistent"` while `hardened` stays `"codex"`,
       - `launchEnv` setting `AGENT_CATALOG_ROOT`,
       - `ResolvePiRunnerBin` fallback,
       - Devin `"Model returned no response"` bounded auto-nudge.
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
     - Otherwise return a deterministic `<= 32`-character lowercase identifier `sr-<cleanPrefix>-<sha256(runID)[:8]>` (`[a-z0-9-]`, max 32 chars), preserving full `runID` in `labels["df3.run"]`.
  2. Add `ProjectHome string` and `PiRunnerBin string` to `specreview.Config` and `ExecuteRequest`, wiring `enrolled.PiRunnerBin` (alongside `enrolled.PiCodexBin`) in `v3/cmd/df3/spec_review.go` and forwarding `cfg.Home` + `cfg.PiRunnerBin` in `v3/internal/specreview/controller.go`.
  3. In `v3/internal/specreview/sandbox.go` (`Execute`):
     - Resolve OpenAI `PI_CODING_AGENT_DIR` in order: (1) explicit `os.Getenv("PI_CODING_AGENT_DIR")` if existing dir, (2) `filepath.Join(req.ProjectHome, ".pi", "agent")` if `req.ProjectHome != ""` and existing dir, (3) host `$HOME/.pi/agent` fallback.
     - Resolve wrapper binary via `runtime.ResolvePiRunnerBin(spec.PiRunnerBin, spec.PiCodexBin)`.
  4. Add unit tests in `v3/internal/specreview/specreview_test.go` verifying:
     - Long `runID` (> 32 chars) yields `len(params["name"]) <= 32` with full `runID` preserved in `labels["df3.run"]`.
     - Short `runID` (<= 32 chars) is unchanged.
     - `ProjectHome/.pi/agent` is preferred over host `$HOME/.pi/agent`.
     - `PiRunnerBin` is preferred and falls back to `PiCodexBin`.
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./internal/specreview/... ./cmd/df3/...`.

## 3. Rollback & Live Verification (`D-118`)

- **Rollback:** Serialized `ff-only` commits from isolated `dfc` worktrees; rollback via `git revert` + `make install` + restart of `df3-*` daemons + re-run `provision-cli-homes.sh` + `generate-fleet.sh`.
- **Post-Promotion Live Verification (`D-118`):**
  1. Re-install `ops/codex/hooks/post_compact_skill_restore.py` -> `~/.codex/hooks/`, `ops/pi/extensions/compaction-guard.ts` -> `~/.pi/agent/extensions/`, and `ops/bin/pi-runner` -> `~/.agents/bin/pi-runner`.
  2. Run `v3/ops/cutover/provision-cli-homes.sh` and `v3/ops/cutover/generate-fleet.sh` on `cloud-worker`; verify all project CLI homes contain `extensions/compaction-guard.ts`, `.agents/skills/{catalog-router,design-router,sdlc-router}`, `models.json`, absolute `pi-persistent`, `openai/gpt-6.3-astra-persistent`, and window-safe `reserveTokens`.
  3. Rebuild & reinstall `~/.local/bin/dfc`, restart all 4 `df3-*` daemons, confirm `/proc/<pid>/exe` parity, and verify live:
     - **Compaction E2E (Host + Isolated Worker HOME):** real `/compact` in BOTH Codex AND Pi Persistent preserves `sdlc-router` explicitly inside `darkfactory-compaction-guard.skills` (Pi) and restored skill block (Codex) with zero YAML skill warnings!
     - **`dfc` Pi Persistent Activation Proof (`W15A-R2-02`):** confirm `darkfactory` `fleet-prod.yaml` routes heavy/feature worker to confined `pi-runner --sandbox bwrap-rw --persistent` (`openai/gpt-6.3-astra-persistent`) while `quick` and read-only `5A`/`5B` reviews stay non-persistent (`bwrap-ro`).
  4. Only AFTER live compaction E2E passes in both Codex & Pi, run the 3-way head-to-head persistent benchmark (`Codex Persistent` vs `Pi Persistent` vs `Neon Persistent`).
