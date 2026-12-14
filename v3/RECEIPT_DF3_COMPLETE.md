# Darkfactory v3 Complete Observatory, Telemetry Meter, Herdr Panel & Test Barrage Receipt

- **Branch:** `feat/df3-full-observatory` (based on `main` `3f2313cb`)
- **Status:** All 4 pillars implemented, verified locally, visually audited, and ready for deployment cutover (**zero external `git push` performed**).

---

## Pillar 1 — Web Observatory UI Upgrade (`v3/web/` + `v3/internal/api/`)

- **Zero-Friction Owner Access:**
  - Centered inline owner key-entry card (`.authCard`) shown directly on unauthenticated live mode instead of hiding behind the Settings gear.
  - Optional browser persistence (`localStorage` key `df3_owner_key`) with explicit `Выйти` reset control in Settings, key verification on `Применить`, and automatic Settings drawer closure on success.
  - Smart request defaulting (`pickDefaultRequest` in `v3/web/src/model.ts`) ranks active running work → open work → newest completed request (`R3` instead of stale stopped `R1`), while preserving `?page=...` and `?mode=...` navigation.
  - Added `HEAD /` and `GET`/`HEAD /healthz` (`200 OK`) in `v3/internal/api/server.go` while keeping strict CSP, Host check, MiniOnly isolation, Bearer/TMA auth, and strict JSON decoding intact.
  - Projected `Probes` (provider probe statuses such as `devin: QUOTA_UNAVAILABLE`) and task `Branch` for authenticated owner views while continuing to strip `Worktree`, `Source`, `Leases`, `Samples`, `Signals`, and Mini App sensitive fields.
- **Contact-Sheet `Схема` (DAG) & Rich Detail Inspector:**
  - Multi-task DAG columns with stage headers, curved SVG Bézier wires, short commit SHAs, open-question chips, inline 4-stage pipeline micro-rails (`Исп · L1 · L2 · Proof`), model family, elapsed time (`tabular-nums`), and Book Proof badges.
  - Single-task requests render the full 4-stage pipeline DAG (`Исполнитель → Проверка L1 → Приёмка L2 → Доказательство`) with aligned column headers and wires.
  - Right-hand `<dialog>` Detail Inspector displays request text & acceptance criteria, profile (`quick` / `feature` / `hardened` / `research`), SHA & branch, 4-stage summary, Book Proof card with release stage pills, full runs list (`worker`, `check`, `critic`, `arbiter`), L1 checks table, and **inline 1-click decision controls** whenever an open `Q#` exists on that task.
- **Interactive `+ Новая задача` Intake Modal:**
  - Accessible directly from `Схема` and `Очередь` when `--write` + owner auth are active (`Новая просьба` also preserved in `Книга`), supporting all 9 enrolled projects, all 4 profiles (`quick`, `feature`, `hardened`, `research`) with automatic project-default preselection, `POST /api/request`, and direct jump to the newly created request.
- **Live `Машины` + Quotas + `Гант` + `Книга`:**
  - Dedicated Fleet Hardware Cards (`Узлы парка`: Online jewel LED, CPU%, RAM free/total MiB, Disk%, Load, active run chips) alongside Provider Quota Bars (`Квоты провайдеров`: `agy/gemini-4-neon`, `codex/gpt-6.3-astra`, plus `devin` probe status) above the ruled time tracks.
  - Clean empty-queue fallback with recent requests in `Очередь`, flush-left project sidebar in `Книга`, darkroom graphite & warm porcelain themes, `0` console errors, and `0px` horizontal overflow at `1440px` and `390px`.

### Visual Proof Screenshots (Live Book Copy + Live `df3 meter --once` Telemetry)

All 6 screenshots captured via headless Chromium against a temporary read-only copy of live `~/.local/state/df3-live/book.db` + signed live `cloud-worker` sample (`0` console errors, `scrollWidth === viewport.width`):

