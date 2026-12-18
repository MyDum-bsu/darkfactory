# Wave 1.5-B Specification: `D-137` Code Narrowing, Fleet Pi-First Upgrade, `pi-codex` Compat Shim & Three Mechanical Reliability Gates

Status: active (Owner Decision `D8` recorded `2026-12-18` for `W15B-R1-01`: Owner explicitly approved full Wave 1.5-B scope — `Hardened` unchanged, `D-137` mandatory, fleet-prod `default_codex_backend="pi-persistent"` + canonical `agy_persist_bin_rel=".local/bin/agy-persistent"`, `CriticEffort="high"`, Devin reserve routing, staged live rollout per §3 runbook, and `D-116` `git push` after green L1 + cross-family L2 `book.Proof` + hygiene verification).
Owner Decisions Applied: `D-137` (`2026-12-17` — narrow `D-88` OpenAI exclusion strictly to live offensive red-team / prompt-injection fuzzing / CVE-exploit harnesses; ordinary defensive engineering code, `bwrap`, sandboxes, auth, webhooks, and code/spec reviews are permitted on OpenAI / `GPT-6.3 Astra`) + Book Owner Decision `D8` (`2026-12-18`, `ref: W15B-R1-01`, `outcome: approved`, `auth: cli_owner_key`).

## 1. Objective & Scope

Wave 1.5-B ships two disjoint parallel tickets cleanly through `dfc` (`book.Proof` on both, zero live production fleet flip overnight, zero `git push` overnight):

