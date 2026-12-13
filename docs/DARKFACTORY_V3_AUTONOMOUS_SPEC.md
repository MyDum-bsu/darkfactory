# Darkfactory v3 — Autonomous Software Production Factory Specification

**Target Worktree:** `/home/naglecpopetz_gmail_com/worktrees/darkfactory-v3` (`feat/darkfactory-v3-autonomous`)  
**Stack (Hard P1 — `owner-taste.md` & `agent-catalog`):** `Go 1.27+` (`CGO_ENABLED=0`, single static binary, `modernc.org/sqlite` WAL) + `//go:embed` `React 19 + Vite 6 + TypeScript (strict) + Tailwind CSS v4 + TanStack Query v5`  
**Inspiration Studied:** `https://mdf.majento.ai/` (`majento factory` — 5-view Observatory, Immutable Book `R/T/W/Q/D`, Time-Travel Scrubber, Priority-Inheritance Queue, Per-Run Machine Attribution, Non-Double-Counted Diagnostics, Per-Test-File Proofs) + Darkfactory v2's proven security, multi-family L2, Herdr integration, Telegram Ops OS, and `D-116` autonomous green pipeline.

---

## 1. Mission & Non-Negotiable Goal

Eliminate manual CTO babysitting completely. Move Darkfactory from a collection of loosely-coupled Node scripts to a **single-binary, self-verifying, autonomous software production engine + world-class Observatory (`df3`)** capable of running Dmitry's entire 9-repo portfolio end-to-end:

```text
Owner Request (R) [Telegram #Intake / Web UI / CLI]
   │
   ▼
Teamlead DAG Planner (Тимлид) ──► Mechanical Spec Gate (Go/Rust/React vs ML_DSP_EXCEPTION, 0 retired models)
   │                               Decomposes R into Task Dependency DAG (T01..Tn)
   ▼
Deterministic Priority-Inheritance Scheduler (Диспетчер / Очередь)
   • Project Rank (№1..№N)
   • Recovery-First (d-fix jumps queue if Book has proven recovery decision)
   • Priority Inheritance (blocker inherits highest dependent priority with "Поднята для Txx")
   • Quota & Multi-Family Router (Codex / Antigravity Neon / Devin Pro / OpenCode Go)
   • Queue-Deviation Auditor (Отклонения от очереди)
   ▼
Isolated Zero-Friction Worker Execution (Исполнитель via Herdr + git worktree)
   • Auto pre-trusts worktree in ~/.codex/config.toml (zero TUI hang!)
   • Auto binds exact herdr.space + readable zero-prose status tab
   • Effort routing: Brownfield=medium | Bluefield=high | Greenfield=persistent
   • Lease fencing + heartbeat watchdog + wall/idle timeout
   ▼
Verification, Independent Acceptance & Self-Healing Loop
   • L1 Per-Test-File Runner (captures per-file duration, CPU, peak MiB, exit code, failing test)
   • Hygiene Gate (0 PII, 0 secrets, 0 retired models, clean git status)
   • Independent Cross-Family L2 Critic (Приёмка: worker_family != critic_family, read-only)
   • Bounded Auto-Rework (Возврат · 1..N with exact P0/P1 findings)
   • 3rd-Family Arbiter (Арбитраж) on deadlock / critic disagreement
   ▼
Autonomous Release, Staging Preview & Live Proof (D-116 + d-fix)
   • Authorized repos: auto-merge -> push main -> verify CI -> deploy -> live smoke check
   • Stamps "Выпуск подтверждён в книге" (immutable release proof in Book)
   • Auto-Rollback + Recovery-First d-fix on first deploy failure
   • Hard Red Stops ONLY -> Q (Вопрос) in Telegram #Needs-You & Web UI -> bound D (Решение)
```

---

## 2. Core Data Model: The Immutable Book of Facts («Книга»)

Single source of truth stored in **SQLite WAL** (`modernc.org/sqlite`, `0700` dir / `0600` DB, atomic transactions, zero split-brain across JSON files).