- `~/.local/state/df3-full-persist/shots/desktop_schema.png` (`1440×900`, default `R3` 4-stage pipeline `T03 → L1 → L2 → PROOF`)
- `~/.local/state/df3-full-persist/shots/desktop_queue.png` (`1440×900`, resource/quota strip + recent requests)
- `~/.local/state/df3-full-persist/shots/desktop_machines.png` (`1440×900`, live `cloud-worker` CPU/RAM/Disk/LA card + `agy`/`codex`/`devin` quotas + timeline)
- `~/.local/state/df3-full-persist/shots/desktop_gantt.png` (`1440×900`, per-task execution lanes)
- `~/.local/state/df3-full-persist/shots/desktop_book.png` (`1440×900`, all 9 enrolled projects + ledger rows)
- `~/.local/state/df3-full-persist/shots/mobile_390.png` (`390×844`, `scrollWidth=390`, compact wiring bar + mobile card + bottom nav)

---

## Pillar 2 — Live Machine Telemetry (`df3 meter` + Systemd Unit)

- Added `df3 meter` CLI subcommand (`v3/cmd/df3/meter.go`, wired in `v3/cmd/df3/main.go`) built on `v3/internal/telemetry/meter`:
  - Flags: `--url`, `--machine`, `--role`, `--key-file`, `--interval`, `--once`, repeatable `--spools-dir` (recursively picks up direct regular project spool subdirs), `--herdr`, `--herdr-registry`.
  - Clamped Linux CPU/Disk percentages to `[0, 100]` in `v3/internal/telemetry/meter/meter.go`.
- Added strict `0600` regular-file HMAC key loaders (`v3/internal/telemetry/keys.go`, `O_NOFOLLOW`, rejecting symlinks and non-`0600` permissions, supporting JSON object, `KEY=VALUE` env, and single-line key formats).
- Added `--meter-keys-file` / `DF3_METER_KEYS_FILE` support in `df3 serve --write` so production `POST /api/sample` works seamlessly without env-JSON escaping.
- Added systemd user service template `v3/ops/cutover/systemd/df3-meter.service`.
- Added Go `-race` tests in `v3/cmd/df3/meter_test.go` proving `0600`/symlink enforcement and `df3 meter --once` posting a signed sample to `df3 serve --write --meter-keys-file` that immediately appears in `GET /api/state?mode=live` (`Hosts["cloud-worker"]`).

---

## Pillar 3 — Native Herdr `df3` Panel Mod (`ops/herdr/app/mods/factory-map/`)

- Completely migrated `ops/herdr/app/mods/factory-map/main.js` and `ops/herdr/app/mods/factory-map/workspace.js` off dead v2 `cloud-brain` `SNAPSHOT_URL` / `vercel-board` (`#34086`) onto live `df3`:
  - Tiered live data loading: optional direct authenticated HTTPS (`https://cloud-worker.tailb08621.ts.net:7313/api/state?mode=live`) → zero-setup loopback `http://127.0.0.1:7313/api/state?mode=live` via `exec` on `cloud-worker` (key stays on `cloud-worker`, passed over `curl -K -` stdin) → graceful fallback to `df3 status --book ~/.local/state/df3-live/book.db --json` on `cloud-worker`.
  - Compact 4-tab GPUI instrument (`430px` sidebar + expanded full tab):
    - **`Схема`**: smart-ranked request selector + visual task pipeline nodes (`Worker → L1 → L2 → Proof`) + multi-task DAG layers in expanded view; clicking any task focuses its real Herdr terminal tab/pane in its Space.
    - **`Очередь`**: all 9 enrolled projects with requests/tasks + inline `+ Новая задача` composer invoking `df3 request --write` with safe positional argv (zero shell injection).
    - **`Машины`**: live CPU / RAM / Disk / Online status for `cloud-worker`, `cloud-hub`, `cloud-brain` + `agy` / `codex` / `devin` quota bars.
    - **`Книга`**: open `NeedsYou` questions with 1-click Answer buttons (`POST /api/answer` with strict SHA binding) + Book Proofs (`P#`).
  - Prominent compact `Web ↗` button opening `https://cloud-worker.tailb08621.ts.net:7313/`.
- Added comprehensive Node test suite `ops/herdr/herdr-df3-panel.test.mjs` (6/6 passing).

---

## Pillar 4 — Full Factory Test Barrage & Verified Counts

