# Wave 1.5-B Specification: `D-137` Code Narrowing, Fleet Pi-First Upgrade, `pi-codex` Compat Shim & Three Mechanical Reliability Gates

Status: active
Owner Decisions Applied: `D-137` (`2026-12-17` — narrow `D-88` OpenAI exclusion strictly to live offensive red-team / prompt-injection fuzzing / CVE-exploit harnesses; ordinary defensive engineering code, `bwrap`, sandboxes, auth, webhooks, and code/spec reviews are permitted on OpenAI / `GPT-6.3 Astra`), plus Owner Fleet & Reliability directives (`2026-12-17` — switch non-hardened fleet default to `pi-persistent`, raise `ProfileFeature` critic effort & rework cap, demote `devin` from `feature` critic to `arbiter`, deduplicate `pi-codex` into a compat shim over `pi-runner`, and close two live operational bugs caught during Wave 1.5-A).

## 1. Objective & Scope

Wave 1.5-B ships two disjoint parallel tickets cleanly through `dfc` (`book.Proof` on both):

1. **`W15B-01` (Core Policy, Profile & Restart/Rework Resilience):**
   - Align Go `D-88` classifiers (`v3/internal/engine/quota.go` and `v3/internal/specreview/manifest.go`) with Owner Decision `D-137`: keep explicit `SecurityAudit: true` and live offensive red-team / prompt-injection fuzzing / CVE-exploit harness triggers fail-closed (`exclude openai`), while stopping false-positive `D-88` triggers on ordinary defensive engineering paths (`ops/bin/pi-codex`, `v3/internal/runtime/{sandbox,bwrap}*`, `v3/internal/bridge/*`, `internal/sync/*`, `scripts/landlock*`), defensive prose (`"block SSRF"`, `"defend against prompt-injection"`, `"patch CVE-2026-12345"`), and `ProfileHardened` tasks without an explicit offensive audit flag/keyword.
   - Upgrade `ProfileFeature` defaults in `v3/internal/book/profile.go`: `CriticEffort: "high"` (was `"medium"`) and `MaxRework: 4` (was `2`, which caused real Wave 1.5-A tasks to hit `REWORK_LIMIT` after one L1 + one thorough blind critic round).
   - **Mechanical Gate 1 (Interrupted Read-Only L1 `check` Auto-Resume):** Fix `v3/internal/engine/reconcile.go` + `v3/internal/engine/engine.go` + `v3/internal/book/book.go` so when a host reboot or daemon restart interrupts ONLY read-only idempotent `check` run(s) on a task in `"checking"` with a clean committed `t.SHA` (and matching completed `worker` run), `Reconcile` releases the expired lease, marks the interrupted `check` run(s) `"stopped"`, records `t.ResumeCheckSHA = t.SHA`, and transitions `t.Status = "queued"` (auto-resuming L1 `check` -> `5A+5B` -> `book.Proof` without spawning a redundant worker and without bricking the task in `waiting_owner` `red_stop`!). Preserve existing `red_stop` behavior unchanged for interrupted `worker`, `reviewing`, and `arbitrating` runs.
   - **Mechanical Gate 2 (`REWORK_LIMIT` Owner Resume Option):** Fix `v3/internal/book/actions.go` + `v3/internal/engine/engine.go` so `REWORK_LIMIT` questions (`kind == "decision"` with `"REWORK_LIMIT · "` prefix, preserving 100% compatibility with `Book.EventsSince` / `/api/factory-events` `"rework_limit"` projection) save the latest rejection feedback onto `t.Feedback`, present `[{"Дать ещё 2 попытки", true}, {"Остановить задачу", false}]`, and when the owner chooses option `0` (`"Дать ещё 2 попытки"`), bump `t.Max += 2`, increment `t.Rework++`, and transition `t.Status = "rework"` (instead of permanently marking the task `"failed"`!).