### 2.1 Five First-Class Entity Types (`R / T / W / Q / D`)
1. **`R` — Просьба (Request):** Owner request from Telegram `#Intake`, Web UI, or CLI. Fields: `id` (`R1..`), `project_id`, `title`, `outcome` (definition of done), `raw_text` (stored as `DATA_ONLY`), `priority`, `status` (`intake | planning | active | blocked | done | cancelled`), `created_at`, `closed_at`.
2. **`T` — Задача (Task DAG Node):** Executable step owned by a Request `R`. Fields: `id` (`T01..`), `request_id`, `project_id`, `parent_task_id`, `title`, `role` (`teamlead | worker | check | critic | arbiter | release | recovery`), `deps` (`[]task_id`), `base_priority` (`1..5`), `effective_priority` (computed via DAG inheritance), `boosted_for` (`task_id` + reason when elevated), `effort` (`medium | high | persistent`), `status` (`queued | waiting_deps | running | checking | reviewing | arbitrating | rework | waiting_owner | releasing | done | failed | stopped`), `rework_count`, `max_rework`, `release_state` (`not_required | merge_only | unverified | recorded | verified_in_book`), `worktree_path`, `branch`, `candidate_sha`, `verified_sha`.
3. **`W` — Слова (Verbatim Words):** Exact timestamped owner instructions, scope clarifications, and constraints preserved verbatim and linked to `R`/`T`/`D` so no nuance is lost across agent turns or compactions.
4. **`Q` — Вопрос (Escalation):** Created ONLY when genuinely blocked (Hard Red Stop, ambiguous product fork, or unresolvable Arbiter escalation). Fields: `id` (`Q1..`), `task_id`, `project_id`, `kind` (`red_stop | decision | permission | auth | timer`), `question`, `options[]` (first marked `recommended`), `reversible` (bool), `auto_accept_at` (D-115: `+5 min` ONLY for enrolled reversible technical choices; `NULL` forever for Hard Red Stops!), `status` (`open | answered | auto_accepted | expired | cancelled`).
5. **`D` — Решение (Bound Decision):** Immutable owner (or D-115 reversible auto-accept) decision bound to exact `Q` + SHA + rationale, OR proven recovery decision authorizing `d-fix` priority preemption.

### 2.2 Immutable Run, Check, Telemetry & Event Log (Time-Travel Ready)
- **`runs`:** Every execution attempt (`run_id`, `task_id`, `attempt_no`, `role`, `provider`, `model`, `family`, `machine_id`, `herdr_tab`, `started_at`, `ended_at`, `status` (`running | ok | fail | stopped | rate_limited | timeout`), `error_summary`, `is_rework`, `exit_code`, `tokens_in`, `tokens_out`, `cost_usd_micro`, `limit_hit` bool).
- **`check_files`:** Per-test-file breakdown for every verification run (`run_id`, `file_path`, `passed`, `failed`, `skipped`, `duration_ms`, `cpu_ms`, `peak_mem_mib`, `exit_code`, `first_failure`).
- **`machine_samples`:** Periodic telemetry samples (`machine_id`, `ts`, `online`, `cpu_pct`, `load_1m`, `mem_total_mib`, `mem_free_mib`, `disk_pct`, `other_cpu_pct`, `dispatcher_heartbeat_ts`, `per_run_json` attributing CPU % & MiB RAM to each active `run_id`!). Missing sample intervals remain explicit gaps (`null` — NEVER interpolated as 0%!).
- **`queue_snapshots` & `queue_deviations`:** Exact candidate rankings at each scheduler tick + explicit deviation log if a lower-priority task ran ahead of a ready higher-priority task.
- **`book_events`:** Monotonic append-only event stream (`seq`, `ts`, `entity_type`, `entity_id`, `event_kind`, `payload_json`, `sha256_prev`, `sha256`) enabling **exact point-in-time Time-Travel replay (`?at=<RFC3339>`)** across all 5 views!

---

## 3. Autonomous Production Engine Behavior (`v3/internal/...`)

