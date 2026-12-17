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

### `W15-01` · Compaction Restore Trust for `agent-catalog v2` Releases (Host + Isolated Worker Homes) & Skill YAML Fix *(LANDED via `book.Proof P25 @ 7e7d3dab`)*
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
- **Depends on:** `W15-01` *(already landed on `main` via `book.Proof P25 @ 7e7d3dab`; root ticket of `w15-a-part2`)*
- **Allowed Paths:**
  - `v3/ops/cutover/provision-cli-homes.sh`
  - `v3/cmd/df3/cutover_test.go`
- **Requirements (closes `W15A-R2-03` provisioning side & `W15A-R2-04`):**
  1. Extend `v3/ops/cutover/provision-cli-homes.sh` (preserving `python3 -I`, `umask 077`, full `O_NOFOLLOW` traversal, and bounded regular-file reads):
     - Resolve canonical Pi compaction guard source from `DF3_PI_COMPACTION_GUARD_SRC` (default `${SCRIPT_DIR}/../../../ops/pi/extensions/compaction-guard.ts`); fail closed if missing, non-regular, symlinked, or oversized.
     - Atomically provision `<project_home>/.pi/agent/extensions/compaction-guard.ts` (`0600`) with SHA-256 drift check & atomic refresh.
     - **Worker Active Router Links (`W15A-R2-03`):** Create non-symlink directory `<project_home>/.agents/skills` (`0700`). When host `$HOME/.agents/skills/<router>` (for `catalog-router`, `design-router`, `sdlc-router`) exists and resolves cleanly into a verified `$HOME/.local/share/agent-catalog/releases/<40-hex-sha>/active/<router>` directory (checked with `O_NOFOLLOW` + 40-hex SHA regex + `SKILL.md` regular file check), atomically create/refresh symlink `<project_home>/.agents/skills/<router>` pointing to that exact verified real directory! Never link outside verified 40-hex release directories. Whenever host `$HOME/.agents/skills/<router>` is absent or unverified, **unlink ANY existing symlink at `<project_home>/.agents/skills/<router>` regardless of its target prefix** so no unverified/stale router link can survive!
     - When host `$HOME/.pi/agent/models.json` exists as a bounded (`<= 65536` bytes) regular JSON file (verified via `O_NOFOLLOW`), validate JSON (and reject any explicit `contextWindow` that is non-int or `< 8192` — fail closed!) and atomically copy it to `<project_home>/.pi/agent/models.json` (`0600`). When host `models.json` is absent, if a regular worker `<project_home>/.pi/agent/models.json` already exists, STILL parse and validate it (fail closed if invalid/`< 8192`) and derive effective per-model `contextWindow` from that retained worker `models.json` before sanitizing `settings.json`!
     - When syncing `<project_home>/.pi/agent/settings.json` from host `$HOME/.pi/agent/settings.json`:
       - Preserve ONLY trusted `pi-persistent` entries from host `packages` (`"npm:pi-persistent"`, `"git:github.com/amidrent/pi-persistent"`, or a local path resolving cleanly to real directory `$HOME/projects/pi-persistent` — rewriting relative paths like `"../../projects/pi-persistent"` into canonical absolute `"$HOME/projects/pi-persistent"`). Drop all other untrusted packages and omit any object containing forbidden key `"extensions"`.
       - If `pi-persistent` is provisioned and `enabledModels` contains `"openai/gpt-6.3-astra"` without `"openai/gpt-6.3-astra-persistent"`, append `"openai/gpt-6.3-astra-persistent"`.
       - **Window-Safe `reserveTokens` Guard (`W15A-R2-04`, `W15A-R10-01`):** Parse effective per-model `contextWindow` from ALL model definitions in provisioned `models.json` matching Pi 1.10.0 (`dist/core/provider-composer.js`) defaults and inheritance:
         - First parse `providers.<provider>.models[]` (unconditionally prefixing `<provider>/<id>`, preserving any slash inside `<id>`): if `contextWindow` is omitted on a custom `models[]` entry, default to Pi's `128000` (NOT `272000`!); if explicit, fail closed if non-int or `< 8192`.
         - Next apply `providers.<provider>.modelOverrides.<id>`: if `contextWindow` is explicitly set (validate int `>= 8192`), set/override `<provider>/<id>`'s window; if `contextWindow` is omitted (e.g. a name-only override like `{"name": "Small"}`), **inherit** the underlying `<provider>/<id>` window from `models[]` (or conservative default `128000` if unknown — NEVER overwrite an existing `8192` window from `models[]` with a larger default!).
         - For top-level `compaction.reserveTokens` or an uncatalogued model with no explicit window, use conservative effective window `128000` (or `272000` only for built-in known `>= 272000` models, never preserving `>= 64000` on an uncatalogued/custom model whose Pi default is `128000`). A larger `contextWindow` inside `settings.json` MUST NEVER supersede a smaller actual `contextWindow` in provisioned `models.json` (if both are present, clamp against `min(models_win, settings_win)`).
         - Define `safe_fallback(win) = min(32768, max(1024, win // 4))`, which is GUARANTEED `> 0` AND strictly `< win / 2` for every valid window `>= 8192` (e.g. `win=272000 -> 32768`, `win=128000 -> 32000`, `win=32768 -> 8192`, `win=8192 -> 2048`). Whenever an entry's `reserveTokens` is non-int, `<= 0`, or `>= eff_win // 2`, replace it with `safe_fallback(eff_win)` (while preserving any existing valid positive sub-half `reserveTokens` satisfying `0 < rt < eff_win // 2`). Also, for EVERY model defined in provisioned `models.json` whose `contextWindow` would make either the effective global `reserveTokens` OR Pi's built-in default reserve (`16384`) `>= win // 2` (for example `contextWindow = 8192` or `32768`), ensure `compaction.modelOverrides["<provider>/<model>"].reserveTokens` is present and satisfies `0 < rt < eff_win // 2` (setting `safe_fallback(eff_win)` when missing, non-int, `<= 0`, or `>= eff_win // 2`, and preserving an existing valid positive sub-half override) — **EVEN when BOTH host `$HOME/.pi/agent/settings.json` and worker `<project_home>/.pi/agent/settings.json` are missing (including after removing a dangling symlink)**, synthesizing a clean `0600` `<project_home>/.pi/agent/settings.json` rather than returning early!
  2. Add comprehensive Go unit tests in `v3/cmd/df3/cutover_test.go` covering:
     - Provisioning and SHA-256 drift refresh of `extensions/compaction-guard.ts` (fail-closed on missing source).
     - Provisioning `<project_home>/.agents/skills/{catalog-router,design-router,sdlc-router}` symlinks into verified 40-hex release dirs, ignoring unverified/non-40-hex host targets, AND unlinking ANY pre-existing worker router symlink (even one pointing outside `$HOME/.local/share/agent-catalog/releases`) when the host router is absent or unverified.
     - Copying valid host `models.json`, rejecting symlinked `models.json`, rejecting unsupported small `contextWindow < 8192`, AND deriving effective windows from retained worker `models.json` when host `models.json` disappears (ensuring `settings.json` cannot supersede a smaller provisioned `models.json` window).
     - Rewriting relative `../../projects/pi-persistent` to absolute `$HOME/projects/pi-persistent`, dropping arbitrary packages, and adding `"openai/gpt-6.3-astra-persistent"`.
     - Clamping unsafe `reserveTokens: 400000` on default window -> safe sub-half (`<= 32768`), clamping `reserveTokens: 100000` on a custom `providers.example.models=[{id:"custom"}]` entry without `contextWindow` (Pi 1.10.0 default `128000` -> clamped to `32000`, `< 64000`), clamping `reserveTokens: 32768` on a small `32768`-token window override -> `8192` (`< 16384`), preserving an existing valid positive sub-half `reserveTokens` (e.g. `1024` on an `8192` window), inheriting the underlying `8192` window when `providers.example.modelOverrides.small={"name":"Small"}` omits `contextWindow` (`reserveTokens` clamped to `2048`), honoring slash-containing model IDs (`providers.example.models=[{id:"foo/bar"}]`), AND synthesizing safe `settings.json` (`example/small` `reserveTokens == 2048`) when BOTH host and worker `settings.json` are missing (or host link is dangling) with `models.json` defining `example/small` (`contextWindow: 8192`).
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/...`.

### `W15-03` · Confined `pi-persistent` in `dfc` Runtime, Unambiguous `pi-runner` Naming, Env Propagation & Flake Hardening
- **Depends on:** None *(disjoint `allowed_paths` from `W15-02`; runs in parallel with `W15-02` after `W15-01` `P25`)*
- **Allowed Paths:**
  - `v3/internal/runtime/persist.go`
  - `v3/internal/runtime/cli.go`
  - `v3/internal/runtime/herdr.go`
  - `v3/internal/runtime/core.go`
  - `v3/internal/runtime/submit.go`
  - `v3/internal/runtime/run.go`
  - `v3/internal/runtime/gates.go`
  - `v3/internal/runtime/runtime_test.go`
  - `v3/internal/runtime/cli_test.go`
  - `v3/internal/runtime/persist_test.go`
  - `v3/internal/runtime/pi_runner_bwrap_test.go`
  - `v3/cmd/df3/controller.go`
  - `v3/cmd/df3/portfolio_test.go`
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/ops/cutover/generate-fleet.sh`
  - `ops/bin/pi-runner`