2. **`W15B-02` (Fleet Pi-First Default, Devin Demotion to Arbiter, `pi-codex` Compat Shim & Linked-Worktree Space Recognition):**
   - Deduplicate the 1,620-line `ops/bin/pi-codex` script into a thin `100755` compatibility shim (`exec`ing sibling `ops/bin/pi-runner` with fixed `PI_RUNNER_COMPAT_NAME=pi-codex`), updating `ops/bin/pi-runner` to honor ONLY the exact literal `PI_RUNNER_COMPAT_NAME=pi-codex` (setting hardcoded `PROG_NAME="pi-codex"`, `STAGE_PREFIX="pi-codex-stage"`, and rejecting `--sandbox bwrap-rw` / `--persistent` so all existing `bwrap_linux_test.go` and `persist_test.go` contracts pass unchanged).
   - Update `v3/ops/cutover/fleet-prod.json`:
     - Set `"default_codex_backend": "pi-persistent"` (hardened projects `hilbert-agent` and `personal-intel` stay explicitly `"codex"`, and `quick` project `bsu-cabinet-skill` stays non-persistent via `shouldUsePiPersistent`),
     - Update `role_providers.critic` from `["codex", "devin", "agy"]` to `["codex", "agy"]` (keeping `devin` in `arbiter: ["devin", "codex", "agy"]` and keeping `devin/swe-2.1` + `devin/claude-opus-5.5` enrolled in `seats` for arbiter & narrow `D-137` offensive audits).
   - **Mechanical Gate 3 (Linked-Worktree Space Recognition in `generate-fleet.sh`):** Update `known_project_folder` in `v3/ops/cutover/generate-fleet.sh` so on the local host (`not normalized_machine(existing_machine)`), a Herdr Space whose `folder` points to an existing linked Git worktree of `p["repo_rel"]` (regular `.git` file whose `git -C <folder> rev-parse --path-format=absolute --git-common-dir` resolves identically to `(home / p["repo_rel"]).resolve() / ".git"`) is recognized as a known repairable project folder (preventing `df3-daemon` fleet-wide crash-loops when a project Space temporarily drifts to one of its own linked worktrees, while STILL failing closed on unrelated repositories or symlinks!).

*(Note: `v3/internal/specreview/sandbox.go` changes — including `W15-04` and transient `Inspect` RPC retries — are deliberately kept out of Wave 1.5-B so both tickets have 100% disjoint `allowed_paths` from `W15-04` / `T57`.)*

## 2. Ticket Contracts & Acceptance Criteria