### 3.1 Strict Separation of Roles & Model Policy
- **Zero Retired Models (Hard P1):** Mechanically reject `gemini-4-argon`, `gpt-6.2-astra`, `gpt-6.2-sol`, `claude-sonnet-*` in config loading, planner output, and dispatch.
- **Active Multi-Family Model Pool:**
  - `openai`: `gpt-6.3-astra` (Codex CLI)
  - `google`: `gemini-4-neon` (flagship), `gemini-4-hydrogen` (fast/downscale) (Antigravity `agy`)
  - `anthropic` / `devin`: `claude-opus-5.5`, `swe-2.1` (Devin Pro CLI)
  - `opencode`: OpenCode Go seats
- **Strict Cross-Family Acceptance Invariant:** `critic.family != worker.family`, and on Arbiter escalation `arbiter.family ∉ {worker.family, critic.family}` (when 3rd family has quota; fails closed to Owner `Q` if no independent critic is available — NEVER self-approves!).
- **Quota-Aware Routing:** Reads live subscription quota snapshots (`cloud-worker-usage.json` / provider headers) and routes around exhausted pools (e.g., if Anthropic 7d < 5%, automatically picks `gemini-4-neon` or `devin` for L2 instead of failing). Records every rate-limit event (`Лимит`) into `runs` + Diagnostics.

### 3.2 Deterministic Scheduler (`internal/scheduler`)
At every tick (and on event wakeup):
1. **Priority Inheritance:** Traverse DAG backward from every incomplete task; `effective_priority(u) = min(base_priority(u), min_{v depends on u} effective_priority(v))`. Record `boosted_for = v` whenever `effective_priority(u) < base_priority(u)`.
2. **Recovery-First Preemption:** Any ready `recovery` (`d-fix`) task backed by a proven failure + recovery decision `D` in the Book sorts ahead of normal work within project rank.
3. **Deterministic Total Order:** `(is_proven_recovery DESC, effective_priority ASC, project_rank ASC, created_at ASC, task_id ASC)`.
4. **Admission Controls:** Respects machine free RAM (`memoryPerSlotMiB`), global + per-project concurrency caps, single-writer fencing per `(repo_id, branch)`, and kill-switch state.
5. **Queue Deviation Audit:** Verifies every dispatched task matches top admissible candidate; logs any exception to `queue_deviations` for Diagnostics.

### 3.3 Zero-Friction Herdr + Worktree Runtime (`internal/runtime`)
- **Auto Pre-Trust:** Before spawning Codex in any new worktree/repo, atomically ensures `[projects."<abs_path>"]\ntrust_level = "trusted"` in `~/.codex/config.toml` (mode `0600`) so NO worker ever hangs on `"Trust this folder?"`!
- **Herdr Space Binding & Readable Status Tabs:** Resolves exact `herdr.space` from `~/.local/state/herdr-core/default/docs.json` for all 9 projects; emits OSC 0 + OSC 7501 + readable zero-prose status panel for every worker/critic/arbiter tab (zero blank black screens!).
- **Lease Fencing & Orphan Recovery:** Every running task holds a SQLite lease renewed by heartbeat; on daemon restart, recovers/reconciles live Herdr terminals without duplicating runs or losing receipts.
- **Zero-Coupling (`D-33`, `D-114`):** Zero dependency on BB or `getbb.app`.

