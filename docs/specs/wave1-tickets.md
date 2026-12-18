# Wave 1 Atomic Ticket Graph & Host Rollout Runbooks

**Revision:** 9 (post-Stage 3 Round 8 closure — closes Subagent `R8-01` & `R8-02` + `W1-02-scope` test fence; Devin R7 & R8 already `PASS`)  
**Companion Spec:** `docs/specs/wave1-df-sdlc-catalog.md` (Revision 9)  
**Date:** 2026-12-16

---

## Execution Policy, Verified Bootstrap Route & `publish: false` Local Promotion Contract

1. **Atomic Single-Repo Worktree Tickets (`D-21`, `D-103` — Zero Unapproved Exceptions):**
   - Every Go/JS/TS code ticket targets **one repository** (`darkfactory` OR `agent-catalog`), **one cohesive subsystem**, and strictly **`<= 4` primary non-test source files** (`<= 150` mutants, `< 10` min L1).
   - Every catalog skill packaging ticket targets **one cohesive cluster or upstream source** with **`<= 4` skill packages** and independent provenance/lint verification (never mixing regular skills with complex external packages or `D-102` promotion patches).
   - **Verified Live Bootstrap (`W1-00-pre-ops` -> `W1-01-ops` -> `W1-03-ops`):**
     - `W1-00-pre-ops` commits the Stage-3-PASSED planning specs (`docs/specs/wave1-*.md`) to local `darkfactory/main`, links host `.local/share/devin/credentials.toml` into `cli/darkfactory/.local/share/devin/`, installs a temporary `0700` `~/.local/bin/devin-usage` probe helper (polled on every 2m tick by existing `collector.go:231` — zero 5m expiry — emitting `devin/swe-2.1: 100` ONLY), temporarily sets BOTH `role_providers.critic` AND `role_providers.arbiter` for `darkfactory` in live `~/.config/df3/fleet-prod.yaml` strictly to **`["devin"]`** (zero OpenAI fallback on `W1-01-bwrap` even on `DEADLOCK` per `D-88`), and verifies `df3 status --json` shows `agy/gemini-4-neon > 0` AND `devin/swe-2.1 == 100`.
     - During `W1-01-ops..W1-03-ops` (before unified code-level `D-88` activates in `W1-03-ops`), `W1-01-ops` validates ONE clean non-security `pi-codex --sandbox bwrap-ro` critic pass, and keeps `darkfactory`'s live `role_providers.critic` and `role_providers.arbiter` pinned to `["devin"]` for ALL `SecurityAudit: true` tickets (`W1-02-specreview`, `W1-03-roles-core`, `W1-03-roles-sandbox`, `W1-03-dual-policy`, `W1-03-dual-exec`), restoring full 4-family routing in `W1-03-ops` once unified code-level `D-88` is live (`R6-02`).
     - Compensating strict-scope diff audit (`git diff --name-only <base>..<proven_sha>` subset of `allowed_paths`) applies to every ticket until `W1-03-ops` activates native ticket `AllowedPaths` and Stage 3/5 enforcement.
   - **Mandatory `publish: false` Local Main Promotion Contract (`R3-12`, `R3-07` — Both Repos):**
     1. Candidate SHA `S` achieves `book.Proof` (`release.Green == true`) in `book.db` on `df3/T<N>`.
     2. Every mandatory **Candidate-SHA Pre-Merge Gate** listed in the ticket (checks outside project `l1_cmd`, e.g., `-tags=bwrap`, `v3/web` TS/Vitest/Playwright E2E, `make smoke`, 4 Herdr JS suites, candidate-built `catalog lint/eval`) runs directly against a clean checkout of exact SHA `S` and exits `0`.
     3. Operator checks strict `allowed_paths` on `<base>..S` and promotes `S` strictly via serialized `git -C <repo> checkout main && git -C <repo> merge --ff-only <S>`. If `main` moved while a parallel ticket ran, the branch MUST rebase onto new `main` and re-pass L1 + Stage 5 + pre-merge gates on the new SHA `S'` before promotion.
   - **Strict `D-102` Protected-Path Ownership (`agent-catalog`):** Workers NEVER modify `active/`, `scripts/`, or `AGENTS.md`. Workers create unified patch proposals under `docs/proposals/<ticket>/promote.patch` (+ `proposal.sha256`, zero raw broken `.md` files); Maintainer reviews the proposal diff, Owner gives 1-click `AskUserQuestion` approval for `active/` promotions, and trusted promotion runbooks (`W1-08-promote`, `W1-09b-promote`) apply `promote.patch` atomically and verify byte-for-byte SHA match.
2. **Host Rollout & Verification Runbooks (`*-ops`, `W1-13a`, `W1-13b`):**
   - Service installs, pre-staging, laptop sync/quarantine, package smokes, Mode B tests, 6/6 registry, and release audit/push NEVER write ad-hoc code commits.

---

## Canonical Dependency Graph (Exact 1:1 Edge Table Matched With Ticket Declarations Below)

Every row below is verified 1:1 against the exact `Depends on:` field of its ticket declaration (zero hidden or drawn-only edges, Kahn-acyclic across all 56 nodes):

| Phase / Track | Node ID | Exact `Depends on:` | Security / Mode | Primary Scope |
| :--- | :--- | :--- | :--- | :--- |
| **A0 · Bootstrap Prep** | `W1-00-pre-ops` | *(Stage 3 Round 9 `PASS`)* | `cloud-worker` ops | Commit passed specs + `devin-usage` + `critic`/`arbiter: ["devin"]` |
| **A1 · Bootstrap Core** | `W1-00` | `W1-00-pre-ops` | `darkfactory` (3 files) | `AGENTS.md`, `docs/lead-intake.md`, `TEAM_LEAD_ROLE_CONTRACT.md` |
| | `W1-01-quota` | `W1-00` | `darkfactory` (1 src) | Per-seat `collector.go` (`swe-2.1` free vs paid `claude-opus-5.5`) |
| | `W1-01-herdr` | `W1-01-quota` | `darkfactory` (3 src) | `cli.go`, `core.go`, `herdr.go` (`space`, `herdr.space`, `keep`, `keep --off`) |
| | `W1-01-bwrap` | `W1-01-herdr` | `darkfactory` (3 src) · **`D-88`** | `pi-codex --sandbox bwrap-ro` + `persist.go` + `-tags=bwrap` gate |
| | `W1-01-cli` | `W1-01-bwrap` | `darkfactory` (3 files) | `dfc` binary + `df3 -> dfc` + `Makefile` + `cutover-to-df3.sh` |
| | `W1-01-fleet` | `W1-01-cli` | `darkfactory` (3 src) | Project #10 `agent-catalog` + `provision-cli-homes.sh` Devin creds |
| | `W1-01-hygiene` | `W1-01-fleet` | `darkfactory` (4 src) | Export `runtime.RetiredModel` + Go-backed `dfc hygiene-check` (pinned MagicDNS/CGNAT) + wrapper |
| | `W1-01-ops` | `W1-01-hygiene` | `cloud-worker` ops | Promote + install `dfc`/`pi-codex` + `10/10` YAML + `Q5` diag + non-sec `bwrap-ro` smoke |
| **A2 · Stage 3 Core** | `W1-02-book` | `W1-01-ops` | `darkfactory` (3 src) | `CleanDocument`, append-only `Decision` + Signals, `SpecReview`, struct fields |
| | `W1-02-decide` | `W1-02-book` | `darkfactory` (3 src) | Owner-auth `dfc decide` (`serve.env` key check) + `POST /api/decide` |
| | `W1-02-specreview` | `W1-02-decide` | `darkfactory` (4 src) · **`D-88`** | `internal/specreview` + `dfc spec-review` (native `hc`, `CaseID`, `still_open`, `D-88`) |
| | `W1-02-enqueue` | `W1-02-specreview` | `darkfactory` (3 src) | `dfc enqueue` (`--fleet`, `Stage3Required=true`, manifest, single-use urgent) |
| | `W1-02-gate-policy` | `W1-02-enqueue` | `darkfactory` (4 src) | `Stage3CutoverAt` across `engine.Policy`, `controller.go`, `fleet-prod.json`, `generate-fleet.sh` |
| | `W1-02-gate-sched` | `W1-02-gate-policy` | `darkfactory` (4 src) | `Stage3Ready` across `Portfolio`, `Engine`, `scheduler/queue.go`, `quota.go` |
| | `W1-02-scope` | `W1-02-gate-sched` | `darkfactory` (4 src) | Strict `effectiveScope` (`Job.Scope` + `ticket.Scope`) + `BaseAfterDeps` + `FastTrack` submit |
| **A3 · Stage 5 Dual** | `W1-03-roles-core` | `W1-02-scope` | `darkfactory` (4 src) · **`D-88`** | `spec_critic` in `policy`/`run`/`provider`/`submit` + `5A` Job fields + `TokensKnown`/`CostKnown` |
| | `W1-03-roles-sandbox` | `W1-03-roles-core` | `darkfactory` (3 src) · **`D-88`** | `cli.go`, `sandbox.go`, `persist.go` (`5A` `--ro-bind-extra`) + `bwrap_linux_test.go` |
| | `W1-03-dual-policy` | `W1-03-roles-sandbox` | `darkfactory` (2 src) · **`D-88`** | `profile.go` 6-row matrix + `quota.go` all-stage `D-88` classifier & helpers |
| | `W1-03-dual-exec` | `W1-03-dual-policy` | `darkfactory` (3 src) · **`D-88`** | `engine.go` + `reconcile.go` + `release.go` atomic producer/validator `5A+5B` + `D-88` wiring |
| | `W1-03-ops` | `W1-03-dual-exec` | `cloud-worker` ops | Promote + regen YAML (`stage3_cutover_at` + 4-family routing) + live Stage 3 block proof |
| **A4 · Scorecard & Events** | `W1-04a` | `W1-03-ops` | `darkfactory` (4 src) | `internal/scorecard` + `dfc scorecard` + `GET /api/scorecard` + golden tests |
| | `W1-04b` | `W1-04a` | `darkfactory` Web | Web Scorecard tab + `"Darkfactory"` branding + `visual.spec.tsx` E2E gate |
| | `W1-05a` | `W1-04b` | `darkfactory` (3 src) | `book/events.go` + `internal/notify` + `/api/factory-events` + `make smoke` |
| | `W1-05b` | `W1-05a` | `darkfactory` (2 src) · **`D-88`** | Bridge strict `seq:idx` ACK + loopback `--notify-webhook` SSRF denial |
| | `W1-06-ops` | `W1-05b` | `cloud-worker` ops | Full `dfc` live cutover + real-overlap DAG E2E + isolated `18749` webhook smoke |
| **B1 · Catalog CLI** | `W1-07-stage-ops` | `W1-03-ops` | `cloud-worker` ops | Offline Go closure + 6 `$HOME/staging/` groups + Ed25519 release key |
| | `W1-07a` | `W1-07-stage-ops` | `agent-catalog` (4 src) | `go.mod`/`go.sum`, `SPEC_CATALOG_V2.md`, `schema`, `index` FTS5, v1 reads |
| | `W1-07b` | `W1-07a` | `agent-catalog` (4 src) | Pure-Go `o200k_base`, `catalog lint` (flags), `eval`, `add`, link-clean `testdata/` |
| | `W1-07c1` | `W1-07b` | `agent-catalog` (2 pkgs) · **`D-88`** | `internal/runtime` `prepare`/`run` + host capability bindings + sandboxed argv |
| | `W1-07c2` | `W1-07c1` | `agent-catalog` (3 pkgs) · **`D-88`** | `sync` (`renameat2`, quarantine, 7-harness, signed `--auto-update`) + `doctor` + 21 profiles |
| **B2 · Active & Scaffolds** | `W1-08a` | `W1-07c2` | `agent-catalog` | 4 missing cluster `INDEX.md` scaffolds + `team-lead-contract` |
| | `W1-08b-prop` | `W1-08a` | `agent-catalog` (1 dir) | `docs/proposals/w1-08/promote.patch` (3 routers, `bsu-cabinet` + `catalog.json`, `scripts/lint.py`) |
| | `W1-08-promote` | `W1-08b-prop` | `D-102` promotion | Maintainer + Owner 1-click `git apply docs/proposals/w1-08/promote.patch` |
| **B3 · External & 19 SDLC** | `W1-09a-external` | `W1-08-promote` | `agent-catalog` (2 pkgs) | `docs/VENDOR_AUDIT.md` + `avoid-ai-writing-russian` + `visual-story` + offline smokes |
| | `W1-09a-matt` | `W1-09a-external` | `agent-catalog` (4 skills) | 4 archived `matt-*` skills (`matt-grill-with-docs`, `matt-to-spec`, `matt-to-tickets`, `matt-code-review`) |
| | `W1-09a-nyx-plan` | `W1-09a-matt` | `agent-catalog` (4 skills) | 4 `nyxandro` planning skills (`feature-blueprint`, `owner-decisions`, `skill-picker`, `issue-register`) |
| | `W1-09a-nyx-ops` | `W1-09a-nyx-plan` | `agent-catalog` (4 skills) | `decision-brief`, `prod-recon`, `session-handoff`, `telegram-bot-development` |
| | `W1-09a-lancetnik` | `W1-09a-nyx-ops` | `agent-catalog` (4 skills) | 4 `Lancetnik/skills` review skills (`spec-review`, `review`, `pr-review`, `blast-radius`) |
| | `W1-09a-review-extra` | `W1-09a-lancetnik` | `agent-catalog` (3 skills) | `sparring`, `fable-review`, `code-quality` + `tests/routing-sdlc-writing.json` (all 19 SDLC + 9 RU) |
| **B4 · Canonical Clusters** | `W1-09b-design` | `W1-09a-review-extra` | `agent-catalog` (4 skills) | `library/design/` Schema 2 upgrade (`visual-skills` + 3); **DROPS `--allow-legacy-library-v1`** |
| | `W1-09b-academic` | `W1-09b-design` | `agent-catalog` (3 skills) | `library/academic/` (`bookkit-textbook`, `interview-coach-study`, `lean-verify`) |
| | `W1-09b-media` | `W1-09b-academic` | `agent-catalog` (2 skills) | `library/media/` (`manimgl-3b1b`, `mr-add-album`, music project refs) |
| | `W1-09b-research` | `W1-09b-media` | `agent-catalog` (3 skills) | `library/research/` (`deep-research`, `frontier-forecast` no-PDF, **`graphify`**) |
| | `W1-09b-writing-explicit` | `W1-09b-research` | `agent-catalog` (2 skills) | `library/writing/` explicit-only (`pohuy`, `antiplagiat`) |
| | `W1-09b-ops-core` | `W1-09b-writing-explicit` | `agent-catalog` (3 skills) | `library/ops/` core (**`session-recall`**, `colab-operator`, `workflow-worker`) |
| | `W1-09b-ops-tools` | `W1-09b-ops-core` | `agent-catalog` (2 skills) | `library/ops/` laptop tools (`install-iva`, `skill-conductor`) |
| | `W1-09b-prop` | `W1-09b-ops-tools` | `agent-catalog` (2 dirs) | `tests/routing-full-24.json` + `docs/proposals/w1-09b/promote.patch` (map + `example_id` + strict `lint.py`) |
| | `W1-09b-promote` | `W1-09b-prop` | `D-102` promotion | Maintainer + Owner 1-click `git apply docs/proposals/w1-09b/promote.patch` + full eval |
| **B5 · Fleet Sync** | `W1-10-ops` | `W1-06-ops`, `W1-09b-promote` | `cloud-worker` ops | Signed `A->B->rollback`, 6 pkg smokes, 2 timer cycles, 2 PASS Mode B + 1 blocked, 6/6 registry, Hub RB |
| | `W1-11-ops` | `W1-10-ops` | `laptop` ops | Laptop offline caches, signed `A->B->rollback`, Owner quarantine, 2 timer cycles, ZCode/OpenCode live |
| **C · Herdr & Release** | `W1-12a` | `W1-04a`, `W1-05a` | `darkfactory` Herdr | `df-status` + `factory-map` live `dfc` + remove `Snapshot undated` + 4 Herdr JS test suites |
| | `W1-12b` | `W1-12a` | `darkfactory` (2 files) | `generate-fleet.sh` `--space-machine`/`--space-home` + `cutover_test.go` |
| | `W1-12-ops` | `W1-06-ops`, `W1-12b` | `worker`+`laptop` ops | Laptop Herdr deploy + mod SHA verify + `10/10` Spaces + Hub RB + final `dfc` rebuild/restart on `W1-12b` HEAD |
| | `W1-13a` | `W1-06-ops`, `W1-10-ops`, `W1-11-ops`, `W1-12-ops` | `darkfactory` release | Multi-artifact Release Manifest + `--worktree-delta` hygiene + `D-116` push |
| | `W1-13b` | `W1-13a` | `agent-catalog` release | `.bundle` pre-audit + Release Manifest + `D-116` push + Stage 6 Acceptance Pack |