### `W15B-01` · Narrow `D-88` (`D-137`), Upgrade `ProfileFeature`, Auto-Resume Interrupted `check` & `REWORK_LIMIT` +2 Option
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
  1. **Narrow `D-88` per `D-137` (`v3/internal/engine/quota.go` & `v3/internal/specreview/manifest.go`):**
     - Define identical narrow offensive regex in both packages:
       `(?i)\b(?:red-team|prompt-injection[- ]fuzz(?:ing|er)?|cve[- ]exploit[- ]harness|exploit[- ]harness|offensive[- ]red-team|live[- ]offensive)\b`
     - In `engine.IsSecurityAudit(t book.Task, diff string) bool`: return `true` **IFF** `t.SecurityAudit` is `true` OR `d88KeywordRe.MatchString(t.Title)` OR `d88KeywordRe.MatchString(t.DoD)` OR (when `diff != ""` and `d88KeywordRe.MatchString(diff)`). Remove `t.Profile == book.ProfileHardened`, `allowedPathTouchesSecuritySurface`, and `diffTouchesSecuritySurface` triggers.
     - In `specreview.IsSecurityAudit(pkt Packet) bool`: return `true` **IFF** any ticket has `t.SecurityAudit == true` OR `d88KeywordRe.MatchString(t.Title)` OR `d88KeywordRe.MatchString(t.DoD)` OR `d88KeywordRe.Match(pkt.SpecBytes)` OR `d88KeywordRe.Match(pkt.PlanBytes)` OR `d88KeywordRe.Match(pkt.TicketsBytes)`. Remove `pkt.Profile == book.ProfileHardened` and `isSecuritySurfacePath` triggers.
     - Preserve fail-closed `QUOTA_EMPTY` when `IsSecurityAudit` is `true` and only `openai` seats have quota.
     - Update `v3/internal/engine/quota_test.go` and `v3/internal/specreview/specreview_test.go` to verify BOTH: (a) `SecurityAudit: true` and live offensive harness keywords (`"red-team"`, `"prompt-injection-fuzzing"`, `"cve-exploit-harness"`, `"exploit-harness"`) still return `true` and exclude `openai` fail-closed; AND (b) ordinary defensive engineering paths (`ops/bin/pi-codex`, `v3/internal/runtime/sandbox.go`, `v3/internal/runtime/bwrap_linux_test.go`, `v3/internal/bridge/webhook.go`, `internal/sync/worker.go`, `scripts/landlock.sh`), `ProfileHardened` without offensive audit flag/keywords, and defensive prose (`"block SSRF"`, `"defend against prompt-injection"`, `"patch CVE-2026-12345"`) return `false`.
  2. **Upgrade `ProfileFeature` (`v3/internal/book/profile.go` & `profile_test.go`):**
     - Set `ProfileFeature.CriticEffort = "high"` and `ProfileFeature.MaxRework = 4`.
     - Update `v3/internal/book/profile_test.go` assertions accordingly.
  3. **Auto-Resume Interrupted Read-Only `check` (`v3/internal/book/book.go`, `v3/internal/engine/reconcile.go`, `v3/internal/engine/engine.go`, `dual_review_test.go`):**
     - Add `ResumeCheckSHA string `json:",omitempty"`` to `book.Task`.
     - In `Reconcile(spool)`: after stopping all expired `open` runs and clearing `l.Token = ""`, inspect whether:
       - `t.Status == "checking"`, AND
       - `len(open) > 0` and EVERY `item.run.Role == "check"`, AND
       - `t.SHA != ""` and `runtime.Clean(t.Worktree, t.SHA)`, AND
       - there exists a completed worker run in `x.Runs` for `(t.ID, t.SHA)` with `r.Role == "worker" && r.Status == "ok" && r.Verdict == "DONE"`.
       If ALL four hold, set `t.ResumeCheckSHA = t.SHA`, `t.Status = "queued"`, `x.Put(t)`, and `continue` (do NOT call `x.Ask(t, "red_stop", ...)`!). Otherwise keep existing `x.Ask(t, "red_stop", ...)` behavior unchanged (preserving Points 1–4 of `TestReconcileFourPointRestartAndRotation`).
     - In `attempt.execute(s)` (`v3/internal/engine/engine.go`):
       - Track whether the task entered with `a.t.ResumeCheckSHA != "" && a.t.ResumeCheckSHA == a.t.SHA && a.t.Status != "rework"` (read from `s.Tasks[a.t.ID]` before `a.prepare` changes status or check `a.t.ResumeCheckSHA` directly, clearing `a.t.ResumeCheckSHA = ""` cleanly inside `a.prepare` or right when resuming!). Note: when `scheduler.Claim` claims a `"queued"` task, it transitions `t.Status` to `"running"` before `execute(s)` starts — so check `a.t.ResumeCheckSHA != "" && a.t.ResumeCheckSHA == a.t.SHA` (and NEVER set `ResumeCheckSHA` on `"rework"`; also clear `t.ResumeCheckSHA = ""` inside `retry()` and `Answer()` whenever a task transitions to `"rework"`!).
       - When `a.t.ResumeCheckSHA != "" && a.t.ResumeCheckSHA == a.t.SHA`: search `s.Runs` for the latest completed `worker` run matching `r.Task == a.t.ID && r.Role == "worker" && r.SHA == a.t.SHA && r.Status == "ok" && r.Verdict == "DONE"`. If found, clear `a.t.ResumeCheckSHA = ""` in Book (`x.Put(a.t)`), reuse `w = matchedWorker`, `a.attemptID = w.AttemptID` (or generate a fresh `att-...` if empty), `a.workerEvidence = w.Error`, and proceed directly to `runtime.Inspect` -> diff -> L1 `check` -> `5A+5B` -> `book.Proof` without spawning a redundant worker! If no matching completed worker run exists, clear `a.t.ResumeCheckSHA = ""` and run the normal `a.call("worker", nil)` path.
  4. **`REWORK_LIMIT` Owner Resume Option (`v3/internal/book/actions.go`, `v3/internal/engine/engine.go`, `profile_test.go`, `dual_review_test.go`):**
     - In `engine.go` `attempt.retry(text)`: when `a.t.Rework >= a.t.Max`, save `t.Feedback = text` and `t.ResumeCheckSHA = ""` inside the same transaction where `x.Ask(t, "decision", "REWORK_LIMIT · Исчерпаны возвраты. "+fault.Summary(text, 320)+" Дать ещё 2 попытки или остановить задачу?", false)` is called.
     - In `book/actions.go`:
       - Add helper `isReworkLimitQuestion(kind, text string) bool { return kind == "decision" && strings.HasPrefix(text, "REWORK_LIMIT · ") }`.
       - In `Tx.Ask`: when `isReworkLimitQuestion(kind, text)`, set `q.Options = []Option{{"Дать ещё 2 попытки", true}, {"Остановить задачу", false}}`.
       - In `Tx.Answer`: when `isReworkLimitQuestion(q.Kind, q.Text) && choice == 0`: bump `t.Max += 2`, increment `t.Rework++`, clear `t.ResumeCheckSHA = ""`, and set `t.Status = "rework"` (keeping `t.Feedback` intact for the next worker run!). When `choice == 1`, `t.Status = "stopped"` as before.
     - Add unit tests in `v3/internal/book/profile_test.go` and `v3/internal/engine/dual_review_test.go` covering:
       - `TestReconcileFourPointRestartAndRotation/point5_interrupted_check_auto_resumes`: interrupted `check` run with valid completed `worker` run clears lease, stops `check`, sets `t.Status = "queued"` & `t.ResumeCheckSHA = base` with `0` open questions; subsequent `Engine.Tick` skips redundant worker and completes L1 + `5A+5B` -> `book.Proof`!
       - `REWORK_LIMIT` question has `"Дать ещё 2 попытки"` as option `0`, answering `choice == 0` bumps `t.Max` by 2, increments `t.Rework`, preserves `t.Feedback`, and sets `t.Status = "rework"`, while `choice == 1` sets `t.Status = "stopped"`.
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./internal/book/... ./internal/engine/... ./internal/specreview/... ./internal/api/...`.

### `W15B-02` · Fleet Pi-First Default, Devin Arbiter-Only, `pi-codex` Compat Shim & Linked-Worktree Space Recognition
- **Depends on:** None *(100% disjoint `allowed_paths` from `W15B-01`; runs in parallel!)*
- **Allowed Paths:**
  - `ops/bin/pi-runner`
  - `ops/bin/pi-codex`
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/ops/cutover/generate-fleet.sh`
  - `v3/cmd/df3/cutover_test.go`
  - `v3/cmd/df3/portfolio_test.go`