### 3.4 Autonomous Verification, Release & Auto-Recovery (`internal/verify`, `internal/release`)
- **Mechanical Spec Gate (`new-service-stack-guard`):** Enforces `Go` / `Rust` / `React 19 SPA` unless explicit `ML_DSP_EXCEPTION:` is documented; rejects retired models.
- **L1 Per-Test-File Capture:** Built-in runners/parsers for Go (`go test -json -race`), Pytest (`--junitxml`/per-file timing), Node (`node --test`), and Playwright, measuring wall time, CPU, peak RSS MiB, and exact failing test per file.
- **Hygiene Gate:** Scans diff for secrets/API keys/private keys/tokens/PII/emails before any push or merge.
- **D-116 Autonomous Green Pipeline:** On authorized repos (configured per project in `fleet.yaml`, with `personal-intel` and `moml-course` hard-locked `push_allowed: false`!):
  - After L1 PASS + Cross-Family L2 `APPROVE` + Hygiene PASS:
  - Fast-forward/merge cleanly → push `main` → monitor Cloud Build CI (if configured) → run project deploy hook → run live post-deploy smoke probe (`[LIVE VERIFIED]`) → stamp `Выпуск подтверждён в книге`!
  - **Auto-Recovery (`d-fix`):** If deploy or post-deploy smoke fails: automatically roll back to previous verified release, record failure evidence in Book, create a proven recovery decision + high-priority `d-fix` task (bounded to 1 silent auto-fix cycle; if second attempt fails, escalate to Owner `Q` in `#Needs-You`).
- **Hard Red Stops (ALWAYS require Owner `D` in `#Needs-You` / Web UI):** `git push --force` or history rewrite, secrets/PII detection, publishing strictly private repos, paid spend over cap, destructive delete, external messages/grades sent to real people.

### 3.5 Fleet Telemetry Agent & Non-Double-Counted Diagnostics (`internal/telemetry`, `internal/diagnostics`)
- **Machine Telemetry (`df3-agent` mode inside the same single Go binary!):** Runs lightweight (`<10 MB RAM`) on `cloud-worker`, `cloud-hub`, and optionally `laptop` — samples Linux `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `statfs`, and per-PID-tree CPU/RSS for active factory runs, pushing signed/authenticated samples to the Book (`cloud-worker` controller) every 15s. Missing heartbeats render as honest `Нет замера` gaps.
- **Non-Double-Counted Wall-Clock Diagnostics:** Computes exact interval union across `[start, end)` spans in any time window (`24h` / `7d` / custom):
  - `Работа` (pure implementation time)
  - `Проверка` (pure L1/L2 verification time)
  - `Работа и проверка одновременно` (exact overlap — zero double counting!)
  - `Переделка` (time after first `Возврат`)
  - `Ожидание` (queue + dependency + owner wait)
  - Plus: `Лимиты за сутки`, `Остановки за 24 ч`, `Пропуски по расписанию`, `Повторные тревоги`, `Отклонения от очереди`, `Сигнал диспетчера`.

---

## 4. World-Class Embedded Observatory UI (`v3/web`, `//go:embed`)

**Stack:** `React 19 + Vite 6 + TypeScript (strict) + Tailwind CSS v4 + TanStack Query v5`, embedded directly into the single Go binary (`cmd/df3`).  
**Design Craft (`frontend-design-craft`):** Read `~/.agents/skills/frontend-design-craft/SKILL.md` and `references/tactile-physics.md` AND inspect the 6 reference screenshots in `/tmp/mdf-ref-screens/` (`mdf-desktop-1440.png`, `mdf-mobile-390.png`, `mdf-queue.png`, `mdf-machines.png`, `mdf-gantt.png`, `mdf-book.png`). Craft our own unmistakable, crisp **Darkfactory v3** design system supporting **BOTH Dark (`t3-graphite` Leica Matte Graphite) and crisp Light themes**, zero generic AI slop, `tabular-nums`, accessible contrast, keyboard navigation, and smooth tactile controls.

### 4.1 Five Core Views + Dual Modes (`Простой | Pro`) + Time-Travel
1. **`Схема` (`?page=map`):**
   - Interactive layered SVG/HTML Task Dependency DAG per Request (`R`), showing role, status icon (`Готово`, `В работе`, `Повтор`, `Ожидание`, `Ждёт ответа`, `Ошибка`), priority flag, duration, and dependency edges.
   - **Time-Travel Bar:** `▶ / ⏸` playback, `< HH:MM >` scrubber across Book history, **`К сбою`** instant jump to last failure/rework, **`Сейчас`** return to live!
   - Clicking any task opens a clean detail drawer: runs history, `Возвраты`, per-test-file breakdown (`test-files` table with CPU/MiB/failing test!), L2 verdict summary, release proof status (`Выпуск подтверждён в книге`), and linked `W`/`Q`/`D` records.