1. **`W15B-01` (Core Policy, Profile, Reserve Routing & Restart/Rework Resilience):**
   - **Deterministic Non-Self-Triggering `D-137` Classifier (`W15B-R1-04` closed):** Align Go `D-88` classifiers (`v3/internal/engine/quota.go` and `v3/internal/specreview/manifest.go`) with `D-137` using **structured metadata + explicit live offensive harness directories ONLY** (NO free-prose/diff-body substring scanning that self-triggers on policy docs or unit tests quoting `D-137`!):
     - Trigger `IsSecurityAudit == true` **IFF**:
       1. Structured flag `SecurityAudit == true` (on `book.Task` or any ticket in `plan.json`), **OR**
       2. Any `AllowedPaths` entry (or changed file header path in `diff`) targets an explicit live offensive harness root: `redteam/`, `red-team/`, `exploits/`, `fuzz/prompt-injection/`, or `security/offensive/`.
     - Defensive engineering paths (`ops/bin/pi-codex`, `ops/bin/pi-runner`, `v3/internal/runtime/{sandbox,bwrap}*`, `v3/internal/bridge/*`, `internal/sync/*`, `scripts/landlock*`, `docs/`), `ProfileHardened` without explicit `SecurityAudit: true` or offensive harness paths, and prose/comments discussing defensive hardening or `D-137` itself ALWAYS return `IsSecurityAudit == false`.
   - **Devin Reserve/D-137 Audit Routing (`W15B-R1-03` closed):**
     - Routine non-audit tasks with `role_providers.critic: ["codex", "agy"]` run Stage 5 (`5A` + `5B`) strictly on fast primary families (`Astra Pi <-> Neon`, zero slow Devin burn on routine tasks; `SharedCriticFamily: true` when only one non-worker primary family exists).
     - Add `criticPoolForTask(role string, t book.Task, diff string) []runtime.Seat` in `v3/internal/engine/quota.go`:
       - Starts from `e.pool(role)` (falling back to `e.pool("critic")` for `spec_critic` when `RoleProviders["spec_critic"]` is unset, preserving existing behavior).
       - When `IsSecurityAudit(t, diff)` is `true`, appends any additional eligible seats from `e.pool("arbiter")` (deduplicated) so projects with `critic: ["codex", "agy"]` and `arbiter: ["devin", "codex", "agy"]` seamlessly activate their `devin` reserve seats on narrow `D-137` offensive audits (preventing `QUOTA_EMPTY` deadlock when `openai` is excluded and `worker == agy/google`!).
     - Use `e.criticPoolForTask("critic", t, "")` in `routeWorkerForTask` (so admission and execution use the exact same critic pool!) AND in `routeReviewForTask`; on non-audit `critic`/`spec_critic` calls where the primary `critic` pool returns `errQuota` (total outage of primary critic family), fall back cleanly to `e.pool("arbiter")` (still respecting `except` and `d88ExcludedFamilies`).
     - Projects that explicitly include 3 families in `critic` (such as existing `dual_review_test.go` fixtures) preserve 100% identical 3-family distinct-critic behavior.
   - **Upgrade `ProfileFeature` defaults (`v3/internal/book/profile.go`, approved via `W15B-R1-01`):** `CriticEffort: "high"` (was `"medium"`) and `MaxRework: 4` (was `2`). `ProfileHardened` stays strictly unchanged!
   - **Mechanical Gate 1 (Interrupted Read-Only L1 `check` Auto-Resume):** Fix `v3/internal/engine/reconcile.go` + `v3/internal/engine/engine.go` + `v3/internal/book/book.go` so when a host reboot or daemon restart interrupts ONLY read-only idempotent `check` run(s) on a task in `"checking"` with a clean committed `t.SHA` and a matching completed `worker` run (`Status == "ok" && Verdict == "DONE"`), `Reconcile` releases the expired lease, stops the interrupted `check` run(s), sets `t.ResumeCheckSHA = t.SHA`, and sets `t.Status = "queued"` (auto-resuming L1 `check` -> `5A+5B` -> `book.Proof` without spawning a redundant worker and without bricking the task in `waiting_owner` `red_stop`!). Preserve existing `red_stop` behavior unchanged for interrupted `worker`, `reviewing`, and `arbitrating` runs.
   - **Mechanical Gate 2 (`REWORK_LIMIT` Owner Resume — Exact `+2` Extra Worker Attempts Accounting, `W15B-R1-02` closed):**
     - Exact state-machine accounting:
       - At `REWORK_LIMIT`, `t.Rework == t.Max` (e.g. `Max == 4`, `Rework == 4` after 1 initial + 4 rework attempts = 5 failed attempts; `retry()` saw `Rework >= Max` and stopped WITHOUT incrementing `Rework`).
       - When the owner clicks Option `0` (`"Дать ещё 2 попытки"`): `Tx.Answer` sets **`t.Max += 2`** (`Max = 6`), **`t.Rework++`** (`Rework = 5`), clears `t.ResumeCheckSHA = ""`, and transitions **`t.Status = "rework"`** (preserving `t.Feedback` saved by `retry()`!).
       - Trace of exact granted attempts after `"Дать ещё 2 попытки"`:
         1. **Extra worker attempt #1** executes immediately (`Status == "rework"`, `Rework == 5`, `Max == 6`). If it fails L1/L2 -> `retry()` checks `Rework (5) < Max (6)` -> increments `Rework` to `6`, sets `Status = "rework"`.
         2. **Extra worker attempt #2** executes (`Rework == 6`, `Max == 6`). If it ALSO fails L1/L2 -> `retry()` checks `Rework (6) >= Max (6)` -> triggers `REWORK_LIMIT` again!
       - Total new worker attempts executed = **EXACTLY 2** (`Rework=5` and `Rework=6`), verified by an end-to-end multi-tick test in `dual_review_test.go` asserting exactly 2 additional worker runs execute before the next `REWORK_LIMIT`!