- **Requirements:**
  1. **Deduplicate `ops/bin/pi-codex` into a Compat Shim over `ops/bin/pi-runner`:**
     - In `ops/bin/pi-runner`: check ONLY the exact literal `if [ "${PI_RUNNER_COMPAT_NAME:-}" = "pi-codex" ]; then` (never interpolate arbitrary env strings into `mktemp` or messages!). When set:
       - Set hardcoded `PROG_NAME="pi-codex"`, `STAGE_PREFIX="pi-codex-stage"`, `COMPAT_LEGACY=1`, `VERSION="df3-pi-codex 1.1.0"`, and reject `--sandbox bwrap-rw` / `--persistent` with exit `2` and `pi-codex:` error prefix.
       - Otherwise default `PROG_NAME="pi-runner"`, `STAGE_PREFIX="pi-runner-stage"`, `COMPAT_LEGACY=0`, `VERSION="df3-pi-runner 1.0.0"`.
       - Use `${PROG_NAME}` in CLI/OAuth error messages (including the embedded Python OAuth refresh error strings via a validated constant `"pi-codex"` vs `"pi-runner"`) and `${STAGE_PREFIX}` in `mktemp -d "${TMPDIR:-/tmp}/${STAGE_PREFIX}.XXXXXX"`.
     - Replace `ops/bin/pi-codex` (preserving Git mode `100755`) with a thin compatibility shim (`<= 30` lines) resolving its own directory (`SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"`), failing closed exit `2` if `"${SCRIPT_DIR}/pi-runner"` is missing/non-executable, and running `exec env PI_RUNNER_COMPAT_NAME=pi-codex "${SCRIPT_DIR}/pi-runner" "$@"`.
     - Verify ALL `go test -race -tags=bwrap ./internal/runtime/...` tests (which invoke `ops/bin/pi-codex` AND `ops/bin/pi-runner`!) pass 100%!
  2. **Fleet Pi-First Default & Devin Demotion to Arbiter (`v3/ops/cutover/fleet-prod.json`):**
     - Set `"default_codex_backend": "pi-persistent"` (while keeping `"codex_backend": "codex"` on hardened projects `hilbert-agent` and `personal-intel`, and retaining `"codex_backend": "pi-persistent"` / default on non-hardened projects).
     - Set `"role_providers"."critic": ["codex", "agy"]` (removing `"devin"` from routine `critic` rotation while keeping `"devin"` in `"arbiter": ["devin", "codex", "agy"]` and keeping `devin/swe-2.1` + `devin/claude-opus-5.5` in `"seats"` for arbiter and narrow `D-137` offensive audits).
  3. **Linked-Worktree Space Recognition (`v3/ops/cutover/generate-fleet.sh`):**
     - Add helper `is_linked_worktree_of(folder: pathlib.Path, repo: pathlib.Path) -> bool`:
       - Verify `folder` exists, is a real directory (not a symlink), and `folder / ".git"` is a regular file (not a symlink, not a directory — the exact signature of a linked Git worktree).
       - Run `git -C <str(folder)> rev-parse --path-format=absolute --git-common-dir` (with `timeout=5`, `check=False`).
       - Return `True` IFF exit code is `0` and `pathlib.Path(stdout.strip()).resolve() == (repo.resolve() / ".git").resolve()`.
     - In `known_project_folder(p, folder, existing_machine)`: on the local machine (`not normalized_machine(existing_machine)`), ALSO return `True` if `is_linked_worktree_of(folder, home / p["repo_rel"])` is `True`.
     - Add unit tests in `v3/cmd/df3/cutover_test.go` and `v3/cmd/df3/portfolio_test.go` verifying:
       - A Herdr Space whose `folder` drifted to a legitimate linked Git worktree of an enrolled project repo (`git worktree add`) is auto-repaired cleanly by `generate-fleet.sh --ensure-spaces` (even when `name` was cleared to `""`), while a Space pointing to an unrelated Git repo STILL fails closed (`FATAL: refusing to overwrite unrelated Herdr Space`)!
       - `fleet-prod.json` and generated `fleet-prod.yaml` set `codex_backend: "pi-persistent"` on non-hardened projects (`darkfactory`, `optimization`, `armwrestling-world-model`, `autoresearcher`, `lh-interview-coach`, `music-restoration`, `agent-catalog`), keep `codex_backend: "codex"` on `hardened` projects (`hilbert-agent`, `personal-intel`), set `critic: ["codex", "agy"]`, and preserve `devin` in `arbiter` and `seats`.