- **Requirements (closes `W15A-R2-01`, `W15A-R2-02`, `W15A-R2-03` env side, `W15A-R3-01`, and `W15A-R4-01..05`):**
  1. **Canonical Confined `ops/bin/pi-runner` (`--sandbox bwrap-ro`, `--sandbox bwrap-rw`, `--persistent`) & Confined Linked-Worktree Commit Handoff (`W15A-R3-01`, `W15A-R4-01..03`):**
     - Create `ops/bin/pi-runner` (committed in Git with executable mode `100755` via `chmod 0755` / `git update-index --chmod=+x ops/bin/pi-runner`) as the canonical Pi sandbox wrapper (feature-parity successor to `ops/bin/pi-codex` with `pi-runner` usage/version/error prefix; `ops/bin/pi-codex` stays untouched in this batch).
     - Support `--sandbox bwrap-ro` (read-only worktree mount for Stage 3 / 5A / 5B reviews), `--sandbox bwrap-rw` (OS-level `bwrap` workspace-write isolation for workers), and `--persistent` flag forwarding to `pi` (explicitly rejecting `--persistent` combined with `--sandbox read-only` or `--sandbox bwrap-ro`).
     - **Confined Linked-Worktree Git Isolation & Reflog Safety (`W15A-R3-01` & `W15A-R4-02`):**
       - Inside `ops/bin/pi-runner --sandbox bwrap-rw`: NEVER mount the host shared `.git` directory (`$COMMON_GIT`), host `$COMMON_GIT/refs`, host `$COMMON_GIT/logs`, host `$COMMON_GIT/objects`, host `$COMMON_GIT/hooks`, host `$COMMON_GIT/config`, or sibling worktrees writable! Mount `$COMMON_GIT` strictly `--ro-bind`.
       - For a linked worktree (`<cwd>/.git` file pointing to `gitdir: $WT_GITDIR` under `$COMMON_GIT/worktrees/<wt>`), create a per-run `0700` staging area under `$STAGE_DIR/git`:
         - Seed `$STAGE_WT` with copies of `$WT_GITDIR/{HEAD,index,commondir,gitdir}` (and `logs/HEAD` if present) and mount `--bind "$STAGE_WT" "$WT_GITDIR"`.
         - Seed `$STAGE_REFS` with ONLY the base ref and this worktree's checked-out branch ref (`refs/heads/<wt_branch>`) copied from host `$COMMON_GIT/refs` (or `packed-refs`) and mount `--bind "$STAGE_REFS" "$COMMON_GIT/refs"`.
         - Seed `$STAGE_LOGS` (copying ONLY `$COMMON_GIT/logs/refs/heads/<wt_branch>` if present, creating empty parent dirs) and mount `--bind "$STAGE_LOGS" "$COMMON_GIT/logs"` — so `git commit` with `core.logAllRefUpdates=true` succeeds natively inside `bwrap-rw` while host `$COMMON_GIT/logs`, host `refs/heads/main`, and ALL host sibling `refs/heads/df3/*` remain 100% read-only/untouched on the host!
         - Create empty `$STAGE_OBJS`, export `GIT_OBJECT_DIRECTORY="$STAGE_OBJS"`, `GIT_ALTERNATE_OBJECT_DIRECTORIES="$COMMON_GIT/objects"`, and `DF3_CONFINED_GIT=1`.
         - **Explicit Environment Forwarding Across `--clearenv` (`W15A-R5-02`):** Because `bwrap` runs with `--clearenv`, `ops/bin/pi-runner --sandbox bwrap-rw` MUST explicitly validate and forward `--setenv DF3_BASE_SHA "$DF3_BASE_SHA"` (REQUIRED valid 40-hex SHA; fail closed exit `2` if missing or invalid!) AND when `AGENT_CATALOG_ROOT` is set to an existing non-symlink directory, mount `--ro-bind "$AGENT_CATALOG_ROOT" "$AGENT_CATALOG_ROOT"` and explicitly forward `--setenv AGENT_CATALOG_ROOT "$AGENT_CATALOG_ROOT"`.
         - Mount `$CWD_DIR` `--bind` (writable), immediately overlay `--ro-bind "$CWD_DIR/.git" "$CWD_DIR/.git"` so the worktree `.git` pointer file is read-only / non-unlinkable (`EROFS`/`EBUSY`) for the entire sandbox lease, mount host `pi-persistent` package dir `--ro-bind`, isolated tmp `$HOME` with staged `.pi/agent` + `.agents/skills`, and **STRICTLY bind ONLY the assigned receipt socket file (`--bind "$DF3_RUN_RECEIPT" "$DF3_RUN_RECEIPT"`, matching `ops/bin/pi-codex:1537-1539`) — NEVER bind the shared parent `terminalroot` directory (`W15A-R4-02`)!**
       - **Repository-Bound, Retry-Safe HMAC Bundle Commit Handoff & Exact Wire Bounds (`W15A-R4-01`, `W15A-R4-03`, `W15A-R5-02`):**
         - Define `MaxConfinedBundleBytes = 1 << 20` (`1,048,576` bytes raw) and raise `mailbox.listen` request `io.LimitReader` from `3<<20` to `4<<20` (`4,194,304` bytes) so double-base64 JSON encoding of a full `1 MiB` raw bundle (`~1.78 MiB` wire) fits with `>2×` headroom while rejecting `1 MiB + 1` bytes fail-closed with `BUNDLE_TOO_LARGE` on BOTH `Send` and `mailbox.listen`!
         - In `v3/internal/runtime/run.go`, `gates.go`, `herdr.go`, `submit.go`:
           - Add `GitPinned(gitDir, workTree string, args ...string) (string, error)` in `run.go` executing `gitCommand` with explicit `--git-dir <gitDir> --work-tree <workTree>` (never re-discovering `<workTree>/.git`!) and pinned variants `checkHeadPinned` / `checkReceiptPinned` / `validatePinned` (in `gates.go` / `submit.go`) that run `rev-parse HEAD`, `status --porcelain=v1 --untracked-files=all`, `symbolic-ref`, `merge-base`, `merge-tree`, and `diff --raw -z` strictly through `GitPinned(pinnedGitDir, j.Tree, ...)`.
           - Before launching the terminal (`openMailbox`), resolve and pin the worktree's exact canonical host gitdir path (`Git(t.Job.Tree, "rev-parse", "--path-format=absolute", "--git-dir")` + `filepath.EvalSymlinks` -> `pinnedGitDir`) and its expected branch ref `refs/heads/<t.Job.Branch>`.
           - Add optional `Bundle []byte` field to `Submission`.
           - In `Send(...)`, when `v.Command == "submit"` and `os.Getenv("DF3_CONFINED_GIT") == "1"` and `len(v.Bundle) == 0`: REQUIRE a valid 40-hex `DF3_BASE_SHA` env var (fail closed with fault `CONFINED_BASE_MISSING` if unset or invalid — NEVER fall back to `HEAD..HEAD`!), run `git -C <v.Dir> bundle create <tmp> <DF3_BASE_SHA>..HEAD`, verify `len(bundle) <= MaxConfinedBundleBytes` (else return fault `BUNDLE_TOO_LARGE`), attach `v.Bundle`, and remove `<tmp>`.
           - On the host inside `mailbox.listen`, bind **ALL** host Git operations (bundle verification, fetching, temp-ref cleanup, ancestry check, branch check, CAS publication, index sync, validation, and rollback) strictly to `GitPinned(pinnedGitDir, t.Job.Tree, ...)` — NEVER bare `git -C <t.Job.Tree>` (`W15A-R4-01`)! Execute in exact order:
             1. Pre-validate `v.Run == t.Job.ID`, `v.Dir == t.Job.Tree`, `v.Command == "submit"`, `t.Job.Role == "worker"`, `!t.Job.ReadOnly`, `len(v.Bundle) <= MaxConfinedBundleBytes`, `objectID.MatchString(v.SHA)`, non-empty allowed `v.Evidence` (`ModelsAllowed`), AND verify `<t.Job.Tree>/.git` resolves canonically to `pinnedGitDir` (rejecting any `.git` pointer swap with `GITDIR_TAMPERED` before touching any Git ref!).
             2. Unpack/verify `v.Bundle` on host into a temporary `0600` file (`defer os.Remove`): verify via `GitPinned(pinnedGitDir, t.Job.Tree, "bundle", "verify", tmp)` and `bundle list-heads` that the bundle's `HEAD` matches `v.SHA`, fetch ONLY that commit into private temp ref `refs/df3-handoff/<runID>` (`defer` deleting it via `GitPinned(pinnedGitDir, t.Job.Tree, "update-ref", "-d", ...)` on every exit path!), verify `GitPinned(..., "merge-base", "--is-ancestor", t.Job.SHA, v.SHA)` (strict descendant, rejecting rewrites), and verify `t.Job.Branch != ""` matches `GitPinned(..., "symbolic-ref", "--quiet", "HEAD") == "refs/heads/"+t.Job.Branch`.
             3. Execute guarded publication with **one single shared commit point** (`Atomic(path+".pending", data)`), CAS-safe index sync, and rollback on EVERY pre-commit error (`W15A-R10-02`):
                - CAS-advance ONLY `refs/heads/<t.Job.Branch>` (`GitPinned(pinnedGitDir, t.Job.Tree, "update-ref", "refs/heads/"+t.Job.Branch, v.SHA, t.Job.SHA)`), arm a `defer` rollback closure that runs `if _, rbErr := GitPinned(pinnedGitDir, t.Job.Tree, "update-ref", "refs/heads/"+t.Job.Branch, t.Job.SHA, v.SHA); rbErr == nil { _, _ = GitPinned(pinnedGitDir, t.Job.Tree, "read-tree", "--reset", t.Job.SHA) }` (NEVER calling `reset --mixed` and NEVER resetting the index if rollback CAS fails, so a concurrently advanced ref can NEVER be clobbered!), disarmed ONLY after the commit point succeeds;
                - Sync ONLY the index via `GitPinned(pinnedGitDir, t.Job.Tree, "read-tree", "--reset", v.SHA)` (never `reset --mixed`), run `t.Job.validatePinned(v, pinnedGitDir)`, re-verify `<t.Job.Tree>/.git` still resolves canonically to `pinnedGitDir` (returning `GITDIR_TAMPERED` if mutated mid-publish!), and check `ctx.Err() != nil` **immediately before** the commit point (if cancelled before `Atomic`, abort and trigger the rollback closure without writing `.pending` or accepting!).
                - **Single Commit Point (`Atomic(path+".pending", data)`):** once `Atomic(path+".pending", data)` returns `nil`, set `committed = true` (disarming rollback). From that moment on, even if `ctx` cancels concurrently: (a) `mailbox.listen` MUST NOT overwrite `err` with `ctx.Err()` (`if !committed && ctx.Err() != nil { err = ctx.Err() }`), MUST reply `reply.OK = true`, and MUST deliver `m.accepted <- result`; AND (b) `herdr.go` (`wait` / `interact` / `finish`) MUST check `m.accepted` and any valid persisted `path+".pending"` receipt BEFORE recording `TIMEOUT` or deleting `.pending`, so a post-commit cancellation retains and reconciles the committed receipt instead of rejecting or discarding it! Because every step — including `read-tree --reset`, `validatePinned`, temp-ref cleanup, and CAS-guarded rollback — uses `GitPinned(pinnedGitDir, t.Job.Tree, ...)`, even a mid-publish `.git` mutation, concurrent ref advance, cancellation, or `index.lock` failure maintains exact two-sided atomicity!
         - Export `DF3_BASE_SHA = j.SHA` in `core.go` `launchEnv`.
  2. **Unified Confinement-Preserving `pi-persistent` Routing in `dfc` (`persist.go`, `cli.go`, `core.go`, `controller.go`, `fleet-prod.json`, `generate-fleet.sh`) (closes `W15A-R2-01`, `W15A-R2-02`, `W15A-R4-04`, `W15A-R4-05`, `W15A-R5-01`):**
     - Add `CodexBackendPiPersistent = "pi-persistent"` to `ValidCodexBackend` and `VALID_CODEX_BACKENDS` in `generate-fleet.sh`, and `CodexModePiPersistent = "pi-persistent"`, `CodexModePiRunner = "pi-runner"`.
     - Add `PiRunnerBin` (`yaml:"pi_runner_bin"`, `pi_runner_bin_rel: ".agents/bin/pi-runner"`) and `ResolvePiRunnerBin(primary, legacy string) (string, bool)` preferring `primary` -> `legacy` (`PiCodexBin`) -> `pi-runner` -> `pi-codex`.
     - **Single Unified Eligibility Rule (`shouldUsePiPersistent(j Job) bool` — used identically by BOTH `case "pi":` AND `case "codex":`):**
       - Returns `true` **IFF** `j.Role == "worker"` AND `!j.ReadOnly` AND `j.Profile != book.ProfileQuick` AND (`j.Effort == "persistent"` OR `j.Profile == book.ProfileFeature` OR `j.Profile == book.ProfileResearch` OR `j.Profile == book.ProfileHardened`).
       - `j.Profile == book.ProfileQuick` **ALWAYS** returns `false` (regardless of `j.Effort`, including `Effort == "persistent"`!).
       - Read-only roles (`critic`, `spec_critic`, `teamlead`, `arbiter`) **ALWAYS** return `false`.
     - **Exact 4-Case Route Matrix (preserves recorded worker family — NEVER substitutes OpenAI for non-OpenAI seats! Closes `W15A-R5-01`):**
       1. **Hardened Worker (`ProfileHardened`) WITHOUT `ExternalSandbox` (`!cfg.ExternalSandbox`):**
          - For `provider: "codex"`: ALWAYS retains native `codex --sandbox workspace-write`; explicit `codex_backend: "pi-persistent"` fails closed (`book.ErrDenied`, matching `generate-fleet.sh:303`).
          - For `provider: "pi"` (including `pi/google/gemini-4-neon` or `pi/openai/gpt-6.3-astra`): MUST fail closed (`book.ErrDenied`) when `!cfg.ExternalSandbox` because hardened local workers require native workspace-write or verified external isolation!
       2. **Persistent-Eligible Worker (`shouldUsePiPersistent(j) == true`, under `provider: "pi"` OR `provider: "codex"` with `codex_backend: "pi-persistent"`):**
          - **Strict Family Attribution (`W15A-R5-01`):**
            - If `j.Seat.Family == "openai" && j.Seat.Model == "gpt-6.3-astra"`: target model is `openai/gpt-6.3-astra-persistent`, thinking `high`, with `--persistent` flag.
            - If `j.Seat.Family != "openai"` (e.g., `pi/google/gemini-4-neon`): NEVER substitute OpenAI Astra! Target model MUST stay `j.Seat.Family + "/" + j.Seat.Model` with `--thinking <effort>` (no OpenAI virtual model, preserving exact recorded `j.Seat.Family` so cross-family L2 review attribution stays 100% honest!). `ops/bin/pi-runner` MUST accept explicit `<family>/<model>` (e.g. `google/gemini-4-neon`) without forcing `openai/` prefix!
          - **With `cfg.ExternalSandbox == true` (INCLUDES `ProfileHardened`, `ProfileFeature`, and `ProfileResearch` — closes `W15A-R4-05`!):** launches interactive `pi --model <targetModel> [--persistent] --thinking <eff> -- <prompt>`, `launchMode = CodexModePiPersistent`.
          - **With `cfg.ExternalSandbox == false` (non-hardened `ProfileFeature` / `ProfileResearch` only; `ProfileHardened` is governed by Case 1):** MUST resolve `ops/bin/pi-runner` via `ResolvePiRunnerBin` and launch `<piRunnerBin> --model <targetModel> [--persistent] --thinking <eff> --cwd <j.Tree> --sandbox bwrap-rw --interactive -- <prompt>` (`launchMode = CodexModePiPersistent`); if `pi-runner` is unavailable, FAIL CLOSED (`book.ErrDenied` — NEVER silently downgrade to unconfined plain `pi`!).
       3. **Quick Worker (`j.Role == "worker"`, `j.Profile == book.ProfileQuick`, so `shouldUsePiPersistent(j) == false`):** writable, non-persistent route:
          - Under `case "codex"` (`codex_backend: "pi-persistent"` or `"auto"`): launches native writable `codex --sandbox workspace-write` (when `!cfg.ExternalSandbox`) or non-persistent `pi` (when `cfg.ExternalSandbox`), clamping native Codex `model_reasoning_effort` away from `"persistent"` (to `"high"`) and omitting `--enable goals` on `ProfileQuick`! NEVER uses `--persistent`, NEVER uses `bwrap-ro`!
          - Under `case "pi"`: launches non-persistent `pi --model <family>/<model> --thinking <effort>` without `--persistent`!
       4. **Read-Only Reviewers (`critic`, `spec_critic`, `teamlead`, `arbiter`):** NEVER uses `--persistent`:
          - Non-hardened read-only reviews under `pi-runner` use `--sandbox bwrap-ro --interactive --tools read,grep,find,ls,bash`.
          - Legacy `ProfileHardened` read-only reviews (reachable only under `ExternalSandbox=true` per `persist_test.go:358-413`) retain `--sandbox read-only --tools read,grep,find,ls` without `--interactive`/`bash`, keeping 100% compatibility with `persist_test.go:358-413` (`W15A-R4-05`)!
       - Existing `codex`, `pi`, and `auto` policies remain 100% backward-compatible with all existing tests (`cli_test.go` `TestDirectPTY` adapted to supply `PiRunnerBin` or `ExternalSandbox`/`ProfileQuick` while retaining all terminal binding assertions — closes `W15A-R4-04`!).
     - **Opt-In Fleet Activation (`W15A-R2-02`):**
       - Update `v3/ops/cutover/fleet-prod.json` and `v3/ops/cutover/generate-fleet.sh` to:
         1. Use canonical `bin_rel: ".local/bin/dfc"` and `pi_runner_bin_rel: ".agents/bin/pi-runner"` (emitting both `pi_runner_bin` and compat `pi_codex_bin`),
         2. Explicitly opt `darkfactory` (non-hardened `feature` project) into `"codex_backend": "pi-persistent"`, while keeping `hardened` projects (`hilbert-agent`, `personal-intel`) strictly `"codex"`.
     - **Worker Env Propagation (`W15A-R2-03` & `W15A-R3-01`):**
       - In `v3/internal/runtime/core.go` (`launchEnv`), export `DF3_BASE_SHA = j.SHA` and, when host `$HOME/.local/share/agent-catalog` exists as a non-symlink directory, export `AGENT_CATALOG_ROOT=<host_home>/.local/share/agent-catalog`.
  3. **Devin `"Model returned no response"` Auto-Nudge, `-race` Stabilization & Full Real `bwrap-rw` + Bundle Test Suite (`herdr.go`, `runtime_test.go`, `cli_test.go`, `persist_test.go`, `pi_runner_bwrap_test.go`):**
     - In `v3/internal/runtime/herdr.go`: detect `"Model returned no response"` on `t.Job.Seat.Provider == "devin"` screens using bounded count-deduped retries (max `3`, `2s` settle delay, resetting `last = time.Now()` after `hc send`).
     - In `v3/internal/runtime/runtime_test.go` / `cli_test.go` / `persist_test.go`: stabilize `TestHerdrWaitDevinRateLimitAutoRetry` idle timeout from `80ms` to `400ms` (with proportional mock sleep `650ms`, preserving exact `1` `hc send` and `APPROVE` assertions) and add unit tests covering:
       - Unified `shouldUsePiPersistent` across BOTH `pi` and `codex` providers, including BOTH `quick` + `effort="medium"` AND `quick` + `effort="persistent"` against the generated `darkfactory` fleet entry (proving non-persistent writable quick route omitting `persistent` & `--enable goals`!),
       - `ProfileHardened` WITH `ExternalSandbox=true` + `codex_backend: "pi-persistent"` launching Pi Persistent, `ProfileHardened` WITHOUT `ExternalSandbox` retaining native `codex` / denying explicit `pi-persistent` (and denying local `pi/google/gemini-4-neon` hardened), AND local `pi/google/gemini-4-neon` `feature` preserving `google/gemini-4-neon` without substituting OpenAI (`W15A-R5-01`),
       - Fail-closed `ErrDenied` when `pi-runner` missing on `!ExternalSandbox`,
       - `MaxConfinedBundleBytes` boundary test: exact `1 MiB` (`1,048,576` bytes) accepted and `1 MiB + 1` (`1,048,577` bytes) rejected with `BUNDLE_TOO_LARGE` on BOTH client `Send` and server `mailbox.listen`, plus fail-closed `CONFINED_BASE_MISSING` when `DF3_BASE_SHA` is missing/invalid (`W15A-R5-02`),
       - Rejected submission & cancellation atomicity (`W15A-R4-01`, `W15A-R10-02`): test (a) missing evidence, (b) simulated `index.lock` failing `read-tree --reset` post-CAS, (c) deterministic post-CAS `.git` mutation pointing `<worktree>/.git` at a separate decoy Git repo right after the initial check/CAS, (d) deterministic post-CAS concurrent ref advance where rollback `update-ref` CAS fails (preserving the newer commit without resetting it away!), (e) deterministic cancellation immediately **before** the `Atomic(.pending)` commit point (proving owned CAS rolls back to `t.Job.SHA`, no `.pending` written, no acceptance), AND (f) deterministic cancellation immediately **after** `Atomic(.pending)` succeeds (proving `mailbox.listen` replies `reply.OK == true` without reporting rejection, delivers `m.accepted`, and `herdr` retains and reconciles the committed `.pending` receipt rather than recording `TIMEOUT` or deleting `.pending`!). Verify ALL host Git operations remain bound strictly to `pinnedGitDir` (decoy repo's `HEAD` untouched!), normal post-CAS rejection restores host `refs/heads/<branch>` to `t.Job.SHA` with sibling refs untouched, returns `GITDIR_TAMPERED` (pre-submit and post-CAS), and after restoring `<worktree>/.git` a retry on the SAME lease succeeds and advances ONLY `refs/heads/<branch>`,
       - Also ensure `TestHerdrFinishKeepOffBeforeKill/pi_worker` in `v3/internal/runtime/runtime_test.go` supplies an isolated fake `PiRunnerBin` so Docker L1 (where host `~/.agents/bin/pi-runner` is absent) passes cleanly,
       - `launchEnv` exporting `AGENT_CATALOG_ROOT` and `DF3_BASE_SHA`, `ResolvePiRunnerBin` fallback, and Devin `"Model returned no response"` bounded auto-nudge.
     - In `v3/internal/runtime/pi_runner_bwrap_test.go` (`//go:build bwrap && linux`): execute a **real `ops/bin/pi-runner --sandbox bwrap-rw` linked-worktree test** with:
       1. Asserting INSIDE the real `bwrap-rw` sandbox before commit/submit that `DF3_BASE_SHA == j.SHA` and `AGENT_CATALOG_ROOT` is set and readable (and testing fail-closed exit `2` when `DF3_BASE_SHA` is missing/invalid — closes `W15A-R5-02`),
       2. An existing host branch reflog (`core.logAllRefUpdates=true`) — verifying edit + `git commit` succeeds inside `bwrap-rw` while host branch reflog stays untouched until valid `dfc submit`,
       3. Real `dfc submit` handoff advancing ONLY host `refs/heads/df3/T1` and passing `checkHead`, while attempting to overwrite/unlink `$CWD_DIR/.git` inside `bwrap-rw` fails (`EROFS`/`EBUSY`) AND host `refs/heads/main` + sibling `refs/heads/df3/T999` remain 100% unmodified even if the sandboxed process attempts to overwrite them,
       4. Two concurrent mailboxes in the same shared `terminalroot` — verifying sandboxed run A can submit to its own socket while being unable to see or unlink run B's socket!
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./internal/runtime/... ./cmd/df3/... && go test -race -tags=bwrap -count=1 -run TestPiRunnerBwrapRW ./internal/runtime/...`.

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
     - **`dfc` Pi Persistent Activation Proof (`W15A-R2-02`):** confirm `darkfactory` `fleet-prod.yaml` routes heavy/feature workers to confined `pi-runner --sandbox bwrap-rw --persistent` (`openai/gpt-6.3-astra-persistent`), routes `quick` workers to a writable non-persistent route (`codex --sandbox workspace-write` / non-persistent `pi`), and routes read-only `5A`/`5B` reviews to `pi-runner --sandbox bwrap-ro` (non-persistent).
  4. Only AFTER live compaction E2E passes in both Codex & Pi, run the 3-way head-to-head persistent benchmark (`Codex Persistent` vs `Pi Persistent` vs `Neon Persistent`).