2. **`W15B-02` (Fleet Pi-First Config, `pi-codex` Compat Shim with Strict Env Parity & Raw-Path Linked-Worktree Space Recognition):**
   - **Deduplicate `ops/bin/pi-codex` into a Compat Shim over `ops/bin/pi-runner` with Strict Legacy Env Precedence (`W15B-R1-05` closed):**
     - In `ops/bin/pi-runner`: check ONLY the exact literal `if [ "${PI_RUNNER_COMPAT_NAME:-}" = "pi-codex" ]; then` (never interpolate arbitrary env strings!). When set:
       - Hardcode `PROG_NAME="pi-codex"`, `STAGE_PREFIX="pi-codex-stage"`, `COMPAT_LEGACY=1`, `VERSION="df3-pi-codex 1.1.0"`.
       - **Strict Legacy Env Precedence (`W15B-R1-05`):** When `COMPAT_LEGACY=1`, resolve `DEFAULT_MODEL="${PI_CODEX_MODEL:-openai/gpt-6.3-astra}"` (ignoring `PI_RUNNER_MODEL`!), and resolve OAuth env vars strictly from `PI_CODEX_OAUTH_*` (ignoring `PI_RUNNER_OAUTH_*`!), so hosts exporting both `PI_RUNNER_*` and `PI_CODEX_*` observe 100% identical legacy `pi-codex` behavior!
       - Reject `--sandbox bwrap-rw` and `--persistent` with exit `2` and `pi-codex:` error prefix.
     - Replace `ops/bin/pi-codex` (preserving Git mode `100755`) with a thin `<= 30`-line compat shim setting `PI_RUNNER_COMPAT_NAME=pi-codex` and `exec`ing sibling `"${SCRIPT_DIR}/pi-runner" "$@"`.
     - Add regression tests in `v3/cmd/df3/cutover_test.go` (or `portfolio_test.go`) covering combined `PI_RUNNER_MODEL`+`PI_CODEX_MODEL` precedence, combined `PI_RUNNER_OAUTH_*`+`PI_CODEX_OAUTH_*` precedence, and `--dry-run` compatibility matrix!
   - **Fleet Pi-First Config (`v3/ops/cutover/fleet-prod.json`, approved in `W15B-R1-01` for repo/staged rollout ONLY — NOT applied to live fleet overnight!):**
     - Set `"default_codex_backend": "pi-persistent"` (keeping hardened projects `hilbert-agent` and `personal-intel` strictly unchanged on `"codex_backend": "codex"`, and `quick` project `bsu-cabinet-skill` non-persistent via `shouldUsePiPersistent`).
     - Set `"role_providers"`:
       - `"teamlead": ["agy"]`
       - `"worker": ["codex", "agy"]`
       - `"critic": ["codex", "agy"]` (routine Stage 5 critics strictly fast `Astra Pi <-> Neon`; `devin` reserve activated automatically by `criticPoolForTask` on `D-137` offensive audits or primary outage!)
       - `"arbiter": ["devin", "codex", "agy"]`
       - `"spec_review": ["codex", "agy", "devin"]` (Stage 3 prefers `openai/gpt-6.3-astra` on non-audit specs and routes cleanly to `devin` on `D-137` offensive audits!)
   - **Mechanical Gate 3 (Linked-Worktree Space Recognition on RAW Unresolved Registry Path, `W15B-R1-06` closed):**
     - In `v3/ops/cutover/generate-fleet.sh`: preserve the **RAW registry `folder` string** (`existing.get("folder")`, BEFORE `space_path()` / `.resolve()`) in `index_spaces` / `evaluate_spaces` and pass it into `known_project_folder(p, folder, existing_machine, raw_folder="")` -> `is_linked_worktree_of(raw_folder_str, repo_path)`:
       - Require non-empty absolute `raw_folder_str`, no `".."` segments, `raw_path = pathlib.Path(raw_folder_str)`, `not raw_path.is_symlink()`, `raw_path.resolve() == raw_path` (rejecting symlinks in ANY path component!), `raw_path.is_dir()`, and `(raw_path / ".git").is_file() and not (raw_path / ".git").is_symlink()`.
       - Execute `git -C <str(raw_path)> rev-parse --path-format=absolute --git-common-dir` (`timeout=5`, `check=False`); return `True` IFF exit code is `0` and `pathlib.Path(stdout.strip()).resolve() == (repo_path.resolve() / ".git").resolve()`.
     - Add regression tests in `v3/cmd/df3/cutover_test.go` covering: (a) legitimate linked Git worktree Space folder -> auto-repairs cleanly (even when `name == ""`), (b) **symlinked Space folder pointing at a valid linked worktree -> FAILS CLOSED**, and (c) unrelated Git repo Space folder -> FAILS CLOSED!

*(Note: `v3/internal/specreview/sandbox.go` remains completely untouched in Wave 1.5-B, keeping 100% disjoint `allowed_paths` from `W15-04` / `T57`.)*

## 2. Ticket Contracts & Acceptance Criteria