2. **`Очередь` (`?page=queue`):**
   - **Кандидаты на запуск:** Ranked ready queue showing global candidate rank (preserved when filtering by project!), effective priority, **`Поднята для Txx`** priority-inheritance badge, recovery-first badge, and `? Как выбирают` policy explainer popover.
   - **Зависимости:** Blocked tasks with exact blocking task IDs (`T05 ← T03`) and project rank (`№1`).
   - **Pro mode:** `Отклонения от очереди` audit panel + live quota/slot capacity strip.
3. **`Машины` (`?page=machines`):**
   - Per-host swimlane timeline (`cloud-worker`, `cloud-hub`, `laptop`, `cloud-brain`) showing host role, live CPU %, free RAM, disk %, and **every active/completed/failed/retried run placed directly on its host's timeline** + `Прочие процессы` + honest `Нет замера` when offline!
   - Synced with the exact same Time-Travel Scrubber!
4. **`Гант` (`?page=gantt`):**
   - Per-task Gantt across all projects & machines showing parallel checks, failed attempts (red hatched bars), immediate retries, rework spans, and rate-limit pauses — filterable by project & machine, synced with Time-Travel!
5. **`Книга` (`?page=book`):**
   - Left sidebar: Entity lens (`Задачи | Просьбы | Слова | Вопросы | Решения`) + `Проекты по важности` (`Все проекты`, `№1..№N` with live counts).
   - Main pane: 3 view switchers (`Список | Доска | Путь`), `Все | Активные` filter, live search, status/project filters, interactive **New Request (`+ Новая просьба`)** and **Answer Question (`Q → D`)** actions (owner-authenticated, fail-closed!).
   - **Pro mode Diagnostics Drawer/View:** Non-double-counted wall-clock breakdown, `Лимиты за сутки`, `Остановки за 24 ч`, `Пропуски по расписанию`, `Повторные тревоги`, `Сигнал диспетчера`, per-test-file resource peaks!
6. **Global Controls & Mobile First (`390×844`):**
   - Top bar: `Простой | Pro` toggle, Dark/Light theme toggle, Settings popover (`Стартовый экран`, `Размер текста A-/A+`, `Часовой пояс`, `Демо / Рабочие данные`).
   - Mobile (`390px`): fixed bottom 5-tab bar (`Схема | Очередь | Машины | Гант | Книга`), compact DAG + stacked interactive task cards, zero horizontal overflow!
   - **Built-in Interactive Demo Mode (`Демо`):** Rich seeded multi-project autonomous story (3 ranked projects, 14 tasks, parallel checks, a failure + automatic retry + recovery, acceptance, verified publication, 5 machines with 1 offline node) so every single view, scrubber, and diagnostic works out of the box — with 1-click switch to **Live Production Book**!

### 4.2 Unified Telegram Ops & Offline HTML Surface (`internal/telegram`, `internal/htmlsnap`)
- **Telegram Mini App (`/miniapp/`):** Serves the exact same mobile-first Observatory UI over strict Telegram `initData` HMAC-SHA256 verification (timingSafeEqual, `auth_date <= 300s`, exact `TELEGRAM_OWNER_USER_ID` match, strict CSP `script-src 'self'; style-src 'self'`, zero secrets/URL leaks).
- **Offline Single-File HTML Snapshot (`📄 HTML-срез`):** Zero-script, zero-external-URL, zero-secret self-contained HTML report rendered directly from the Book (fleet + queue + active DAG + verified releases + diagnostics).
- **Telegram Forum Topics (`#Cockpit`, `#Intake`, `#Needs-You`, `#Shipped`, `#Alerts`):** Driven natively from Book events — `#Intake` text/voice creates `R` + `W`, `#Needs-You` delivers `Q` cards with inline buttons writing bound `D` directly into the Book (D-115 5m reversible auto-accept; Hard Red Stops wait forever), `#Shipped` posts clean human-readable release updates (`Выпуск подтверждён в книге` with short 7-char SHA + proof summary, zero hash dumps, zero historical floods!).