---

## Track A — `dfc` Core Tickets (`~/projects/darkfactory`)

### `W1-00-pre-ops` · Stage 3 Spec Commit & Verified Live Devin Bootstrap Prep (`cloud-worker`)
- **Type:** Host bootstrap runbook (`cloud-worker`)
- **Depends on:** Stage 3 Round 9 `PASS`
- **Scope:**
  - Commit Stage-3-PASSED `docs/specs/wave1-df-sdlc-catalog.md` and `docs/specs/wave1-tickets.md` onto local `darkfactory/main` (planning docs only, zero code edits; verified `0` hygiene hits under both 1-label and 2-label `.ts.net` + Go RE2 `book.Sensitive` + `retiredModel`) so every subsequent worktree & Docker L1 mounts them.
  - Link host `~/.local/share/devin/credentials.toml` read-only into `~/.local/state/df3-live/cli/darkfactory/.local/share/devin/credentials.toml` and verify `HOME=~/.local/state/df3-live/cli/darkfactory devin auth status` exits `0`.
  - Install a temporary `0700` read-only probe helper `~/.local/bin/devin-usage` (polled on every 2m tick by existing `collector.go:231`, emitting fresh `{"at": <now_ms>, "remaining": {"devin/swe-2.1": 100}}` strictly when `devin auth status` succeeds — zero 5m expiry, removed in `W1-01-ops`), temporarily set **BOTH** `role_providers.critic` AND `role_providers.arbiter` for `darkfactory` in live `~/.config/df3/fleet-prod.yaml` strictly to **`["devin"]`** (zero `"codex"` anywhere in `darkfactory` `role_providers`, guaranteeing zero OpenAI fallback on `W1-01-bwrap` even on `DEADLOCK` per `D-88`), restart `df3-daemon`, and confirm `df3 status --json` shows `agy/gemini-4-neon > 0`, `probe:devin == observed`, and `devin/swe-2.1 == 100`.
- **D-118 Bootstrap DoD:** Existing live `df3-daemon` is proven ready to issue genuine in-Book `book.Proof` via `agy` worker + `devin/swe-2.1` (`non-OpenAI`, zero OpenAI fallback on critic OR arbiter).

### `W1-00` · Align `AGENTS.md`, `docs/lead-intake.md` & `docs/TEAM_LEAD_ROLE_CONTRACT.md`
- **Type:** Single-repo worktree ticket (`darkfactory`, via live `df3`)
- **Depends on:** `W1-00-pre-ops`
- **Allowed Paths:** `AGENTS.md`, `docs/lead-intake.md`, `docs/TEAM_LEAD_ROLE_CONTRACT.md`
- **Scope:** Update controller authority to `dfc` + `book.db` + `D-133` (retiring legacy `board_pipeline/run-isolated.mjs` and legacy Board); add `<=60`-line `docs/TEAM_LEAD_ROLE_CONTRACT.md` binding portfolio Team Leads to `sdlc-router` + `dfc`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + Markdown link & `book.Sensitive`/`retiredModel` check (`0` hits) on exact SHA `S`.
- **Pre-Release DoD:** Real in-Book `book.Proof` (`devin/swe-2.1` L2 `APPROVE`) + strict `allowed_paths` audit + local `main` `ff-only` promote.

### `W1-01-quota` · Per-Seat `devin` Quota Collector (`swe-2.1` Free vs Paid `claude-opus-5.5`)
- **Type:** Single-repo worktree ticket (`darkfactory`, via live `df3`)
- **Depends on:** `W1-00`
- **Allowed Paths:** `v3/internal/engine/collector.go`, `v3/internal/engine/collector_test.go`
- **Scope:** Fix `collector.go` so `devin` emits per-seat observed quota: verified `devin` CLI + `credentials.toml` yields `100` for `devin/swe-2.1` ONLY (respecting `LIMIT` cooldowns), NEVER auto-granting quota to paid `devin/claude-opus-5.5` (opt-in via explicit per-seat remaining/signal only); missing CLI or credentials emits `QUOTA_UNAVAILABLE`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` verifying positive, negative (missing creds), and paid-Opus non-inheritance cases.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-01-herdr` · Herdr Visibility Labels (`herdr.space` + `space` + `keep: true`) & Clean `hc keep --off` Termination
- **Type:** Single-repo worktree ticket (`darkfactory`, via live `df3`)
- **Depends on:** `W1-01-quota`
- **Allowed Paths:** `v3/internal/runtime/cli.go`, `v3/internal/runtime/core.go`, `v3/internal/runtime/herdr.go`, `v3/internal/runtime/persist_test.go`, `v3/internal/runtime/runtime_test.go`
- **Scope:** Set `"herdr.space": t.Space`, `"space": t.Space`, and `keep: true` on EVERY Herdr terminal spawned by `dfc`; update `herdr.go:97` (`t.finish`) to run `hc keep --off` unconditionally before `hc kill` for kept terminals; update `persist_test.go:349-351` and add `herdr.go` cleanup order test.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` passing `0` failures.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-01-bwrap` · `pi-codex --sandbox bwrap-ro` & Mandatory Host `-tags=bwrap` Gate
- **Type:** Single-repo worktree ticket (`darkfactory`, via live `df3`) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-01-herdr`
- **Allowed Paths:** `ops/bin/pi-codex`, `ops/bin/install-pi-codex.sh`, `v3/internal/runtime/persist.go`, `v3/internal/runtime/persist_test.go`, `v3/internal/runtime/bwrap_linux_test.go`
- **Scope:**
  - Implement `--sandbox bwrap-ro` in `ops/bin/pi-codex`: RO worktree + RO resolved `.git` gitdir/commondir, minimal `/etc` TLS/DNS, isolated `/tmp` home, realpath binaries, strict `<=256 KiB` JSON schema validation on staged `settings.json`/`models-store.json`/`models.json` (rejecting `hooks`/`mcpServers`/`command`/`shell`/`extensions`/`preload`), provider-filtered dereferenced `auth.json` with `trap EXIT/INT/TERM` cleanup, RW ONLY to `$DF3_RUN_RECEIPT`, `--ro-bind-extra` guards, full `--clearenv` allowlist including `DF3_RUN_ID`/`DF3_RUN_RECEIPT`/`DF3_RUN_PROOF`/`GIT_NO_REPLACE_OBJECTS=1`; fail-closed if `bwrap` absent or `write`/`edit` requested. Preserve `--sandbox read-only` negative tests unchanged.
  - Route eligible non-hardened read-only `pi-codex` critics in `persist.go` to `--sandbox bwrap-ro --tools read,grep,find,ls,bash`; keep `hardened` (without `ExternalSandbox`), `worker`, and `persistent` on native `codex`.
  - Add `//go:build bwrap` real `git worktree add` namespace test suite (`bwrap_linux_test.go`) testing `EROFS` (worktree/`.git`), private-object `ENOENT` + clean structural mount parent (`R3-11`), zero host `~/.pi/agent` writeback, stripped non-target provider keys, rejected malicious config keys, live `runtime.Send` (`context` + `verdict`), temp cleanup on exit/`SIGTERM`, and missing `bwrap` fail-closed.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` AND mandatory host pre-merge gate `cd v3 && go test -race -tags=bwrap -count=1 ./internal/runtime/...` (`0` skips) on exact SHA `S`.
- **Pre-Release DoD:** Real in-Book `book.Proof` (`devin/swe-2.1` non-OpenAI L2 `APPROVE`) + host `-tags=bwrap` receipt + local `main` `ff-only` promote.