### `W15B-01` · Deterministic `D-137` Classifier, Devin-Reserve Routing, `ProfileFeature` Upgrade, Auto-Resume Interrupted `check` & Exact `+2` `REWORK_LIMIT`
- **Depends on:** None
- **Allowed Paths:**
  - `v3/internal/book/book.go`
  - `v3/internal/book/actions.go`
  - `v3/internal/book/profile.go`
  - `v3/internal/book/profile_test.go`
  - `v3/internal/engine/quota.go`
  - `v3/internal/engine/quota_test.go`
  - `v3/internal/engine/reconcile.go`
  - `v3/internal/engine/engine.go`
  - `v3/internal/engine/dual_review_test.go`
  - `v3/internal/specreview/manifest.go`
  - `v3/internal/specreview/specreview_test.go`
- **Requirements:**
  1. **Deterministic Non-Self-Triggering `D-137` Classifier (`quota.go` & `manifest.go`, closes `W15B-R1-04`):**
     - Define shared offensive harness path roots ONLY: `redteam/`, `red-team/`, `exploits/`, `fuzz/prompt-injection/`, `security/offensive/`.
     - In `engine.IsSecurityAudit(t book.Task, diff string) bool`: return `true` **IFF** `t.SecurityAudit` is `true` OR any `t.AllowedPaths` entry targets an offensive harness root (or parent directory enclosing one) OR any file header path in `diff` targets an offensive harness root. Remove `t.Profile == book.ProfileHardened`, defensive `securitySurfaceRoots` (`ops/bin/pi-codex`, `sandbox`, `bwrap`, `bridge`, `internal/sync`, `landlock`), and free-text keyword scanning (`d88KeywordRe`) over `Title`/`DoD`/diff body.
     - In `specreview.IsSecurityAudit(pkt Packet) bool`: return `true` **IFF** any ticket in `pkt.Plan.Tickets` has `t.SecurityAudit == true` OR any `t.AllowedPaths` entry targets an offensive harness root. Remove `pkt.Profile == book.ProfileHardened`, defensive `isSecuritySurfacePath`, and free-text keyword scanning over `SpecBytes`/`PlanBytes`/`TicketsBytes`.
     - Preserve fail-closed `QUOTA_EMPTY` when `IsSecurityAudit` is `true` and only `openai` seats have quota.
     - Update `quota_test.go` and `specreview_test.go` proving: (a) `SecurityAudit: true` and offensive harness paths (`redteam/probe.py`, `exploits/cve_poc.sh`, `fuzz/prompt-injection/corpus.go`) return `true` and exclude `openai` fail-closed; (b) defensive paths (`ops/bin/pi-codex`, `v3/internal/runtime/sandbox.go`, `v3/internal/runtime/bwrap_linux_test.go`, `v3/internal/bridge/webhook.go`, `scripts/landlock.sh`), `ProfileHardened` without `SecurityAudit`, and specs/diffs quoting `"red-team"`/`"CVE-exploit"`/`"SSRF"` in prose return `false`.
  2. **Devin Reserve Routing (`v3/internal/engine/quota.go`, closes `W15B-R1-03`):**
     - Add `criticPoolForTask(role string, t book.Task, diff string) []runtime.Seat`: starts with `e.pool(role)` (using `e.pool("critic")` for `spec_critic` when unset); when `IsSecurityAudit(t, diff)` is `true`, appends any additional eligible seats from `e.pool("arbiter")` (deduplicated).
     - Use `e.criticPoolForTask("critic", t, "")` in `routeWorkerForTask` (keeping admission and execution aligned!) AND in `routeReviewForTask`; if a non-audit `critic`/`spec_critic` call hits `errQuota` on the primary pool, fall back cleanly to `e.pool("arbiter")` (still applying `except` and `d88ExcludedFamilies`).
     - Add unit tests in `quota_test.go` proving: with `critic: ["codex", "agy"]` and `arbiter: ["devin", "codex", "agy"]`, (a) routine `worker=codex` routes `critic`/`spec_critic` to `agy` (never `devin`), (b) routine `worker=agy` routes to `codex` (never `devin`), (c) routine fallback activates `devin` if the primary critic family has `<5%` quota, and (d) `IsSecurityAudit == true` routes `worker=agy` cleanly with `critic` = `devin/swe-2.1` (zero `QUOTA_EMPTY` deadlock!).
  3. **Upgrade `ProfileFeature` (`profile.go` & `profile_test.go`):**
     - Set `ProfileFeature.CriticEffort = "high"` and `ProfileFeature.MaxRework = 4`; keep `ProfileHardened` strictly unchanged; update `profile_test.go`.
  4. **Auto-Resume Interrupted Read-Only `check` (`book.go`, `reconcile.go`, `engine.go`, `dual_review_test.go`):**
     - Add `ResumeCheckSHA string `json:",omitempty"`` to `book.Task`.
     - In `Reconcile(spool)`: when `t.Status == "checking"`, `len(open) > 0`, EVERY `item.run.Role == "check"`, `t.SHA != ""`, `runtime.Clean(t.Worktree, t.SHA)`, AND a completed `worker` run (`r.Role == "worker" && r.Status == "ok" && r.Verdict == "DONE"`) exists for `(t.ID, t.SHA)`: release lease (`l.Token = ""`), stop open `check` run(s), set `t.ResumeCheckSHA = t.SHA`, `t.Status = "queued"`, `x.Put(t)`, and `continue` without calling `x.Ask(t, "red_stop", ...)`. Keep `red_stop` unchanged for interrupted `worker`, `reviewing`, and `arbitrating` runs.
     - In `attempt.execute(s)`: when `a.t.ResumeCheckSHA != "" && a.t.ResumeCheckSHA == a.t.SHA`: locate latest completed `worker` run for `(a.t.ID, a.t.SHA)`, clear `a.t.ResumeCheckSHA = ""` in Book, reuse `w`, `a.attemptID` (or fresh `att-...` if empty), `a.workerEvidence`, and proceed directly to `runtime.Inspect` -> L1 `check` -> `5A+5B` -> `book.Proof`. Always clear `t.ResumeCheckSHA = ""` inside `retry()` and `Tx.Answer` on rework transitions.
  5. **Exact `+2` Extra Attempts on `REWORK_LIMIT` (`actions.go`, `engine.go`, `profile_test.go`, `dual_review_test.go`, closes `W15B-R1-02`):**
     - In `engine.go` `attempt.retry(text)`: when `a.t.Rework >= a.t.Max`, save `t.Feedback = text` and `t.ResumeCheckSHA = ""` in the same transaction before calling `x.Ask(t, "decision", "REWORK_LIMIT · Исчерпаны возвраты. "+fault.Summary(text, 320)+" Дать ещё 2 попытки или остановить задачу?", false)`.
     - In `book/actions.go`: add `isReworkLimitQuestion(kind, text string) bool { return kind == "decision" && strings.HasPrefix(text, "REWORK_LIMIT · ") }`; set `Options: [{"Дать ещё 2 попытки", true}, {"Остановить задачу", false}]` in `Tx.Ask`; in `Tx.Answer`, when `isReworkLimitQuestion(q.Kind, q.Text) && choice == 0`: set `t.Max += 2`, `t.Rework++`, `t.ResumeCheckSHA = ""`, `t.Status = "rework"` (preserving `t.Feedback`!).
     - Add multi-tick test in `dual_review_test.go` proving that after hitting `REWORK_LIMIT` (`Rework == Max`), answering `choice == 0` executes **EXACTLY 2** additional worker attempts (extra attempt #1 at `Rework = oldMax+1`, extra attempt #2 after automatic rework at `Rework = oldMax+2`) before triggering `REWORK_LIMIT` again!
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./internal/book/... ./internal/engine/... ./internal/specreview/... ./internal/api/...`.

### `W15B-02` · Fleet Pi-First Config, `pi-codex` Compat Shim (Strict Env Precedence) & Raw-Path Linked-Worktree Space Recognition
- **Depends on:** None *(100% disjoint `allowed_paths` from `W15B-01`; runs in parallel!)*
- **Allowed Paths:**
  - `ops/bin/pi-runner`
  - `ops/bin/pi-codex`
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/ops/cutover/generate-fleet.sh`
  - `v3/cmd/df3/cutover_test.go`
  - `v3/cmd/df3/portfolio_test.go`
- **Requirements:**
  1. **Deduplicate `ops/bin/pi-codex` into a Compat Shim over `ops/bin/pi-runner` (`W15B-R1-05` closed):**
     - In `ops/bin/pi-runner`: check ONLY exact literal `if [ "${PI_RUNNER_COMPAT_NAME:-}" = "pi-codex" ]; then`:
       - Hardcode `PROG_NAME="pi-codex"`, `STAGE_PREFIX="pi-codex-stage"`, `COMPAT_LEGACY=1`, `VERSION="df3-pi-codex 1.1.0"`.
       - Preserve strict legacy env precedence: when `COMPAT_LEGACY=1`, read `DEFAULT_MODEL="${PI_CODEX_MODEL:-openai/gpt-6.3-astra}"` (ignoring `PI_RUNNER_MODEL`!), and inside the embedded OAuth refresh helper read ONLY `PI_CODEX_OAUTH_*` env vars (ignoring `PI_RUNNER_OAUTH_*`!). When `COMPAT_LEGACY=0`, preserve `PI_RUNNER_*` -> `PI_CODEX_*` fallback.
       - Reject `--sandbox bwrap-rw` and `--persistent` with exit `2` and `pi-codex:` error prefix when `COMPAT_LEGACY=1`.
       - Use `${PROG_NAME}` in CLI/OAuth messages and `${STAGE_PREFIX}` in `mktemp -d "${TMPDIR:-/tmp}/${STAGE_PREFIX}.XXXXXX"`.
     - Replace `ops/bin/pi-codex` (Git mode `100755`) with a `<= 30`-line compat shim resolving `SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"`, failing closed exit `2` if `"${SCRIPT_DIR}/pi-runner"` is missing/non-executable, and running `exec env PI_RUNNER_COMPAT_NAME=pi-codex "${SCRIPT_DIR}/pi-runner" "$@"`.
     - Add regression tests in `v3/cmd/df3/cutover_test.go` covering combined `PI_RUNNER_MODEL` + `PI_CODEX_MODEL` precedence, combined `PI_RUNNER_OAUTH_TOKEN_URL` + `PI_CODEX_OAUTH_TOKEN_URL` precedence, `--dry-run` parity matrix, and `--sandbox bwrap-rw` / `--persistent` rejection under `pi-codex`, plus full `go test -race -tags=bwrap ./internal/runtime/...` green!
  2. **Fleet Pi-First Config (`v3/ops/cutover/fleet-prod.json`):**
     - Set `"default_codex_backend": "pi-persistent"` (keeping hardened projects `hilbert-agent` and `personal-intel` strictly unchanged on `"codex_backend": "codex"`).
     - Set `"agy_persist_bin_rel": ".local/bin/agy-persistent"` (migrating from compat symlink `.local/bin/agy-persist` to the canonical installed binary `.local/bin/agy-persistent`).
     - Per Owner directive (`2026-12-18 07:18 UTC`, Devin retired from active pools after Devin Free downgrade): set `"role_providers"."critic": ["codex", "agy"]`, `"role_providers"."arbiter": ["codex", "agy"]`, and `"role_providers"."spec_review": ["codex", "agy"]` (keeping `criticPoolForTask` arbiter-reserve logic intact in `W15B-01` for upcoming OpenCode / Antigravity Opus seats).
  3. **Raw-Path Linked-Worktree Space Recognition (`v3/ops/cutover/generate-fleet.sh`, closes `W15B-R1-06`):**
     - Preserve the raw unresolved `existing.get("folder")` string in `index_spaces` / `evaluate_spaces` and pass it into `known_project_folder(p, folder, existing_machine, raw_folder="")`.
     - Implement `is_linked_worktree_of(raw_folder_str, repo_path)`:
       - Require non-empty absolute `raw_folder_str` with no `".."` segments, `raw_path = pathlib.Path(raw_folder_str)`, `not raw_path.is_symlink()`, `raw_path.resolve() == raw_path` (rejecting symlinks in ANY path component!), `raw_path.is_dir()`, and `(raw_path / ".git").is_file() and not (raw_path / ".git").is_symlink()`.
       - Execute `git -C <str(raw_path)> rev-parse --path-format=absolute --git-common-dir` (`timeout=5`, `check=False`); return `True` IFF exit code is `0` and `pathlib.Path(stdout.strip()).resolve() == (repo_path.resolve() / ".git").resolve()`.
     - Add regression tests in `v3/cmd/df3/cutover_test.go` and `v3/cmd/df3/portfolio_test.go` verifying: (a) legitimate linked Git worktree Space folder auto-repairs cleanly (even when `name == ""`), (b) **symlinked Space folder pointing at a valid linked worktree FAILS CLOSED**, (c) unrelated Git repo Space folder FAILS CLOSED, and (d) generated `fleet-prod.yaml` routes non-hardened projects to `pi-persistent`, keeps `hardened` projects strictly on `codex`, uses canonical `agy_persist_bin` ending in `/.local/bin/agy-persistent`, and sets `critic: ["codex", "agy"]`, `arbiter: ["codex", "agy"]`, and `spec_review: ["codex", "agy"]` (no `devin` in active pools).
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/... ./internal/runtime/... && go test -race -tags=bwrap -count=1 ./internal/runtime/...`.

## 3. Staged Rollout & Instant Rollback Runbook (Approved via Owner Decision `D8`)

Per Owner daytime confirmation (`D8`, `2026-12-18`), after both `W15B-01` and `W15B-02` achieve immutable `book.Proof`, `ff-only` integration onto `main`, and pass full offline gates (`cd v3 && make check`, `go test -race -tags=bwrap ./internal/runtime/...`), execute the staged live rollout below and verify `df3-daemon.service` live (`D-118`):

- **Stage 0 (Backup & Preflight — before flipping anything live):**
  ```bash
  cp ~/.config/df3/fleet-prod.yaml ~/.config/df3/fleet-prod.yaml.bak-pre-w15b
  cp ~/.local/bin/dfc ~/.local/bin/dfc.bak-pre-w15b
  cp ~/.agents/bin/pi-runner ~/.agents/bin/pi-runner.bak-pre-w15b
  cp ~/.agents/bin/pi-codex ~/.agents/bin/pi-codex.bak-pre-w15b
  dfc hygiene-check --repo ~/projects/darkfactory --range 9020d72f..HEAD --json
  ```
- **Stage 1 (Canary — `darkfactory` binary + `pi-runner`/`pi-codex` shim ONLY, before fleet-wide YAML regeneration):**
  ```bash
  install -m 0755 ops/bin/pi-runner ~/.agents/bin/pi-runner
  install -m 0755 ops/bin/pi-codex ~/.agents/bin/pi-codex
  ~/.agents/bin/pi-runner --version && ~/.agents/bin/pi-codex --version
  (cd v3 && make build && make install)
  systemctl --user restart df3-daemon df3-live-serve df3-hilbert-bridge df3-meter
  hc-space-doctor
  ```
  Verify canary on `darkfactory` (`dfc status --book ~/.local/state/df3-live/book.db --json`, 4/4 daemons `active`, `/proc/<pid>/exe == ~/.local/bin/dfc`, 1 canary `dfc spec-review` confirming `D-137` does NOT self-trigger on defensive specs).
- **Stage 2 (Fleet-Wide Activation — non-hardened projects to `pi-persistent`; `hardened` untouched on `codex`):**
  ```bash
  v3/ops/cutover/generate-fleet.sh --ensure-spaces
  systemctl --user restart df3-daemon
  grep -E 'project:|codex_backend:|critic:|spec_review:|arbiter:' ~/.config/df3/fleet-prod.yaml
  ```
- **Instant Rollback (< 30 seconds, zero data loss):**
  ```bash
  cp ~/.config/df3/fleet-prod.yaml.bak-pre-w15b ~/.config/df3/fleet-prod.yaml
  install -m 0755 ~/.local/bin/dfc.bak-pre-w15b ~/.local/bin/dfc
  install -m 0755 ~/.agents/bin/pi-runner.bak-pre-w15b ~/.agents/bin/pi-runner
  install -m 0755 ~/.agents/bin/pi-codex.bak-pre-w15b ~/.agents/bin/pi-codex
  systemctl --user restart df3-daemon df3-live-serve df3-hilbert-bridge df3-meter
  ```
- **Push Gate:** Explicit Owner approval after reviewing the `dfc hygiene-check --range 9020d72f..HEAD` (`0 hits`, 0 PII / 0 secrets) dump before any `git push origin main`.