---

## 5. Compatibility, Migration & Cutover Safety

- **Zero Disruption to Live v2:** Build everything cleanly inside `v3/` (Go module `v3/go.mod`, embedded SPA `v3/web/`, unified binary `v3/bin/df3`, `v3/Makefile`, `v3/cloudbuild.yaml`). Do NOT break existing live v2 code or tests!
- **v2 Fleet Importer & Board Bridge (`df3 import-fleet`):** Reads existing `~/.config/darkfactory/fleet-projects.yaml`, 9 project policies, and `@vercel/board` open tasks into the v3 Book cleanly and idempotently (zero duplicate imports!).
- **Cutover & Shadow Mode Runbook (`v3/docs/CUTOVER_V3.md`):** Document exact shadow-mode deployment alongside v2 (`df3` running read-only + live telemetry + live Observatory on its own port), side-by-side verification, and atomic cutover switch + instant rollback to v2.

---

## 6. Verification & Definition of Done (No Corners Cut)

1. **Go Backend & Concurrency (`go vet ./...`, `go test -race -count=1 ./...`):**
   - Property/invariant tests for Book append-only hash chain & Time-Travel replay determinism;
   - Scheduler tests: priority inheritance chains, recovery-first preemption, project rank tie-breaking, queue-deviation detection, single-writer lease fencing;
   - Non-double-counted wall-clock diagnostics tests (overlapping intervals, rework boundary, gap handling);
   - Per-test-file parser tests (Go JSON, Pytest, Node TAP);
   - Security & adversarial tests: SSRF/origin guard, Telegram HMAC forgery/expiry/wrong-user, CSP strictness, offline HTML zero-script/zero-secret/XSS escaping, Hard Red Stop refusal (force push, private repo `personal-intel`/`moml-course`, secrets in diff, retired models rejected);
   - Full **end-to-end autonomous pipeline simulation test** (mocked workers/critics, real git repos + worktrees + SQLite Book): `R → Teamlead DAG → Parallel Workers → L1 fail → Auto-Rework → L1 pass → Cross-Family L2 REQUEST_CHANGES → Rework → Cross-Family L2 APPROVE → Merge + Deploy fail → Auto-Rollback + Recovery-First d-fix → Deploy smoke PASS → Выпуск подтверждён в книге`!
2. **React 19 Frontend & Visual Craft (`npm run build`, `tsc --noEmit`, Vitest, Playwright E2E + Real Chromium Visual Audit):**
   - `CGO_ENABLED=0 go build` embeds `v3/web/dist` into a single static binary `v3/bin/df3` (`< 25 MB` RAM at runtime!).
   - Run real headless Chromium Playwright tests & capture screenshots across **ALL 5 views (`Схема`, `Очередь`, `Машины`, `Гант`, `Книга`)** in **both `1440×960` desktop AND `390×844` mobile**, in **both Dark & Light themes**, AND **`Pro` mode Diagnostics** — **visually inspect every screenshot with your own multimodal vision** and fix every layout/alignment/contrast/overflow defect until zero issues remain!
3. **Live Local Smoke (`df3 serve --demo` & `df3 import-fleet --dry-run`):**
   - Start compiled static `v3/bin/df3`, verify API endpoints, SSE live updates, Time-Travel scrubbing, Mini App HMAC 403/200, offline HTML snapshot generation, and real fleet config import against `~/.config/darkfactory/fleet-projects.yaml` (strictly read-only dry-run on live fleet!).
4. **Clean Git Hygiene:**
   - Clean atomic commits on `feat/darkfactory-v3-autonomous`, clean `git status`, `0` PII/secrets, `NO git push` (leave ready for independent cross-family L2 audit and live cutover!).
   - Write crisp completion receipt to `v3/OUT_V3_RECEIPT.md` with exact test counts, binary size, RAM footprint, screenshot paths, and 1-command local demo preview instructions.