### `W1-01-cli` · Canonical `dfc` Binary, `df3 -> dfc` Compat Symlink & `make install`
- **Type:** Single-repo worktree ticket (`darkfactory`, via live `df3`)
- **Depends on:** `W1-01-bwrap`
- **Allowed Paths:** `v3/Makefile`, `v3/cmd/df3/main.go`, `v3/ops/cutover/cutover-to-df3.sh`
- **Scope:** Update `v3/Makefile` (`bin/dfc`, `bin/df3 -> dfc`, atomic `make install`), `cutover-to-df3.sh` (atomic `~/.local/bin/dfc` + `~/.local/bin/df3 -> dfc`, NEVER installing `df`), and `cmd/df3/main.go` usage/help text.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + `bash -n v3/ops/cutover/cutover-to-df3.sh`.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-01-fleet` · 10-Project Fleet Enrollment (`agent-catalog`) & Devin CLI Home Linking
- **Type:** Single-repo worktree ticket (`darkfactory`, via live `df3`)
- **Depends on:** `W1-01-cli`
- **Allowed Paths:** `v3/ops/cutover/fleet-prod.json`, `v3/ops/cutover/generate-fleet.sh`, `v3/ops/cutover/provision-cli-homes.sh`, `v3/cmd/df3/cutover_test.go`
- **Scope:** Enroll `agent-catalog` project #10 (`name: "Agent Catalog"`, valid Space ID `sp7c4e8a9b1d2f4036a5c8e1d9b2f4a6c0`, pre-`go.mod`-safe `l1_cmd`, `scope_mode: "strict"`, `publish: false`) + `devin/anthropic/claude-opus-5.5` seat in `fleet-prod.json` (do NOT emit `stage3_cutover_at` here — deferred atomically to `W1-02-gate-policy` so `KnownFields(true)` passes); add `"agent-catalog"` to `REQUIRED_PROJECTS` and support optional `spec_critic`/`spec_review` serializer keys in `generate-fleet.sh`; safely link `.local/share/devin/credentials.toml` in `provision-cli-homes.sh`; update `cutover_test.go` to assert 10 projects and Devin CLI home provisioning.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + `bash -n v3/ops/cutover/generate-fleet.sh v3/ops/cutover/provision-cli-homes.sh`.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-01-hygiene` · Export `runtime.RetiredModel`, Go-Backed `dfc hygiene-check` & `hygiene-check.sh`
- **Type:** Single-repo worktree ticket (`darkfactory`, via live `df3` — strictly 4 primary non-test source files per `D-103`)
- **Depends on:** `W1-01-fleet`
- **Allowed Paths:** `v3/internal/runtime/run.go`, `v3/cmd/df3/main.go`, `v3/cmd/df3/hygiene.go`, `v3/cmd/df3/hygiene_test.go`, `v3/ops/cutover/hygiene-check.sh`
- **Scope:** Export `runtime.RetiredModel(text string) bool` in `v3/internal/runtime/run.go` wrapping exact production `retiredModel.MatchString(text)` (`run.go:82`, preserving `TestModelProse` semantics; reserving `runtime.ModelsAllowed` strictly for model-selection / fleet-config files); implement `dfc hygiene-check --repo DIR [--range BASE..HEAD] [--worktree-delta] [--full-tree --allow-baseline-file PATH]` calling exact production `book.Sensitive`, `runtime.Inspect` (for clean Git commits), and `runtime.RetiredModel` (for repo/diff/`--worktree-delta`/`--full-tree` text scanning) plus pinned RE2 patterns: RFC 6598 CGNAT (`\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b`), Tailscale MagicDNS FQDN (`(?i)\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b`), and `.bundle` checks (`--worktree-delta` scans uncommitted staged/unstaged diffs + untracked files; optional `--full-tree` requires `--allow-baseline-file`); wrap with `v3/ops/cutover/hygiene-check.sh` (`R8-01`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` (testing repo-local `docs/specs/wave1-*.md` returns `0` hits + negative secret/retired/CGNAT/MagicDNS/`.bundle` fixtures + `--worktree-delta` vs `--full-tree`) + `bash -n v3/ops/cutover/hygiene-check.sh`.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-01-ops` · Bootstrap Live Activation on `cloud-worker`
- **Type:** Host rollout & live verification runbook (`cloud-worker`)
- **Depends on:** `W1-01-hygiene`
- **Scope:**
  - Verify local `darkfactory/main` equals promoted `W1-01-hygiene` SHA `S`; document exact `Q5` (`T11`) root cause from spool log.
  - Run `cd ~/projects/darkfactory/v3 && make build && make install` + install `~/.agents/bin/pi-codex`; verify `command -v df == /usr/bin/df`, `~/.local/bin/df3 -> dfc`, and running binary SHA-256 matches build.
  - Remove temporary `~/.local/bin/devin-usage` bootstrap probe helper; run `v3/ops/cutover/generate-fleet.sh --input v3/ops/cutover/fleet-prod.json --home "$HOME" --registry "$HOME/.local/state/herdr-core/default/docs.json" --resolve-image --use-hc-rpc --ensure-spaces --mkdirs --output ~/.config/df3/fleet-prod.yaml` and assert ALL 10 projects retain `image: "sha256:..."`.
  - Run `v3/ops/cutover/provision-cli-homes.sh` (verifying `devin auth status` in isolated CLI homes), restart `df3-daemon` (`portfolio() -> openSite() -> enroll(b, sites)` — NO `dfc import-fleet`!), verify `dfc status --json` shows `10/10` enrolled projects including `agent-catalog`, `probe:devin == observed` (`devin/swe-2.1` only, paid Opus NOT auto-granted), and ONE clean non-security live `pi-codex --sandbox bwrap-ro` critic pass (`df3.mode == "pi-codex"`, visible tab in Herdr Space).
  - **Bootstrap `D-88` Protection Window (`R6-02`):** Before executing `SecurityAudit: true` tickets (`W1-02-specreview`, `W1-03-roles-core`, `W1-03-roles-sandbox`, `W1-03-dual-policy`, `W1-03-dual-exec`), keep `darkfactory`'s live `role_providers.critic` and `role_providers.arbiter` pinned to `["devin"]` in `~/.config/df3/fleet-prod.yaml` until `W1-03-ops` activates unified code-level `D-88`!
- **D-118 Live DoD:** `dfc`, `bwrap-ro`, per-seat `devin` probe, and project #10 `agent-catalog` live-verified on `cloud-worker`.

### `W1-02-book` · `book.db` Stage 3 Schema (`CleanDocument`, Append-Only Typed `Decision` + Signals, `SpecReview` & Extended Structs)
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc`)
- **Depends on:** `W1-01-ops`
- **Allowed Paths:** `v3/internal/book/book.go`, `v3/internal/book/actions.go`, `v3/internal/book/spec_review.go`, `v3/internal/book/spec_review_test.go`
- **Scope:** Add `book.CleanDocument(text, 512 KiB)` (tested on repo-local `docs/specs/wave1-*.md` + negative fixtures); extend immutable `book.Decision` (`Kind`, `Project`, `CaseID`, `Ref`, `Outcome`, `ChoiceText`, `AuthSource`, `ExpiresAt` — keeping `book.go:157` append-only immutability 100% intact!); add `Tx.RecordOwnerDecision`, `Tx.RevokeOwnerDecision` (append-only `Signal` `decision_revoked:<ID>`), and `s.DecisionStatus(id, now)` (reading `decision_revoked:<ID>` & `decision_consumed:<ID>`); add `book.SpecReview` + `SpecFinding` (`still_open` support, canonical `CaseID` monotonicity); add new `omitempty` fields on `Task`, `Run` (`AttemptID`, `ArbiterTargetRunID`, `ManifestSHA256`, `TokensKnown`, `CostKnown`), `Lease` (`Runs`), and `Proof`, deep-cloning slices in `b.replay`/`View(0)`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` verifying replay compat, clone safety, `CleanDocument`, `book.go:157` `Decision` immutability, and Signal-based revocation/consumption invariants.
- **Pre-Release DoD:** Real in-Book `book.Proof` + strict `allowed_paths` audit + local `main` `ff-only` promote.

### `W1-02-decide` · Owner-Authenticated `dfc decide` CLI & `POST /api/decide`
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc`)
- **Depends on:** `W1-02-book`
- **Allowed Paths:** `v3/cmd/df3/main.go`, `v3/cmd/df3/decide.go`, `v3/cmd/df3/decide_test.go`, `v3/internal/api/server.go`, `v3/internal/api/server_test.go`
- **Scope:** Implement `dfc decide` (`--owner-key-file` 0600 non-symlink verification against authoritative `DF3_OWNER_KEY` loaded from host `0600` non-symlink `serve.env` adjacent to `--book` or `--expected-env-file`, plus fail-closed rejection when `DF3_RUN_ID`/`DF3_RUN_RECEIPT` is set + `--revoke`) and owner-authenticated `POST /api/decide` + `POST /api/decide/revoke` (`Tailscale-User-Login` / `DF3_OWNER_KEY` auth, recording exact `AuthSource`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` covering positive owner auth, unauthorized/symlink/wrong-perm rejection, worker-env rejection, TTL expiry, and Signal-based revocation.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-02-specreview` · Multi-Family Blind Stage 3 Controller (`v3/internal/specreview` & `dfc spec-review`)
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 4 primary source paths per `D-103`) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-02-decide`
- **Allowed Paths:** `v3/internal/specreview/`, `v3/internal/runtime/policy.go`, `v3/cmd/df3/spec_review.go`, `v3/cmd/df3/main.go`
- **Scope:** Implement `v3/internal/specreview` + `dfc spec-review [--fleet PATH]`: resolve enrolled `Repo`/`Home`/`Space`/`Seats`/`RoleProviders`/`PiCodexBin` strictly from verified `0600` fleet YAML via `readPolicy` cross-checked against `book.State.Projects[project]`; deterministic `(project, spec_path)` `CaseID` anti-reset (`SPEC_REVIEW_OPEN_CASE_EXISTS`, `SPEC_REVIEW_CONCURRENT_ROUND`, `SPEC_REVIEW_CHAIN_BROKEN`); trusted canonical `transcript_full.jsonl` & `--session-log` validation against live `max_step` (`step 215` vs `216` negative regression test -> `SESSION_LOG_INCOMPLETE`); per-doc authoring provenance from `tool_calls` + Git metadata (`AUTHOR_FAMILY_MISMATCH`, `AUTHOR_PROVENANCE_MISSING`); spawn visible Herdr tabs directly via **native `hc` RPC (`terminal.run` / `hc run --keep --label herdr.space=<spId> --label space=<spId> --bg`, calling `hc keep --off` before `hc kill` on cleanup — NEVER shelling out to `~/.local/bin/hc-space` v3.0)** with OS `bwrap --ro-bind` read-only sandboxing across all Stage 3 adapters; whole-packet `D-88` OpenAI exclusion; `still_open` handling + passing verbatim owner `Decision` `Outcome`/`ChoiceText` into reviewer prompt (checking `s.DecisionStatus`); `0600` permanent report + immutable reviewed snapshots under `~/.local/state/df3-live/spec-reviews/` + atomic `book.Run` (`ManifestSHA256`) + `book.SpecReview`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` covering all negative regressions above + Round 1 `revise` -> `dfc decide` -> Round 2 `pass` + native `hc` visibility label/launch contract test.
- **Pre-Release DoD:** Real in-Book `book.Proof` (non-OpenAI L2) + local `main` `ff-only` promote.

### `W1-02-enqueue` · Strict `dfc enqueue` Contract (Manifest Binding, DAG Validation & Single-Use Urgent Approval)
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc`)
- **Depends on:** `W1-02-specreview`
- **Allowed Paths:** `v3/internal/engine/enqueue.go`, `v3/internal/engine/enqueue_test.go`, `v3/cmd/df3/enqueue.go`, `v3/cmd/df3/main.go`
- **Scope:** Implement `dfc enqueue [--fleet PATH]` resolving enrolled `Repo`, `Seats`, and `RoleProviders` ONLY from verified `0600` fleet YAML via `readPolicy` cross-checked against `book.State.Projects[project]` (unconditionally setting `Task.Stage3Required = true` on every enqueued task without touching `Stage3CutoverAt` — owned atomically by `W1-02-gate-policy`); `strict.Object` + `DisallowUnknownFields()`, latest-round `SpecReview` & `ManifestSHA256` verification (`SPEC_REVIEW_SUPERSEDED`, `SPEC_REVIEW_STALE`), canonical digest binding `(RequestID, SpecReviewID, ManifestSHA256, FastTrackReason, UrgentDecisionID)` (`ENQUEUE_CONFLICT` on mismatch/different `--request-id`), Kahn cycle + duplicate `deps` + enrolled `worker`-pool `preferred_model` + `PlanEffort`/`ML_DSP_EXCEPTION` validation, `FAST_TRACK_SPEC_FORBIDDEN`, `hardened + fast-track` rejection, single-use Signal-recorded (`decision_consumed:<ID>`) typed/expiring/non-revoked `--urgent-decision-id` (`d.Ref == plan.PlanID`, `d.Outcome == "approved"`), and `--request-id` transition `waiting_spec_review -> active`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` covering every negative boundary above including urgent replay (`URGENT_DECISION_REUSED`), mismatch, expiry, revocation, and different `--request-id`.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-02-gate-policy` · Atomic `Stage3CutoverAt` Schema & YAML Wiring (`fleet-prod.json`, `generate-fleet.sh`, `controller.go`, `engine.Policy`)
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 4 primary source files per `D-103`)
- **Depends on:** `W1-02-enqueue`
- **Allowed Paths:** `v3/internal/engine/engine.go`, `v3/cmd/df3/controller.go`, `v3/cmd/df3/cutover_test.go`, `v3/ops/cutover/fleet-prod.json`, `v3/ops/cutover/generate-fleet.sh`
- **Scope:** Atomically add `Stage3CutoverAt int64` (`yaml:"stage3_cutover_at"`) on `engine.Policy`, wire `enrollment.policy()` in `controller.go` (`d.KnownFields(true)` compatible), set real non-zero `stage3_cutover_at` in `fleet-prod.json`, serialize `stage3_cutover_at: <int>` in `generate-fleet.sh`, define exported `engine.CanExecuteCodeTask(s, t, cutoverAt)` helper, and assert `fleet-prod.json -> generate-fleet.sh -> readPolicy` round-trip in `cutover_test.go`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + `bash -n v3/ops/cutover/generate-fleet.sh`.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-02-gate-sched` · Unbypassable Stage 3 Gate Across `Engine`, `Portfolio`, `scheduler` & `quota`
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 4 primary non-test source files per `D-103`)
- **Depends on:** `W1-02-gate-policy`
- **Allowed Paths:** `v3/internal/engine/engine.go`, `v3/internal/engine/portfolio.go`, `v3/internal/engine/quota.go`, `v3/internal/engine/profile_test.go`, `v3/internal/scheduler/queue.go`, `v3/cmd/df3/cutover_test.go`
- **Scope:** Add `Stage3Ready func(book.State, book.Task) bool` callback on `scheduler.Limits` (`Blocked: "spec_review"` when false); wire `CanExecuteCodeTask` across `engine.intake()`, `attempt.plan()`, `Engine.dispatch()`, `Portfolio.dispatch()`, `scheduler.Rank/Tick`, and `engine.execute()`; disable `L2OptionalForTrivial` in `quota.go:55` and `engine.go:868` for post-cutover tasks (`t.Stage3Required`); preserve legacy `Stage3CutoverAt == 0` tests and internal `Portfolio.dispatch -> scheduler.Rank/Tick -> engine.execute` tests in `v3/internal/engine/profile_test.go`; add the `package main` full-chain bypass test (`fleet-prod.json -> generate-fleet.sh -> readPolicy -> openSite -> Portfolio.Run/Engine.Tick`) in `v3/cmd/df3/cutover_test.go` proving raw post-cutover `--profile quick`/`feature` bypasses transition to `waiting_spec_review` (`R7-01`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd`.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-02-scope` · Strict Ticket `AllowedPaths` Across Interactive & Batch Adapters + `FastTrack` Submit Gate
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 4 primary non-test source files per `D-103`)
- **Depends on:** `W1-02-gate-sched`
- **Allowed Paths:** `v3/internal/runtime/run.go`, `v3/internal/runtime/gates.go`, `v3/internal/runtime/submit.go`, `v3/internal/engine/engine.go`, `v3/internal/runtime/runtime_test.go`, `v3/internal/engine/profile_test.go`
- **Scope:** Enforce `effectiveScope = intersectScope(Task.AllowedPaths, g.Scope)` failing closed on empty intersection of non-empty scopes; assign `effectiveScope` to BOTH `Job.Scope` and `ticket.Scope`; persist immutable `Task.BaseAfterDeps` in `attempt.prepare()` (unit-tested in `v3/internal/engine/profile_test.go`); enforce strict scope on `BaseAfterDeps..candidate_sha` whenever `len(Task.AllowedPaths) > 0`; enforce `FastTrack` submit check (`<=1` file, `<=20` lines unless `UrgentIncident`, zero binary/rename/mode-only -> `FAST_TRACK_EXCEEDED`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` testing interactive + batch scope parity, empty intersection fail-closed, `BaseAfterDeps` across rework, and all fast-track exceed boundaries.
- **Pre-Release DoD:** Real in-Book `book.Proof` + local `main` `ff-only` promote.