- Added `TestFullFactoryDAGReworkAndReleaseRollback` in `v3/internal/engine/full_lifecycle_test.go` proving under `-race` against a disposable local bare Git remote (zero external pushes):
  - Multi-task DAG (`T01` → `T02 || T03` parallel with rendezvous barrier `peakWorkers >= 2` → `T04` fan-in release).
  - L1 test failure → automatic rework (`Rework == 1`) → L1 pass → independent cross-family Blind L2 (`openai/gpt-6.3-astra` vs `google/gemini-4-neon`, `REQUEST_CHANGES` → rework #2 → `APPROVE`).
  - Full staging release pipeline: `push → ci → deploy → smoke FAIL → verified rollback` on the disposable bare remote → Book Proof `P1` (`Failed: smoke`, `Rollback: baseSHA`) → automatic recovery task `T05` (`Priority: 1`) + `Decision D1` → `T05` passes `push → ci → deploy → smoke` → verified Book Proof `P2` (`verified_in_book`, bare remote HEAD verified, all 5 DAG artifacts verified).

### Verified Suite Results

| Suite | Command | Result |
| :--- | :--- | :--- |
| Go Vet + Race Suite (14 packages) | `go vet ./... && go test -race -count=1 ./...` | **104 Go tests PASS** (all 14 packages green) |
| TypeScript Typecheck | `cd v3/web && npx --no-install tsc --noEmit` | **PASS** (0 errors) |
| Model Unit Checks (Node) | `cd v3/web && node --test checks/*.test.mjs` | **5 / 5 PASS** |
| Controls Unit Tests (Vitest) | `cd v3/web && npm test` | **8 / 8 PASS** |
| Playwright E2E + Visual/A11y | `cd v3/web && npm run e2e` | **31 / 31 PASS** (390px + 1440px, graphite + light) |
| Black-Box Binary Smoke | `node v3/web/tests/smoke.mjs` | **PASS** (`replay=37 SSE=37→38`, `server=20728KiB`, `agent=7908KiB`) |
| Telemetry Agent Memory Soak | `node v3/web/tests/meter.mjs` | **PASS** (`VmHWM [8028, 8488, 8560] KiB < 10 MiB`) |
| Herdr Native df3 Panel Mod | `node --test ops/herdr/herdr-df3-panel.test.mjs` | **6 / 6 PASS** (0 dead v2 references) |

---

## Production Deployment Steps (Post-Merge on `cloud-worker` / `cloud-hub` / `cloud-brain`)

1. **Install updated `df3` binary on `cloud-worker`:**
   ```bash
   make -C v3 build
   install -m 0755 v3/bin/df3 ~/.local/bin/df3
   ```
2. **Provision `0600` HMAC meter keys file (`~/.config/df3/meter-keys.json`):**
   ```bash
   mkdir -p -m 0700 ~/.config/df3
   python3 -c 'import json,secrets; print(json.dumps({"cloud-worker": secrets.token_hex(32), "cloud-hub": secrets.token_hex(32), "cloud-brain": secrets.token_hex(32)}))' > ~/.config/df3/meter-keys.json
   chmod 0600 ~/.config/df3/meter-keys.json
   ```
3. **Wire `--meter-keys-file` into `df3 serve` (`df3-serve.service` / `serve.env`):**
   - Pass `--meter-keys-file %h/.config/df3/meter-keys.json` (or set `DF3_METER_KEYS_FILE=%h/.config/df3/meter-keys.json`) and restart `df3-serve.service`.
4. **Install & enable `df3-meter.service`:**
   ```bash
   install -m 0644 v3/ops/cutover/systemd/df3-meter.service ~/.config/systemd/user/df3-meter.service
   systemctl --user daemon-reload
   systemctl --user enable --now df3-meter.service
   df3 meter --once --url http://127.0.0.1:7313/api/sample --machine "$(hostname -s)" --role worker --key-file ~/.config/df3/meter-keys.json --spools-dir ~/.local/state/df3-live/spools --herdr
   ```
5. **Deploy updated Herdr `factory-map` mod to local Herdr app directory:**
   - Sync `ops/herdr/app/mods/factory-map/{main.js,workspace.js}` via `ops/herdr/deploy-herdr.mjs` (or reload Herdr panel) and verify `Схема` / `Очередь` / `Машины` / `Книга` + `Web ↗`.
