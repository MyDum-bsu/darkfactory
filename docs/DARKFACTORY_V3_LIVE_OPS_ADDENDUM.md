# Darkfactory v3 — Owner Live-Ops Addendum (Mandatory Pivot Before Finish)

**Owner Directive (2026-12-13, approved via quiz):**
Stop tightening the 512 KB no-bash `exchange` file-copy cage. Keep all already-verified core packages (`internal/book`, `internal/scheduler`, `internal/diagnostics`, `internal/telemetry`, `internal/htmlsnap`, `web/` Observatory) intact — do NOT rewrite them. Focus 100% of remaining effort and quota on the 5 production live-ops fixes below so `df3` actually works on real portfolio repositories on Day 1.

## 1. Real Isolated `git worktree` + Free Agents (Shima Philosophy)
- **Remove the 512 KB copied `work/` cage (`sourceAt` 512 KB cap, no-delete/no-rename ban, and no-bash/no-skills/no-MCP bans for workers/leads/critics).** Real portfolio repos (`optimization`, `armwrestling-world-model`, `darkfactory`, `moml-course`, `autoresearcher`, `music-restoration`, `lh-interview-coach`) exceed 512 KB, use Python/ML/LaTeX/Markdown/HTML/Go/Rust/TS, and require agents to read the full repo (`AGENTS.md`, skills, dependencies) and run builds/tests (`go test`, `go vet`, `pytest`, `npm test`) themselves before submitting.
- **Launch CLI agents (`codex`, `agy`, `devin`, `pi`) directly in the real isolated task `git worktree` (`--cwd <worktree>`)** on branch `df3/<task>` in the project Herdr Space.
- **Enforce safety at the perimeter and post-submit gates (not by blinding the agent):**
  - Isolated `git worktree` per task, clean env with ZERO owner secrets, ZERO bot tokens, ZERO git push/remote credentials (`GIT_ASKPASS=""`, no push authority).
  - Read-only roles (`teamlead`, `critic`, `arbiter`) MAY run read-only verification commands (`go vet`, `go test`, `pytest`, `git diff`), and controller verifies post-run that `HEAD` is unchanged and working tree is clean (or discards scratch files / runs in a detached read-only worktree).
  - Post-submit deterministic controller gates: Hygiene (0 secrets/PII, 0 retired models), Scope Fence (`warn` or `strict` per project config), independent L1, cross-family blind L2 critic, 3rd-family arbiter.
- **Stack flexibility:** Do NOT restrict `teamlead` planning to `go|rust|react19` only — allow existing Python/ML/LaTeX/Markdown/HTML projects cleanly. Apply `new-service-stack-guard` only when creating a brand-new service, not on brownfield/research/course tasks.

## 2. Deterministic CLI Submission (`df3 submit` / `df3 plan` / `df3 verdict`) + Non-Hanging Exit
- Replace fragile strict `reply.json` parsing (which discards an entire run on any extra JSON field or `null`) with deterministic CLI commands authenticated by a single-use run token/path (`DF3_RUN_TOKEN`, `DF3_RUN_RECEIPT` or local Unix socket):
  - `df3 plan --run <id> --steps-file <json>` (teamlead)
  - `df3 submit --run <id> --sha <sha> --evidence <text>` (worker — checks clean worktree, `git merge-tree` against base branch, hygiene, and prints an **actionable error** directly to stdout/stderr so the agent fixes it in the same turn!)
  - `df3 verdict --run <id> --verdict APPROVE|REQUEST_CHANGES|DEADLOCK|LIMIT [--finding "P1 ..."]` (critic / arbiter)
- Keep any JSON fallback lenient to extra informational fields (`summary`, `notes`).
- Ensure CLI invocations never hang forever waiting for interactive input (e.g., once a valid `df3 submit`/`plan`/`verdict` receipt lands for that run, cleanly terminate/finish the Herdr tab; fix `agy` / `codex` / `devin` / `pi` flags so non-interactive completion works cleanly).

## 3. Actionable Error Diagnostics + Flexible L1 / L3 / Release for Real Repos
- **Never hide real errors behind opaque strings:** Replace blanket `"df3: operation refused or unavailable"` in `cmd/df3/main.go` and generic `"Не подтверждены входы или результат"` in `engine.go` with concrete, sanitized error codes/messages (exact stage + cause: e.g., stale quota, git conflict, missing config field, L1 test failure) across stderr, Book events, and Telegram `#Alerts`/`#Needs-You` (still scrubbed by `book.Sensitive` so zero secrets/tokens leak).
- **Flexible L1 & optional L3:** Allow each project in `fleet.yaml` to configure either structured per-file checks (`files:`) OR a project test command (`l1_cmd`, e.g. `go test ./...`, `pytest -q`, `npm test`) with timeout and exit/output capture. Support an optional `l3_cmd` / visual preview artifact hook for UI projects so desktop+mobile screenshots/preview URLs attach cleanly to `#Needs-You` / Observatory.
- **Flexible `release/native.go`:**
  - Do NOT require GitHub repository slug to equal `project_id` literally (`armwrestling` -> `MyDum-bsu/armwrestling-world-model` must be allowed via explicit `remote` URL in config).
  - Support smoke verification via HTTP 200 health URL OR executable smoke hook in addition to JSON `/version` (existing repos do not expose `/version` yet).
  - Keep `Publish: false` hard-locked for `personal-intel` and `moml-course`, exact SHA verification, and rollback + 1x bounded `d-fix`.

## 4. Unified Multi-Project Portfolio (`df3 run --portfolio`) + Live 2-Min Quota Collector + Production Telegram UX
- **Portfolio scheduler:** Add `df3 run --portfolio --fleet <fleet.yaml> --book <book.db>` so ONE daemon manages all 9 projects from a single manifest and single global slot/RAM queue (instead of 9 separate daemons).
- **Built-in 2-minute live quota collector:** Periodically refresh subscription quota (`codex`, `agy`, `devin`, `opencode`) into Book/quota state, with graceful per-provider fallback (never deadlock the whole factory just because one external quota file is >5m old).
- **Telegram Forum UX + CTO Bridge Readiness:**
  - `#Cockpit`: edit a single pinned status message in place (`editMessageText`) instead of spamming new posts.
  - `#Shipped`: concise human-readable card with project name, task title, short 7-char SHA, proof summary, and commit/preview link.
  - Optional `topic_projects: map[int64]string` (`topic_id -> project_id`) in Telegram config so dedicated per-project forum topics route directly to that project alongside `#Intake`.
  - Add read-only `df3 status --book <db> --json` so an external Telegram CTO agent (Hilbert/Pi) can inspect live portfolio state and enqueue via `df3 request`.

## 5. Mandatory Real Live 1-Task E2E Proof (Definition of Done)
- Do NOT finish on mocks/unit tests alone.
- Before completing, execute **1 real task** on a real local scratch/pilot Git repository on `cloud-worker` through:
  **real `hc` -> real `Codex` worker in real `git worktree` -> real `df3 submit` -> real L1 -> real blind `AGY / Gemini 4 Neon` L2 critic -> real `df3 verdict APPROVE` -> recorded in a real SQLite Book -> verified via `df3 serve` API on `:7313`**.
- Keep changes clean on `feat/darkfactory-v3-autonomous`, **NO `git push`**, **NO disruption to live v2 systemd services**, and record the exact real E2E proof + test summary in `v3/OUT_V3_RECEIPT.md`.