### `W1-03-roles-core` · `spec_critic` Role Registration, `5A` Job Context & `TokensKnown`/`CostKnown` Telemetry
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 4 primary source files per `D-103`) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-02-scope`
- **Allowed Paths:** `v3/internal/runtime/policy.go`, `v3/internal/runtime/run.go`, `v3/internal/runtime/provider.go`, `v3/internal/runtime/submit.go`, `v3/internal/runtime/runtime_test.go`
- **Scope:** Add `"spec_critic"` to `Seat.Eligible` (`policy.go`), `Batch` role regex (`run.go`), `provider.go`, and `submit.go`; extend `runtime.Job` with `SpecSnapshotPath`, `PlanSnapshotPath`, `TaskDoD`, `WorkerEvidence` delivered by `dfc context` for `5A`; add `TokensKnown` and `CostKnown` on `runtime.Result` populated faithfully by `provider.go` (separating measured zero from unmetered subscription).
- **L1 & Pre-Merge Gate:** Project `l1_cmd`.
- **Pre-Release DoD:** Real in-Book `book.Proof` (non-OpenAI L2) + local `main` `ff-only` promote.

### `W1-03-roles-sandbox` · `5A` Sandbox Sanitization, `bwrap-ro` `--ro-bind-extra` Mounts & Host `-tags=bwrap` Gate
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 3 primary source files per `D-103`) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-03-roles-core`
- **Allowed Paths:** `v3/internal/runtime/cli.go`, `v3/internal/runtime/sandbox.go`, `v3/internal/runtime/persist.go`, `v3/internal/runtime/persist_test.go`, `v3/internal/runtime/bwrap_linux_test.go`
- **Scope:** Add `"spec_critic"` in `cli.go`; update `SanitizeReviewJob` (`sandbox.go`) to strip `5A`-only fields from `5B` (`critic`) while preserving them for `5A` (`spec_critic`); update `buildPiCodexArgv` (`persist.go` + `persist_test.go`) to mount validated `SpecSnapshotPath` & `PlanSnapshotPath` via `--ro-bind-extra` for `5A` under `pi-codex --sandbox bwrap-ro`; add host-level `//go:build bwrap` test in `v3/internal/runtime/bwrap_linux_test.go` proving `5A` reads mounted snapshots cleanly (`R6-05`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` AND mandatory host pre-merge gate `cd v3 && go test -race -tags=bwrap -count=1 ./internal/runtime/...` (`0` skips) on exact SHA `S`.
- **Pre-Release DoD:** Real in-Book `book.Proof` (non-OpenAI L2) + host `-tags=bwrap` receipt + local `main` `ff-only` promote.

### `W1-03-dual-policy` · Review Matrix & All-Stage `D-88` Classifier/Routing Helpers
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 2 primary non-test source files per `D-103`) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-03-roles-sandbox`
- **Allowed Paths:** `v3/internal/book/profile.go`, `v3/internal/engine/quota.go`, `v3/internal/engine/quota_test.go`
- **Scope:** Implement the 6-row mutually exclusive review matrix in `profile.go`; implement deterministic all-stage `D-88` classifier `IsSecurityAudit(t, diff)` (checking `SecurityAudit`, `profile == "hardened"`, `AllowedPaths`, candidate diff paths & body, and title/DoD keywords) AND expose BOTH worker (`routeWorkerForTask`) AND review-role (`routeReviewForTask(role, t, diff, q, except...)`) `D-88` routing helpers excluding `Family == "openai"` (failing closed `QUOTA_EMPTY` when only `openai` has quota) in `quota.go` (`+ quota_test.go`). Does NOT prematurely tighten `release.Green` before `W1-03-dual-exec` updates `engine.go` (`R8-02`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` including 6-row matrix table test and all-stage `D-88` `IsSecurityAudit`/`routeWorkerForTask`/`routeReviewForTask` OpenAI exclusion tests.
- **Pre-Release DoD:** Real in-Book `book.Proof` (non-OpenAI L2) + local `main` `ff-only` promote.

### `W1-03-dual-exec` · Atomic `5A + 5B` Execution, `engine.go` `D-88` Wiring, Closed `release.Green` Proof Validation & Crash Reconcile
- **Type:** Single-repo worktree ticket (`darkfactory`, via `dfc` — strictly 3 primary non-test source files per `D-103`) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-03-dual-policy`
- **Allowed Paths:** `v3/internal/engine/engine.go`, `v3/internal/engine/reconcile.go`, `v3/internal/release/release.go`, `v3/internal/release/release_test.go`, `v3/internal/engine/dual_review_test.go`, `v3/internal/engine/full_lifecycle_test.go`, `v3/internal/engine/profile_test.go`
- **Scope:** Atomically update proof producer (`engine.go`), crash reconciler (`reconcile.go`), proof validator (`release.go` + `release_test.go`), and `profileHarness` `spec_critic` handling (`profile_test.go`) in ONE commit (`R8-02`): implement `e.pool("spec_critic")` fallback to `critic`; **wire ALL `engine.go` `a.call` branches (`worker`, `spec_critic`, `critic`, `arbiter`, retries, and `SharedCriticFamily` fallback — passing `git diff a.main..w.SHA` paths & body for post-worker review roles) through `quota.go`'s `D-88` helpers (`routeWorkerForTask` / `routeReviewForTask`, removing all direct `runtime.Route` bypasses for review roles)** (`R7-02`); copy `TokensKnown`/`CostKnown` to `book.Run`; stamp `AttemptID` + `Run.ManifestSHA256`; filter `job.Checks` strictly by `AttemptID`; execute concurrent `5A + 5B` with `Run.Start` at actual spawn, per-spawn `Lease.Runs` registration, isolated `excluded` copies, sibling cancel & drain, independent branch arbitration (`ArbiterTargetRunID`), `reconstructGreenProof`, intermediate explicit-dual `Proof`, Owner-approved `SharedCriticFamily` fallback (`step 301`), and `reconcile.go` across ALL `Lease.Runs`; extend `release.Green` and `release.Record` (`release.go` + `release_test.go`) to verify identical `AttemptID`, `SHA`, `ManifestSHA256`, `L2Spec`, branch-specific `ArbiterTargetRunID`, `SharedCriticFamily` (`step 301`), and full 10-field `recovery` inheritance.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` including deterministic **two-way channel barrier** test, sequential negative tests (both orders), cross-attempt check & manifest rejection tests, 4-point restart/rotation reconcile tests, updated `profile_test.go`, AND end-to-end `engine.go` `D-88` tests in `dual_review_test.go` (including a clean-titled task whose candidate diff touches `v3/internal/runtime/sandbox*` or introduces `ssrf`/`prompt-injection`, proving `5A`/`5B`/`arbiter` NEVER route to `openai` and fail closed `QUOTA_EMPTY` when only `openai` has quota).
- **Pre-Release DoD:** Real in-Book `book.Proof` (non-OpenAI L2) + local `main` `ff-only` promote.

### `W1-03-ops` · Intermediate `dfc` Activation (Enables Native Stage 3, Stage 5 & Unified `D-88` on `cloud-worker`)
- **Type:** Host rollout & live verification runbook (`cloud-worker`)
- **Depends on:** `W1-03-dual-exec`
- **Scope:** Verify promoted local `main` SHA `S`; regenerate `~/.config/df3/fleet-prod.yaml` via `generate-fleet.sh --resolve-image --use-hc-rpc` (restoring full 4-family `critic`/`arbiter` routing now that unified code-level `D-88` is active!) and assert non-zero `stage3_cutover_at` AND `image: "sha256:..."` on all 10 projects; backup prior binary, run `make build && make install`, restart `df3-daemon`, verify running binary SHA-256 matches build, AND live-verify that a post-cutover raw `dfc request --profile quick` transitions to `waiting_spec_review` (cannot bypass Stage 3).
- **D-118 Live DoD:** Native Stage 3 + Stage 5 + unified `D-88` active live on `cloud-worker`; all subsequent tickets run on full `dfc` Stage 3–5 pipeline.

### `W1-04a` · Live `Model Scorecard` Backend Package, CLI & `/api/scorecard`
- **Type:** Single-repo worktree ticket (`darkfactory`, via full `dfc` Stage 3–5 — 4 primary source files)
- **Depends on:** `W1-03-ops`
- **Allowed Paths:** `v3/internal/scorecard/`, `v3/internal/api/server.go`, `v3/internal/api/server_test.go`, `v3/cmd/df3/scorecard.go`, `v3/cmd/df3/main.go`
- **Scope:** Implement `v3/internal/scorecard` per §2.5 (`TokensKnown`/`CostKnown` null vs measured zero vs partial-known counts `known_token_runs`/`known_cost_runs`/`total_runs`, exact `Verdict == "DONE"` Attempt-1 authorship, `unattributed` bucket, explicit worker outcome counters `done_first_pass` (`done && Rework == 0`), `reworked` (`Rework > 0` across `done|failed|stopped`), `failed_without_rework` (`failed && Rework == 0`), and `stopped` (`Status == "stopped"`, overlapping `reworked` iff `Rework > 0`), latest terminal transition, cross-window attribution, `accepted_in_book` via `release.Green(state, p)` vs `intermediate_workers_done` vs `published` via `release.Verified(state, p)` with `p.At ∈ [from_ms, at_ms]`, exact 15-field `<WorkerBucket>` and 15-field `<ReviewBucket>` structs for `critic`/`spec_critic`/`arbiter`, canonical response JSON `{window, at_ms, from_ms, summary, summary_24h, summary_7d, models}` with default `7d`, `all` `from_ms=0`, HTTP `400 INVALID_WINDOW`); add read-only `dfc scorecard [--book DB] [--window 24h|7d|30d|all] [--json]` and `GET /api/scorecard?window=24h|7d|30d|all`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` with golden fixtures for every edge case above (including `stopped`, partial telemetry, `release.Green` vs `release.Verified` proof timestamp windowing, `all`, omitted/invalid `window`).
- **Pre-Release DoD:** L1 + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote. *(Wave 1 recovery note for `W1-04a` at `d4a1d023` — authorized by trusted Owner Decision `D2`: `T35` stalled on `Q13` before the `pi-codex` OAuth pre-refresh fix `21a54862` and was stopped via `Choice: 1`; `d4a1d023` landed `ff-only` on `main` via independent 3-family verification — `go test -race 16/16`, `hygiene-check: 0 hits`, `5A Devin R2 APPROVE`, `5B Codex R2 APPROVE` — recorded as an explicit Owner-approved (`D2`) off-Book recovery exception in `W1-13a`, while downstream `W1-04b` and `W1-05a` produce native in-Book `book.Proof` via `dfc`.)*

### `W1-04b` · Web Scorecard Tab, `"Darkfactory"` Branding & Playwright E2E
- **Type:** Single-repo worktree ticket (`darkfactory`, via full `dfc` Stage 3–5)
- **Depends on:** `W1-04a`
- **Allowed Paths:** `v3/web/src/`, `v3/web/checks/`, `v3/web/tests/`, `v3/web/e2e/visual.spec.tsx`
- **Scope:** Add Web Scorecard tab consuming the canonical §2.5 `GET /api/scorecard` JSON schema (`summary`, `summary_24h`, `summary_7d`, `models[].{worker,critic,spec_critic,arbiter}`, `known_token_runs`/`known_cost_runs`) displaying measured vs partial vs `"unmetered subscription"` clearly; update user-facing Web titles (`v3/web/src/main.tsx:1304` -> `"Порядок планировщика Darkfactory"`) AND `v3/web/e2e/visual.spec.tsx:219` together.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` AND mandatory candidate-SHA pre-merge gate `cd v3/web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && npm test && npm run e2e` on exact SHA `S`.
- **Pre-Release DoD:** L1 + Web TS/Vitest/Playwright E2E receipt + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-05a` · `Book.EventsSince`, `v3/internal/notify` Projection & `df3-live-serve` `/api/factory-events`
- **Type:** Single-repo worktree ticket (`darkfactory`, via full `dfc` Stage 3–5 — 3 primary source files)
- **Depends on:** `W1-04b`
- **Allowed Paths:** `v3/internal/book/events.go`, `v3/internal/book/events_test.go`, `v3/internal/notify/`, `v3/internal/api/server.go`, `v3/internal/api/server_test.go`
- **Scope:** Implement `Book.EventsSince` verifying full SHA-256 chain from genesis `seq=1` to `head_seq` + composite `seq:idx` cursor + clean empty-transaction `<head_seq>:0` bootstrap; `v3/internal/notify` deterministic fact-to-event mapping, strict single-winner per-`(task, seq)` suppression (`task_failed` > `rework_limit` > `red_stop` > `task_waiting_owner`), deterministic `(project, kind_rank, entity_id)` intra-transaction ordering, and deterministic `book.Sensitive` redaction + exact `<= 180`-rune truncation (never drops events/shifts cursors; sensitive `summary` -> `"[redacted]"`, else strip control chars, collapse whitespace, truncate `> 180` runes to first `179` runes + `"…"` so strictly `<= 180` runes); scrub `ReportRelPath`/`LogSource` from `SpecReviews` in `/api/state`; add `GET /api/factory-events?after=SEQ:IDX&limit=50[&consumer=ID]` validating `consumer` (`400 INVALID_CONSUMER`, rejecting reserved `"webhook"`), `limit` (`>=1`, clamp `100`, else `400 INVALID_LIMIT`), and `after` (canonical `SEQ:IDX`, `seq <= head_seq`, `idx` within `projected(seq)`, else `400 INVALID_CURSOR`), returning canonical `{cursor, next_cursor, head_seq, has_more, events, recent_events}` (`<=64 KiB` event-boundary cap; non-bootstrap `next_cursor = events[last].cursor` or `after` when empty) on `df3-live-serve` (keeping SSE `GET /api/events` untouched).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` AND mandatory candidate-SHA pre-merge gate `cd v3 && make build && make smoke` (proving untouched SSE `/api/events`, genesis-to-head tamper rejection `500 BOOK_CORRUPT`, single-winner suppression, `"[redacted]"` & `<= 180`-rune cap preservation of cursors, `400` validation errors on malformed/future `after`/bad `consumer`/bad `limit`, non-bootstrap empty `next_cursor = after`, and `limit=1` across 3-event single commit).
- **Pre-Release DoD:** L1 + `make smoke` receipt + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-05b` · Hilbert Bridge Strict `seq:idx` ACK & Loopback Webhook
- **Type:** Single-repo worktree ticket (`darkfactory`, via full `dfc` Stage 3–5 — 2 primary source files) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-05a`
- **Allowed Paths:** `v3/internal/bridge/bridge.go`, `v3/internal/bridge/bridge_test.go`, `v3/cmd/df3/main.go`
- **Scope:** Add `GET /api/factory-events[?after=SEQ:IDX&limit=50&consumer=ID]` (strict §2.6 validation returning `400 INVALID_CONSUMER`/`INVALID_LIMIT`/`INVALID_CURSOR` with zero state mutation on error; durably advancing `delivery:<consumer>.max_served_cursor` in `book.db` when `--write`, serving read-only without mutation when not `--write`) + `POST /api/factory-events/ack` accepting strict JSON `{"consumer":"<id>","cursor":"<SEQ:IDX>"}` and validating non-reserved `consumer` (`^[a-z0-9][a-z0-9._-]{0,63}$`, rejecting `"webhook"`), `seq <= head`, `idx` within `projected(seq)`, monotonic `acked_cursor <= cursor <= max_served_cursor[consumer]` (persisted in `book.Signal` `delivery:<consumer>` across restarts; `400 INVALID_CURSOR` on regression/unserved/skipped `101:9`, idempotent `200` on equal repeat, `403 READ_ONLY` on RO bridge); add optional loopback-only `--notify-webhook URL` + `--notify-webhook-token-file PATH` per §2.6 (requires `--write` at startup; starts background pump on bridge start with `t=0` pass + `1s` `PollInterval`; single-event `POST` in ascending `seq:idx` order with `X-Darkfactory-Cursor` & `Idempotency-Key` headers, canonical Event JSON payload, RFC 6750 HTTP auth header when token file set, isolated durable `delivery:webhook` signal, HTTP redirects denied, `5s` timeout, retriable `net/timeout/429/5xx` `1` initial + up to `4` retries = `5` total attempts with sleeps `1s, 2s, 4s, 8s` cap `30s` leaving `acked_cursor` unchanged on exhaustion, permanent non-retriable `3xx/4xx` recording `last_error_cursor`/`last_error` in `delivery:webhook` and advancing `acked_cursor` without re-retrying).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` covering `GET` validation errors with zero `delivery:<consumer>` mutation, invalid `idx`, reserved `"webhook"` consumer rejection, regression, unserved future cursor, RO `403`, durable `delivery:<consumer>` across restart, `--notify-webhook` without `--write` startup failure, isolated `delivery:webhook` pump startup/cadence, retriable `5`-attempt backoff, permanent `3xx/4xx` advance + `last_error` non-retry, and SSRF redirect denial.
- **Pre-Release DoD:** L1 + non-OpenAI parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-06-ops` · Full `dfc` Live Cutover, Real-Overlap DAG E2E & Isolated Webhook Smoke (`cloud-worker`)
- **Type:** Host rollout & live verification runbook (`cloud-worker`)
- **Depends on:** `W1-05b`
- **Scope:**
  - Verify local `darkfactory/main` equals promoted `W1-05b` SHA `S`; run `cd ~/projects/darkfactory/v3 && make check && go test -race -tags=bwrap -count=1 ./internal/runtime/... && make install`.
  - Restart all 4 `df3-*` units and verify `/proc/<pid>/exe` SHA-256 of every running daemon matches `~/.local/bin/dfc` (`command -v df == /usr/bin/df`).
  - Execute real multi-ticket DAG (`>=2` dependent workers + final `release`) through `dfc spec-review` -> `dfc enqueue` -> L1 -> real parallel `5A + 5B` (`df3.mode == "pi-codex"`, `--sandbox bwrap-ro`), saving receipt in `~/.local/state/df3-live/receipts/wave1-e2e.md` with BOTH physical PIDs/Herdr addresses, shared `AttemptID`/`SHA`, and verified overlap **`max(start_5A, start_5B) < min(end_5A, end_5B)`**.
  - Verify live HTTPS `/api/scorecard` + `/api/factory-events`; run isolated ephemeral loopback webhook smoke on a disposable `0600` copy of `book.db` in a `0700` temp dir (`dfc bridge --write --book <tmp_copy.db> --addr 127.0.0.1:18749 --token-file <tmp_0600_token> --notify-webhook http://127.0.0.1:<mock>/hook`), verify delivery + ack + dedup, plus a separate read-only check without `--write` confirming HTTP `403`, then terminate test process and assert production `df3-hilbert-bridge.service` is sole listener on `127.0.0.1:18741` (live Hilbert Telegram delivery marked `PENDING_HILBERT_WORKER_MIGRATION`).
- **D-118 Live DoD:** All 4 units `active` on exact build SHA + real overlapping DAG E2E + isolated webhook smoke verified.

---

## Track B — `agent-catalog` Tickets (`~/projects/agent-catalog`)

### `W1-07-stage-ops` · Host Pre-Staging on `cloud-worker` (Offline Go Closure, Complete `$HOME/staging`, Caches & Release Key)
- **Type:** Host pre-staging runbook (`cloud-worker` + read-only SSH pull from `laptop`)
- **Depends on:** `W1-03-ops`
- **Scope:**
  - Pre-populate `~/.local/state/df3-live/tools/gomodcache` with full transitive Go closure (`modernc.org/sqlite`, `golang.org/x/sys`, pure-Go `o200k_base` BPE library/ranks) and **prove offline compilation inside `df3-l1-sandbox:local` (`--network=none`, `GOPROXY=off`)**.
  - Stage **ALL 6** worker-consumed input groups under **`~/.local/state/df3-live/cli/agent-catalog/staging/`** (verified readable as `$HOME/staging/...` under `HOME=~/.local/state/df3-live/cli/agent-catalog`, since `core.go:138` enforces `git protocol.allow=never` in workers):
    1. `SPEC_CATALOG_V2.md` (copy of `4c201ac` for `W1-07a`),
    2. `o200k_golden.json` (generated online via `tiktoken 0.14.0`) + `release-pub.ed25519` (Ed25519 pubkey; private key `0600` at `~/.local/state/darkfactory/keys/agent-catalog-release.key` outside Git and worker `$HOME`),
    3. `worker-skills/` (copies of the 8 worker-local unmanaged skills: `bookkit-textbook`, `manimgl-3b1b`, `mr-add-album`, `session-recall`, `interview-coach-study`, `deep-research`, `lean-verify`, `colab-operator`),
    4. `laptop-skills/` (7 laptop-only skills: `pohuy`, `antiplagiat`, `frontier-forecast`, `workflow-worker`, `graphify`, `install-iva`, `skill-conductor`) + `laptop-archive-matt/` (4 archived `matt-*` skills pulled read-only from `laptop:~/.agents/skills-archive*`),
    5. `sdlc-upstreams/` (pinned checkouts + SHA manifest JSON of all 15 upstream GitHub SDLC repos),
    6. `external-sources/` (pinned `avoid-ai-writing-russian @ 7f35809d` + `visual-story @ 963accd6` trees for `W1-09a-external` inspection, plus host `~/.local/share/agent-catalog/sources/` + offline `uv` wheels for runtime `catalog prepare`).
- **D-118 Staging DoD:** Offline Docker L1 `GOPROXY=off` compile passes; all 6 staged input groups verified by SHA-256 inside `cli/agent-catalog`.

### `W1-07a` · Go `catalog` Core: `SPEC_CATALOG_V2.md`, Schema 2, SQLite FTS5 & v1 Read Commands
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5)
- **Depends on:** `W1-07-stage-ops`
- **Allowed Paths:** `go.mod`, `go.sum`, `cmd/catalog/main.go`, `internal/schema/`, `internal/index/`, `docs/SPEC_CATALOG_V2.md`
- **Scope:** Copy `$HOME/staging/SPEC_CATALOG_V2.md` (`4c201ac`, verified `0` hygiene hits inside `agent-catalog`) to `docs/SPEC_CATALOG_V2.md`, initialize `go.mod`/`go.sum` (`modernc.org/sqlite`, `golang.org/x/sys`), implement Schema 2 parser, SQLite FTS5 index, `search`, `show`, and v1 compat `list`, `path`, `status`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` (`go vet ./... && go test -race -count=1 ./... && python3 scripts/lint.py`, strictly offline in Docker L1).
- **Pre-Release DoD:** L1 + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-07b` · Pure-Go `o200k_base` Tokenizer, `catalog lint`, `catalog eval` & `catalog add`
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5)
- **Depends on:** `W1-07a`
- **Allowed Paths:** `cmd/catalog/`, `internal/tokenizer/`, `internal/lint/`, `internal/eval/`, `tests/o200k_golden.json`, `testdata/`
- **Scope:** Copy `$HOME/staging/o200k_golden.json` to `tests/o200k_golden.json`; implement embedded pure-Go `o200k_base` tokenizer (verified offline against golden vectors), `catalog lint [--root DIR] [--allow-legacy-v1] [--allow-legacy-library-v1]` (enforcing `<=400` tokens, `docs/VENDOR_AUDIT.md` required whenever `>=1` `vendor`/`external` package exists, `vendor` `include`/`sha256`, zero `allowed-tools`, no personal paths/secrets; `--allow-legacy-library-v1` allows pre-existing v1 `library/*/*/SKILL.md` directories lacking `catalog.json` during migration while strictly enforcing Schema 2 everywhere else), data-driven `catalog eval --suite PATH`, and `catalog add` (strictly writing to `library/` only). Committed `testdata/schema2-invalid/` fixtures contain **ONLY non-secret, link-clean Schema 2 manifest/frontmatter/budget failures** (passing `python3 scripts/lint.py`); secret/forbidden-filename/broken-link negative tests run in Go `t.TempDir()` unit tests.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` (`python3 scripts/lint.py` + `go test -race`) AND candidate-SHA pre-merge gate `go build -o /tmp/catalog-cand ./cmd/catalog && /tmp/catalog-cand lint --root testdata/schema2-valid && ! /tmp/catalog-cand lint --root testdata/schema2-invalid && /tmp/catalog-cand lint --allow-legacy-v1`.
- **Pre-Release DoD:** L1 + candidate binary gate + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-07c1` · Catalog Runtime: `prepare`, `run`, Host Capability Bindings & Sandboxed Argv Execution
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-07b`
- **Allowed Paths:** `cmd/catalog/`, `internal/runtime/`
- **Scope:** Implement `catalog prepare` (offline cache/wheel verification + pin SHA-256 lock check) and `catalog run` (host capability bindings from `hosts.json`, strict allowlisted argv execution, missing-binding fail-closed `needs-binding`, disabled deploy helpers).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` verifying offline prepare, SHA mismatch refusal, missing-binding fail-closed, and disabled-helper rejection.
- **Pre-Release DoD:** L1 + non-OpenAI parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-07c2` · Transactional `sync` (`renameat2`), Reversible Quarantine, 7-Harness Pre-Link, `doctor` & Signed `--auto-update`
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5) · **`SecurityAudit: true` (`D-88`: non-OpenAI across ALL stages/roles)**
- **Depends on:** `W1-07c1`
- **Allowed Paths:** `cmd/catalog/`, `internal/sync/`, `internal/doctor/`, `keys/release-pub.ed25519`
- **Scope:** Commit `keys/release-pub.ed25519` (from `$HOME/staging/`); implement `sync (--plan | --apply | --verify | --rollback | --auto-update)`, `release promote`, and `doctor --json`; `0600` ownership ledger; atomic `unix.Renameat2` (`RENAME_NOREPLACE`/`RENAME_EXCHANGE`); journaled reversible quarantine; zero-duplicate 7-harness rule pre-provisioning (`~/.agents/skills/` + `~/.claude/skills/` only; managed block in `~/.agents/RULES.md` + all 7 rule entrypoints including `~/.config/opencode/AGENTS.md`); signed out-of-tree release descriptor (`agent-catalog-latest.json`, Ed25519 + monotonic `release_seq`, `hosts.json` reconciliation, apply ONLY on `0` conflicts & `0` quarantines, rollback restores symlinks + binary + `desired_revision` pin).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` across all 21 disposable-home profiles (future `OpenCode`, loops, inode drift, crash-rollback, `38+23` quarantine + 2 preserved archive links, bad signature / stale `release_seq` rejection, `A -> B -> rollback`, second no-op plan).
- **Pre-Release DoD:** L1 + non-OpenAI parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-08a` · Missing Cluster `INDEX.md` Scaffolds & `team-lead-contract`
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — **ZERO writes to `active/` or `scripts/`**)
- **Depends on:** `W1-07c2`
- **Allowed Paths:** `library/INDEX.md`, `library/writing/INDEX.md`, `library/academic/INDEX.md`, `library/ops/INDEX.md`, `library/ops/team-lead-contract/`, `library/media/INDEX.md`
- **Scope:** Create the 4 missing cluster `INDEX.md` base files (`writing`, `academic`, `ops`, `media` — linking cleanly from `library/INDEX.md`; `design`, `research`, `inbox` already exist) and `library/ops/team-lead-contract/` (`contract_version: "1.0"`, `<=60` lines, Schema 2 `catalog.json` with `source.mode: "local"`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` (`python3 scripts/lint.py` clean) + candidate `/tmp/catalog-cand lint --allow-legacy-v1`.
- **Pre-Release DoD:** L1 + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-08b-prop` · Unified `D-102` Patch Proposal for 3 Active Routers, `bsu-cabinet` Move & Migration-Safe `scripts/lint.py`
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — **ZERO writes to `active/` or `scripts/`**)
- **Depends on:** `W1-08a`
- **Allowed Paths:** `docs/proposals/w1-08/`
- **Scope:** Generate a single unified **`docs/proposals/w1-08/promote.patch`** (+ `proposal.sha256` — ZERO raw `.md` files under `docs/proposals/`!) atomically encoding:
  - `active/sdlc-router/` (`<=70` lines, Mode A + Mode B, Schema 2 `catalog.json`), updated `active/catalog-router/` & `active/design-router/` (Schema 2 `catalog.json`, no `"v2"` branding);
  - move `active/bsu-cabinet/` -> `library/academic/bsu-cabinet/` **explicitly including `library/academic/bsu-cabinet/catalog.json` (`source.mode: "local"`, `runtime.kind: "tool"`) and `library/academic/bsu-cabinet/INDEX.md`** (linked from `library/academic/INDEX.md`, plus offline synthetic parse + missing-binding fail-closed check — `R6-03`);
  - `docs/SPEC_CATALOG_V2.md:165` link fix and cluster `catalog-map` markers across all 7 cluster `INDEX.md` files (optional `example_id` omitted initially);
  - **Exact migration-safe `scripts/lint.py` update (`R6-03`):** validates mandatory `active/*/catalog.json`, EVERY present `library/**/catalog.json` (schema 2 fields, unique IDs/aliases), `docs/VENDOR_AUDIT.md` when `>=1` `vendor`/`external` package exists, rendered `catalog-map` equality, and existing v1 checks (tolerating missing `library/*/*/catalog.json` on the 4 legacy `library/design/*` dirs until `W1-09b-promote` tightens `scripts/lint.py` to require `catalog.json` on every `library/*/*/SKILL.md`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` (worktree clean) AND candidate-SHA pre-merge gate: apply `docs/proposals/w1-08/promote.patch` to a disposable temp checkout copy (`/tmp/cat-stage-w1-08`) and run `test -f /tmp/cat-stage-w1-08/library/academic/bsu-cabinet/catalog.json && /tmp/catalog-cand lint --root /tmp/cat-stage-w1-08 --allow-legacy-library-v1 && python3 /tmp/cat-stage-w1-08/scripts/lint.py` (`<=400` expanded tokens, `0` broken links, `0` duplicate IDs, rank-1 `bsu-cabinet`).