- **Verification:** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/... ./internal/runtime/... && go test -race -tags=bwrap -count=1 ./internal/runtime/...`.

## 3. Rollback & Live Verification (`D-118`)

- **Rollback:** Serialized `ff-only` commits from isolated `dfc` worktrees; revert + `make install` + re-copy `ops/bin/pi-{runner,codex}` to `~/.agents/bin/` + re-run `generate-fleet.sh` + restart `df3-*` daemons.
- **Post-Promotion Live Verification (`D-118`):**
  1. Install updated `ops/bin/pi-runner` and `ops/bin/pi-codex` compat shim into `~/.agents/bin/` (verify `pi-codex --version` outputs `df3-pi-codex 1.1.0` and `pi-runner --version` outputs `df3-pi-runner 1.0.0`).
  2. Run `v3/ops/cutover/generate-fleet.sh --ensure-spaces` on `cloud-worker`; verify `~/.config/df3/fleet-prod.yaml` has `codex_backend: "pi-persistent"` for non-hardened projects, `codex_backend: "codex"` for hardened projects, and `critic: ["codex", "agy"]` / `arbiter: ["devin", "codex", "agy"]`.
  3. Rebuild & install `~/.local/bin/dfc`, restart all 4 `df3-*` daemons, confirm `/proc/<pid>/exe` parity and `hc-space-doctor` -> `DOCTOR_ALL_PASSED (0 failures)`.
  4. Verify `dfc hygiene-check` returns `0 hits` across all new commits and push to `origin/main` per `D-116`.