- **Pre-Release DoD:** L1 + staged-patch gate + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-08-promote` · Maintainer + Owner `D-102` Promotion of `docs/proposals/w1-08/promote.patch`
- **Type:** Protected-path promotion runbook (`agent-catalog`, `D-102`)
- **Depends on:** `W1-08b-prop`
- **Scope:** Verify exact SHA-256 of `docs/proposals/w1-08/promote.patch`, obtain Maintainer diff sign-off AND Owner 1-click `AskUserQuestion` approval for `active/` promotion (`bsu-cabinet` demotion + `sdlc-router` promotion), run `git apply docs/proposals/w1-08/promote.patch`, verify applied `git diff` matches `promote.patch` SHA byte-for-byte, verify `test -f library/academic/bsu-cabinet/catalog.json`, and run candidate `/tmp/catalog-cand lint --allow-legacy-library-v1 && python3 scripts/lint.py && go test -race -count=1 ./...` (`<=400` tokens, `0` broken links, `0` duplicate IDs, rank-1 `bsu-cabinet`).
- **D-118 Promotion DoD:** `D-102` signed promotion committed cleanly on local `agent-catalog/main`.

### `W1-09a-external` · Complex External Packages (`avoid-ai-writing-russian`, `visual-story`) & `docs/VENDOR_AUDIT.md`
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 2 external packages)
- **Depends on:** `W1-08-promote`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/writing/avoid-ai-writing-russian/`, `library/writing/INDEX.md`, `library/design/visual-story/`, `library/design/INDEX.md`, `tests/routing-external.json`
- **Scope:** Initialize `docs/VENDOR_AUDIT.md` with provenance for `avoid-ai-writing-russian` (`external` `7f35809d`) and `visual-story` (`external` `963accd6`, CC BY 4.0 notice, deploy helpers disabled), inspected from `$HOME/staging/external-sources/`; commit `tests/routing-external.json` (9/9 RU/EN humanizer queries #1 + visual-story deck query #1).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` AND candidate-SHA pre-merge gate: `/tmp/catalog-cand lint --allow-legacy-library-v1 && /tmp/catalog-cand eval --suite tests/routing-external.json` + host offline smokes from staged cache (`aiw-ru scan`/`validate` exits `0/1/2`; `visual-story` `story-lint.py --mode deck` positive count + deploy-helper denial).
- **Pre-Release DoD:** L1 + candidate eval + offline smokes + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09a-matt` · Normative SDLC Pack 1/5: 4 Archived Matt Pocock Skills
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 4 skills, single archive source)
- **Depends on:** `W1-09a-external`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/ops/INDEX.md`, `library/ops/matt-grill-with-docs/`, `library/ops/matt-to-spec/`, `library/ops/matt-to-tickets/`, `library/ops/matt-code-review/`
- **Scope:** Audit and package the 4 archived Matt Pocock SDLC IDs (`matt-grill-with-docs`, `matt-to-spec`, `matt-to-tickets`, `matt-code-review`) from `$HOME/staging/laptop-archive-matt/` with `docs/VENDOR_AUDIT.md` entries (license-safe wrapper fallback per `K:136`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + candidate `/tmp/catalog-cand lint --allow-legacy-library-v1`.
- **Pre-Release DoD:** L1 + candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09a-nyx-plan` · Normative SDLC Pack 2/5: 4 `nyxandro` Planning Skills
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 4 skills, single upstream author)
- **Depends on:** `W1-09a-matt`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/ops/INDEX.md`, `library/ops/feature-blueprint/`, `library/ops/owner-decisions/`, `library/ops/skill-picker/`, `library/ops/issue-register/`
- **Scope:** Audit and package `feature-blueprint`, `owner-decisions`, `skill-picker`, and `issue-register` from `$HOME/staging/sdlc-upstreams/` with `docs/VENDOR_AUDIT.md` provenance (license-safe wrapper fallback per `K:136`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + candidate `/tmp/catalog-cand lint --allow-legacy-library-v1`.
- **Pre-Release DoD:** L1 + candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09a-nyx-ops` · Normative SDLC Pack 3/5: 4 Intake/Recon/Handoff/Bot Skills
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 4 skills)
- **Depends on:** `W1-09a-nyx-plan`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/ops/INDEX.md`, `library/ops/decision-brief/`, `library/ops/prod-recon/`, `library/ops/session-handoff/`, `library/ops/telegram-bot-development/`
- **Scope:** Audit and package `decision-brief`, `prod-recon`, `session-handoff`, and `telegram-bot-development` from `$HOME/staging/sdlc-upstreams/` with `docs/VENDOR_AUDIT.md` provenance (license-safe wrapper fallback per `K:136`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + candidate `/tmp/catalog-cand lint --allow-legacy-library-v1`.
- **Pre-Release DoD:** L1 + candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09a-lancetnik` · Normative SDLC Pack 4/5: 4 `Lancetnik/skills` Engineering Review Skills
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 4 skills, single upstream repo)
- **Depends on:** `W1-09a-nyx-ops`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/ops/INDEX.md`, `library/ops/spec-review/`, `library/ops/review/`, `library/ops/pr-review/`, `library/ops/blast-radius/`
- **Scope:** Audit and package `spec-review`, `review`, `pr-review`, and `blast-radius` from `$HOME/staging/sdlc-upstreams/` (`Lancetnik/skills`) with `docs/VENDOR_AUDIT.md` provenance (license-safe wrapper fallback per `K:136`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + candidate `/tmp/catalog-cand lint --allow-legacy-library-v1`.
- **Pre-Release DoD:** L1 + candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09a-review-extra` · Normative SDLC Pack 5/5: 3 Review Skills (`sparring`, `fable-review`, `code-quality`) & `routing-sdlc-writing.json`
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 3 skills + SDLC eval fixture)
- **Depends on:** `W1-09a-lancetnik`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/ops/INDEX.md`, `library/ops/sparring/`, `library/ops/fable-review/`, `library/ops/code-quality/`, `tests/routing-sdlc-writing.json`
- **Scope:** Audit and package `sparring` (cleanly separating `sparctl` runtime from prose), `fable-review`, and `code-quality` from `$HOME/staging/sdlc-upstreams/` with `docs/VENDOR_AUDIT.md` provenance; commit `tests/routing-sdlc-writing.json` verifying ALL 19 normative SDLC routing assertions + 9/9 RU/EN humanizer queries.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + candidate `/tmp/catalog-cand lint --allow-legacy-library-v1 && /tmp/catalog-cand eval --suite tests/routing-sdlc-writing.json`.
- **Pre-Release DoD:** L1 + candidate 19-SDLC eval + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-design` · Design Cluster Schema 2 Upgrade (4 Pre-Existing Skills; Drops `--allow-legacy-library-v1` Permanently)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 4 skills, `library/design/` ONLY)
- **Depends on:** `W1-09a-review-extra`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/design/INDEX.md`, `library/design/frontend-design-craft/`, `library/design/ml-cv-architect/`, `library/design/engineering-sketchnote/`, `library/design/visual-skills/`
- **Scope:** Reconcile and add Schema 2 `catalog.json` + `docs/VENDOR_AUDIT.md` entries for all 4 pre-existing `library/design/*` skills (`frontend-design-craft`, `ml-cv-architect`, `engineering-sketchnote`, `visual-skills` #19). **From this ticket onward, `--allow-legacy-library-v1` is permanently dropped** — full-repo strict Schema 2 `catalog lint` MUST pass!
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict full-repo candidate `/tmp/catalog-cand lint` (NO legacy flags!).
- **Pre-Release DoD:** L1 + strict candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-academic` · Academic Cluster Canonical Skills (`bookkit-textbook`, `interview-coach-study`, `lean-verify`)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 3 skills, `library/academic/` ONLY)
- **Depends on:** `W1-09b-design`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/academic/INDEX.md`, `library/academic/bookkit-textbook/`, `library/academic/interview-coach-study/`, `library/academic/lean-verify/`
- **Scope:** Package worker-canon `bookkit-textbook` (`step 216` Q2), `interview-coach-study`, and `lean-verify` from `$HOME/staging/worker-skills/` with Schema 2 `catalog.json` and `docs/VENDOR_AUDIT.md` entries.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict candidate `/tmp/catalog-cand lint`.
- **Pre-Release DoD:** L1 + strict candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-media` · Media Cluster Canonical Skills (`manimgl-3b1b`, `mr-add-album`, Music Refs)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 2 skills, `library/media/` ONLY)
- **Depends on:** `W1-09b-academic`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/media/INDEX.md`, `library/media/manimgl-3b1b/`, `library/media/mr-add-album/`
- **Scope:** Package worker-canon `manimgl-3b1b` (`step 216` Q2), `mr-add-album`, and project-owned music refs in `library/media/INDEX.md` from `$HOME/staging/worker-skills/` with Schema 2 `catalog.json` and `docs/VENDOR_AUDIT.md` entries.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict candidate `/tmp/catalog-cand lint`.
- **Pre-Release DoD:** L1 + strict candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-research` · Research Cluster Canonical Skills (`deep-research`, `frontier-forecast` No-PDF, `graphify`)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 3 skills, `library/research/` ONLY — `R6-01`)
- **Depends on:** `W1-09b-media`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/research/INDEX.md`, `library/research/deep-research/`, `library/research/frontier-forecast/`, `library/research/graphify/`
- **Scope:** Package `deep-research` (`$HOME/staging/worker-skills/`), `frontier-forecast` (`$HOME/staging/laptop-skills/`, **excluding generated binary PDFs per `SPEC_CATALOG_V2.md:138` / `HYGIENE_BINARY`**), and canonical **`graphify`** (`$HOME/staging/laptop-skills/graphify` -> `library/research/graphify/` per `SPEC_CATALOG_V2.md:305`) with Schema 2 `catalog.json` and `docs/VENDOR_AUDIT.md` entries.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict candidate `/tmp/catalog-cand lint`.
- **Pre-Release DoD:** L1 + strict candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-writing-explicit` · Writing Cluster Explicit-Only Skills (`pohuy`, `antiplagiat`)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 2 skills, `library/writing/` ONLY)
- **Depends on:** `W1-09b-research`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/writing/INDEX.md`, `library/writing/pohuy/`, `library/writing/antiplagiat/`
- **Scope:** Package explicit-only `pohuy` and `antiplagiat` from `$HOME/staging/laptop-skills/` with Schema 2 `catalog.json` (`explicit` invocation only, never auto-installing plugins/hooks) and `docs/VENDOR_AUDIT.md` entries.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict candidate `/tmp/catalog-cand lint`.
- **Pre-Release DoD:** L1 + strict candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-ops-core` · Ops Cluster Core Skills (`session-recall`, `colab-operator`, `workflow-worker`)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 3 skills, `library/ops/` ONLY — `R6-01`)
- **Depends on:** `W1-09b-writing-explicit`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/ops/INDEX.md`, `library/ops/session-recall/`, `library/ops/colab-operator/`, `library/ops/workflow-worker/`
- **Scope:** Package canonical **`session-recall`** (`$HOME/staging/worker-skills/session-recall` -> `library/ops/session-recall/` per `SPEC_CATALOG_V2.md:298`, sanitizing personal examples), `colab-operator` (`$HOME/staging/worker-skills/`), and `workflow-worker` (`$HOME/staging/laptop-skills/`) with Schema 2 `catalog.json` and `docs/VENDOR_AUDIT.md` entries.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict candidate `/tmp/catalog-cand lint`.
- **Pre-Release DoD:** L1 + strict candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-ops-tools` · Ops Cluster Laptop Tool Skills (`install-iva`, `skill-conductor`)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — 2 skills, `library/ops/` ONLY)
- **Depends on:** `W1-09b-ops-core`
- **Allowed Paths:** `docs/VENDOR_AUDIT.md`, `library/ops/INDEX.md`, `library/ops/install-iva/`, `library/ops/skill-conductor/`
- **Scope:** Package `install-iva` (metadata-only, no auto-execution) and `skill-conductor` from `$HOME/staging/laptop-skills/` with Schema 2 `catalog.json` and `docs/VENDOR_AUDIT.md` entries.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict candidate `/tmp/catalog-cand lint`.
- **Pre-Release DoD:** L1 + strict candidate lint + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-prop` · Full-24 Routing Eval Suite & Final `D-102` Promotion Patch Proposal (`example_id`, Router Map & Strict `scripts/lint.py`)
- **Type:** Single-repo worktree ticket (`agent-catalog`, via full `dfc` Stage 3–5 — **ZERO writes to `active/` or `scripts/`**)
- **Depends on:** `W1-09b-ops-tools`
- **Allowed Paths:** `tests/routing-full-24.json`, `docs/proposals/w1-09b/`
- **Scope:** Commit `tests/routing-full-24.json` asserting all 24 canonical IDs enumerated in Spec §3.1 Delta 3 (14/14 cross-cluster top-3, 9/9 RU/EN humanizer #1, BSU #1, `session-recall` under `ops`, `graphify` under `research`), all 19 normative SDLC IDs, and negative controls; generate unified **`docs/proposals/w1-09b/promote.patch`** (+ `proposal.sha256`) atomically updating `example_id` across all 7 cluster `INDEX.md` files, updating the rendered 7-cluster map in `active/catalog-router/SKILL.md`, AND tightening `scripts/lint.py` to require `catalog.json` on EVERY `library/*/*/SKILL.md` directory (`R6-03`).
- **L1 & Pre-Merge Gate:** Project `l1_cmd` + strict candidate `/tmp/catalog-cand lint` on worktree AND staged-patch pre-merge gate: apply `docs/proposals/w1-09b/promote.patch` onto a disposable temp checkout copy and run `/tmp/catalog-cand lint && python3 scripts/lint.py && /tmp/catalog-cand eval --suite tests/routing-full-24.json` (`<=400` expanded tokens).
- **Pre-Release DoD:** L1 + staged full-24 + 19-SDLC eval + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-09b-promote` · Maintainer + Owner `D-102` Promotion of `docs/proposals/w1-09b/promote.patch`
- **Type:** Protected-path promotion runbook (`agent-catalog`, `D-102`)
- **Depends on:** `W1-09b-prop`
- **Scope:** Verify exact SHA-256 of `docs/proposals/w1-09b/promote.patch`, obtain Maintainer diff sign-off + Owner 1-click `AskUserQuestion` approval, run `git apply docs/proposals/w1-09b/promote.patch` (atomically adding `example_id` across all 7 cluster `INDEX.md` files + updated `active/catalog-router/SKILL.md` + strict `scripts/lint.py`), verify byte-for-byte diff match, and run strict candidate `/tmp/catalog-cand lint && python3 scripts/lint.py && /tmp/catalog-cand eval --suite tests/routing-full-24.json` (`<=400` expanded tokens).
- **D-118 Promotion DoD:** Final 24-skill + 19-SDLC catalog promoted cleanly on local `agent-catalog/main`.

### `W1-10-ops` · `cloud-worker` Live Sync, 6 Package Smokes, 2 Timer Cycles, Mode B E2E & 6/6 Adoption
- **Type:** Host rollout & live verification runbook (`cloud-worker` + generated `cloud-hub` runbook)
- **Depends on:** `W1-06-ops`, `W1-09b-promote`
- **Scope:**
  - Build static `catalog` from promoted `agent-catalog/main` SHA `S`, sign out-of-tree release descriptor `~/.local/state/darkfactory/releases/agent-catalog-latest.json` (`release_seq: 1`, Ed25519), run `catalog sync --plan -> --apply -> --verify -> --rollback -> reapply -> no-op plan`, verify `A -> B -> rollback -> reapply` desired-revision pin, switch `agent-catalog-sync.service` to `catalog sync --auto-update --profile worker` (removing `git rebase --autostash`), and observe **2 consecutive healthy 15-minute cycles** updating `agent-catalog-status.json` BEFORE retiring legacy writer and archiving matched unmanaged duplicate directories in `~/.agents/skills/`.
  - Execute ALL 6 mandatory package runtime acceptance smokes from Spec §3.1 Delta 3 (`avoid-ai-writing-russian`, `visual-story`, `bookkit-textbook` arbitrary-cwd sample, `bsu-cabinet` synthetic parse + missing-binding fail-closed, `manimgl-3b1b` `--no-upload` `ffprobe`, `session-recall` live + unavailable port, `interview-coach-study` fresh session, `frontend-design-craft`/`ml-cv-architect` parity) BEFORE deduplication.
  - Probe every installed client on `cloud-worker` (`agy`, `codex`, `pi`, `zcode`, `devin`) and confirm `pre_provisioned` state of absent clients (`opencode`, `claude`).
  - Execute **2 PASSING Mode B E2E runs** outside BB without `dfc`/`book.db` (1 non-trivial + 1 fast-track, L1 + independent blind review + `.sdlc-evidence/`) PLUS **1 separate negative test** on an unsupported harness confirming fail-closed `blocked`.
  - Record honest 6/6 Team Lead adoption registry separating `6/6 inventoried` vs `N/6 adopted` (`contract_version`, `ack_timestamp`, `verified_load_evidence`; active `thr_ser2hn9zfu` and `thr_dgt5jb23y6` remain `QUEUED_POST_RUN` uninterrupted).
  - Generate validated 1-command `cloud-hub` runbook (`PENDING_HUB_APPLY`).
- **D-118 Live DoD:** Signed `A->B->rollback`, 2 healthy timer cycles, all 6 package smokes, 2 passing Mode B E2E + 1 blocked test, and honest 6/6 registry verified.

### `W1-11-ops` · `laptop` Local Package Prep, Live Sync, Owner-Approved Quarantine & 2 Timer Cycles
- **Type:** Host rollout & live verification runbook (`laptop`)
- **Depends on:** `W1-10-ops`
- **Scope:**
  - Copy matching `catalog` binary, signed `agent-catalog-latest.json` (plus local Git mirror/bundle outside repo for pre-push staging), and offline external caches (`avoid-ai-writing-russian @ 7f35809d` + `uv` wheels, `visual-story @ 963accd6`) onto `laptop` and verify local `catalog prepare` offline.
  - Run read-only `catalog sync --plan --offline --profile laptop --json` for fresh live dangling-link inventory & plan digest (preserving both archived dangling links outside cleanup).
  - Obtain explicit Owner approval via **`AskUserQuestion`** (Hard Red Stop) on the exact live plan digest.
  - Run `catalog sync --apply --profile laptop --plan-id "$PLAN_DIGEST"` (verifying drift rejection + rollback/reapply), `catalog sync --verify --profile laptop`, verify signed `A -> B -> rollback -> reapply`, switch `agent-catalog-sync.service` on `laptop`, and observe **2 consecutive healthy 15-minute cycles**.
  - Probe every installed harness on `laptop` (`agy`, `codex`, `pi`, `opencode`, `zcode`, `devin`) in fresh sessions, confirming single copy of 3 routers, `<=400` tokens, and live RU edit lookup + offline `aiw-ru validate` in ZCode & OpenCode.
- **D-118 Live DoD:** Laptop offline caches ready, quarantine approved & clean, signed auto-update + 2 timer cycles healthy, all installed laptop clients live-verified.

---

## Track C — Herdr Cutover, Spaces & `D-116` Release Manifest Push

### `W1-12a` · Herdr `df-status` + `factory-map` Live `dfc` Migration & Remove `Snapshot undated`
- **Type:** Single-repo worktree ticket (`darkfactory`, via full `dfc` Stage 3–5)
- **Depends on:** `W1-04a`, `W1-05a`
- **Allowed Paths:** `ops/herdr/app/mods/df-status/`, `ops/herdr/app/mods/factory-map/`, `ops/herdr/herdr-df3-panel.test.mjs`, `ops/herdr/df-status.test.mjs`, `ops/herdr/herdr-map-v4.test.mjs`
- **Scope:** Migrate `df-status/main.js` to live `dfc` via `__DF_DF3_WEB_URL__` + `cloud-worker` `serve.env` fallback, retaining `df-herdr-telemetry`, removing `__DF_SNAPSHOT_URL__`/legacy `€`/retired literal, owning `herdr.notify()` exclusively (deduped via `shared.json`); migrate `factory-map` Factory `Scorecard` to `/api/scorecard` and inline events to `/api/factory-events`, retaining `Usage`/`FinOps`/`GCP`/`Sessions`/`Hilbert Scorecard`, removing `Snapshot undated` / `Snapshot YYYY-MM-DD` badge, updating `herdr-map-v4.test.mjs:2922-2927`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` AND mandatory candidate-SHA pre-merge gate `node --test ops/herdr/herdr-df3-panel.test.mjs ops/herdr/df-status.test.mjs ops/herdr/herdr-map-v4.test.mjs ops/herdr/instant-quote.test.mjs` on exact SHA `S`.
- **Pre-Release DoD:** All 4 Herdr suites + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-12b` · Remote Spaces Flags (`--space-machine`, `--space-home`) & Go Unit Tests
- **Type:** Single-repo worktree ticket (`darkfactory`, via full `dfc` Stage 3–5 — 2 files)
- **Depends on:** `W1-12a`
- **Allowed Paths:** `v3/ops/cutover/generate-fleet.sh`, `v3/cmd/df3/cutover_test.go`
- **Scope:** Add `--space-machine <host>` and `--space-home <dir>` to `v3/ops/cutover/generate-fleet.sh` so `cloud-hub` Spaces bind `"machine": "cloud-worker"` and worker folder paths, with automated Go unit tests in `v3/cmd/df3/cutover_test.go`.
- **L1 & Pre-Merge Gate:** Project `l1_cmd` (`go test -race -count=1 ./cmd/df3/...`) + `bash -n v3/ops/cutover/generate-fleet.sh`.
- **Pre-Release DoD:** L1 + parallel `5A + 5B` `book.Proof` + local `main` `ff-only` promote.

### `W1-12-ops` · Laptop Herdr Deploy, Mod Digest Verify, Spaces Alignment & Final `dfc` Binary Alignment
- **Type:** Host rollout & live verification runbook (`cloud-worker` + `laptop` + generated `cloud-hub` Spaces runbook)
- **Depends on:** `W1-06-ops`, `W1-12b`
- **Scope:**
  - Back up `laptop:~/.config/herdr-app/mods/{df-status,factory-map}`, deploy updated mods via `deploy-herdr.mjs`, verify SHA-256 digests of deployed mod files match promoted SHA `S`, live-verify `df-status`, Factory `Scorecard`, absence of `Snapshot undated` badge, intact `FinOps`/`df-herdr-telemetry`, and single-owner `herdr.notify()` restart dedup; inspect laptop Desktop's active Core; verify `10/10` worker Spaces; deliver tested 1-command `cloud-hub` Spaces runbook (`PENDING_HUB_APPLY`).
  - **Final `vcs.revision` Alignment (`R4-10`):** Rebuild & reinstall `~/.local/bin/dfc` from final promoted `W1-12b` `darkfactory/main` HEAD SHA `S` (`cd ~/projects/darkfactory/v3 && make build && make install`), restart all 4 `df3-*` services, confirm `/proc/<pid>/exe` SHA-256 of every running daemon matches `v3/bin/dfc` (`vcs.revision == S`) AND `~/.local/bin/dfc`, and run live HTTPS `/api/state` + `/api/scorecard` + `/api/factory-events` 200 smoke BEFORE `W1-13a`.
- **D-118 Live DoD:** Laptop Herdr Desktop live-verified with exact SHA-256 mod parity; `10/10` worker Spaces bound; hub runbook ready; all 4 `df3-*` daemons running exact final HEAD SHA `S`.

### `W1-13a` · `darkfactory` Multi-Artifact Release Manifest, Hygiene Gate & `D-116` Green Push
- **Type:** Per-repo read-only audit & push runbook (`~/projects/darkfactory`)
- **Depends on:** `W1-06-ops`, `W1-10-ops`, `W1-11-ops`, `W1-12-ops`
- **Scope:**
  - Verify Release Manifest on exact HEAD SHA `S`: `cd v3 && make check` (Go + Web TS/Vitest/Playwright E2E + `make smoke`), host gate `go test -race -tags=bwrap -count=1 ./internal/runtime/...`, all 4 Herdr JS test suites, blind cross-family L2 `APPROVE` on `S`, `dfc hygiene-check --repo ~/projects/darkfactory --range 2d3cf975..S --worktree-delta` (`0` hits + documented 25-hit zero-real-PII baseline audit on `github/main..2d3cf975`), and matching SHA-256 digests for ALL installed artifacts (`v3/bin/dfc`, `~/.local/bin/dfc`, `~/.agents/bin/pi-codex`, running `/proc/<pid>/exe` of all 4 `df3-*` services at `vcs.revision == S`, `~/.config/df3/fleet-prod.yaml`, laptop `df-status/main.js` & `factory-map/*`).
  - If any hygiene issue in an earlier commit would require history rewrite, STOP and escalate via `AskUserQuestion` (Hard Red Stop). Otherwise execute `git push github main` per `D-116` and verify `github/main == S`.
- **D-118 Live DoD:** `github/main` matches verified, live-deployed HEAD SHA `S` with complete multi-artifact Release Manifest.

### `W1-13b` · `agent-catalog` Release Manifest, `.bundle` Pre-Audit, `D-116` Push & Stage 6 Acceptance Pack
- **Type:** Per-repo read-only audit, push & Stage 6 handoff runbook (`~/projects/agent-catalog`)
- **Depends on:** `W1-13a`
- **Scope:**
  - Pre-audit workspace cleanup: explicitly remove/archive stray untracked `.bundle` files outside tracked Git history.
  - Verify Release Manifest on exact HEAD SHA `S`: `go test -race -count=1 ./...`, candidate-built `catalog lint`, `python3 scripts/lint.py`, `catalog eval --suite tests/routing-full-24.json`, `D-102` Maintainer + Owner promotion receipts, blind cross-family L2 `APPROVE` on `S`, `dfc hygiene-check --repo ~/projects/agent-catalog --range 4933b55..S --worktree-delta` (`0` hits, noting historical inbox prose), and matching SHA-256 digests for ALL installed artifacts (`~/.local/bin/catalog`, `agent-catalog-latest.json`, `worker` & `laptop` active router symlinks and `agent-catalog-status.json`).
  - Execute `git push origin main` per `D-116` and confirm `origin/main == S`.
  - Present Stage 6 **Owner Acceptance Pack** (`STATUS: READY_FOR_OWNER_ACCEPTANCE`): full spec-to-evidence matrix, multi-artifact digest table, live URLs/receipts, 21-cell catalog matrix, 6-package smoke table, Mode B pass receipts, honest `6/6 inventoried` vs `N/6 adopted` Team Lead registry, honest `PENDING_HUB_APPLY` (1-command hub runbook) and `PENDING_HILBERT_WORKER_MIGRATION` flags, residual risks, and 1-click `AskUserQuestion` Owner sign-off (`ACCEPTED`). Before Wave 2, optionally hand off to a fresh thread or compact the lead’s context.
- **D-118 Live DoD:** Both repos pushed cleanly under `D-116`, multi-artifact Release Manifests verified, and Owner Acceptance Pack delivered for explicit `ACCEPTED` sign-off.
