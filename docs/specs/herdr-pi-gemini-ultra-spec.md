# Specification: Herdr `Pi · Gemini Ultra` Honest Telemetry Card & `Codex Pro` Anti-Blink (Stale-While-Revalidate)

Status: active (`D7`: `PIGU-R1-01` closed by Owner on `2026-12-18` after verifying the 1h Google access token expired at `2026-12-17T23:35:47Z`, refresh/dpopKey unexposed, and Lead moved to a fresh clean-transcript session; all 7 technical findings `PIGU-R1-02..08` resolved; daytime live deploy including `laptop` and `D-116` push authorized after green L1 + cross-family L2 `book.Proof` + `0` hygiene hits)
Owner Directive: Approved by Owner (`2026-12-17` via CTO handoff):
1. Do **NOT** touch, alter, or remove the existing `OpenCode Go` subscription card.
2. Add an honest **`Pi · Gemini Ultra`** card beside `OpenCode Go` for the Google AI Ultra 3rd-party pilot pool (provider `google-ai-ultra` in Pi, ending `2027-01-09`) with **ZERO fake percentages**: show real OAuth status (`connected` / `expired` / `disconnected`, plus `daysLeft` to `2027-01-09`), local session token totals (`in / cache / out`) and request counts across `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, and `gemini-3.5-flash-lite` for both **Today (UTC)** and the **Observed Pilot Window (up to `2027-01-09T00:00:00Z`)**, plus honest rate-limit state (`OK` vs `429 Exhausted`).
3. Smooth transient `Codex Pro: error` blinks via stale-while-revalidate in `df-status/main.js` (holding the last valid `codex` reading across **2** consecutive failed/timeout/missing/invalid ticks with a soft `stale` indicator in `factory-map/main.js`, and switching to a visible `error` state ONLY after `>= 3` consecutive failed ticks).

Daytime Execution Directive (Owner `2026-12-18`, Book Decision `D7`): Execute cleanly through `dfc` -> `book.Proof` -> local `ff-only` `main` integration -> SHA-pinned `cloud-worker` install of `pi-gemini-ultra-telemetry.mjs` via `deploy-herdr.mjs --files` + live desktop Herdr app deployment (`deploy-herdr.mjs` onto online `laptop`) + live verification (`D-118`).

## 1. Component Contracts

### 1.1 `ops/herdr/pi-gemini-ultra-telemetry.mjs` (Pure Node.js ESM Collector)
- **Zero external dependencies** (`node:fs/promises`, `node:os`, `node:path`, `node:url` only).
- Exports:
  - `PILOT_MODELS = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.5-flash-lite"]`
  - `PILOT_END_MS = Date.UTC(2027, 0, 9)` (`2027-01-09T00:00:00Z`)
  - `RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000` (15 minutes)
  - `MAX_CLOCK_SKEW_MS = 60 * 1000` (60 seconds)
  - `async function collectPiGeminiUltra({ authPath, sessionsDir, nowMs = Date.now(), pilotStartMs = null, pilotEndMs = PILOT_END_MS } = {})`
- **Strict Secret Hygiene & File Confinement:**
  - Read `authPath` (default `join(homedir(), ".pi", "agent", "auth.json")`) ONLY after `lstat` confirms a regular non-symlink file `<= 1 MiB`. Parse JSON and inspect ONLY `doc?.["google-ai-ultra"]`:
    - `hasAccess = typeof entry.access === "string" && entry.access.length > 0`
    - `hasRefresh = typeof entry.refresh === "string" && entry.refresh.length > 0`
    - `expiresAtMs = typeof entry.expires === "number" && Number.isFinite(entry.expires) ? entry.expires : null`
    - **NEVER copy, return, serialize, or log any token, refresh string, DPoP key, or nonce!**
  - Compute `oauth.status`: `"disconnected"` (entry absent/non-object), `"connected"` (`hasAccess && expiresAtMs !== null && expiresAtMs > nowMs`), else `"expired"` (preserving `hasRefresh`).
  - Compute `daysLeft = Math.max(0, Math.ceil((pilotEndMs - nowMs) / 86_400_000))`.
- **Session Log Aggregation & Observed Pilot Boundaries (`PIGU-R1-04`, `PIGU-R1-05` closed):**
  - Scan non-symlink session subdirectories (`<sessionsDir>/<slug>/*.jsonl`, skipping symlinks and files `> 16 MiB`; tolerant of missing directories or malformed JSONL lines).
  - Process lines where `row?.type === "message" && row?.message?.role === "assistant" && row?.message?.provider === "google-ai-ultra"`.
  - Parse `tsMs` from `row.timestamp` or `row.message.timestamp`; **strictly reject** unparseable timestamps AND future timestamps exceeding `nowMs + MAX_CLOCK_SKEW_MS` (`PIGU-R1-04`).
  - **Pilot window boundaries (`PIGU-R1-05`):**
    - Do NOT invent an unverified hardcoded start date. When `pilotStartMs` is `null` (default), include all observed historical messages with `tsMs <= pilotEndMs` and report `observedStartIso` (earliest included message ISO timestamp, or `null` if none) alongside `pilotEndIso = "2027-01-09T00:00:00Z"`. When an explicit finite `pilotStartMs` is injected (e.g. in tests), require `tsMs >= pilotStartMs && tsMs <= pilotEndMs`.
    - Strictly cap pilot totals at `tsMs <= pilotEndMs` so messages after `2027-01-09T00:00:00Z` NEVER inflate pilot counters (tested independently from `today`!).
    - `today` bucket counts messages whose UTC calendar date matches `nowMs` (and `tsMs <= nowMs + MAX_CLOCK_SKEW_MS`).
  - For both `today` and `pilot`, aggregate `{ requests, input, cacheRead, output, byModel }` pre-initializing all 4 `PILOT_MODELS` with `{ requests: 0, input: 0, cacheRead: 0, output: 0 }` using non-negative finite integer usage values.
  - **Honest Rate-Limit Detection (`PIGU-R1-04` closed):**
    - A message counts as rate-limit exhaustion **ONLY** when explicit rate-limit evidence is present: `msg.errorMessage` (string) matches `/\b429\b|RESOURCE_EXHAUSTED|quota.?exceeded|rate[- ]?limit/i` (NEVER `stopReason === "error"` alone, so unrelated network timeouts or OAuth errors NEVER falsely claim `429 Exhausted`!).
    - Track `last429AtMs` (for valid timestamps `<= nowMs + MAX_CLOCK_SKEW_MS`) and `lastSuccessAtMs` (for `msg.stopReason !== "error"` with positive token usage).
    - Emit `"429 Exhausted"` **IFF** `last429AtMs !== null && (nowMs - last429AtMs) <= RATE_LIMIT_WINDOW_MS && (lastSuccessAtMs === null || last429AtMs > lastSuccessAtMs)`; else `"OK"`.
    - Also emit `rateLimitUntilMs`: `last429AtMs + RATE_LIMIT_WINDOW_MS` when `rateLimitState === "429 Exhausted"`, else `null` (so the renderer can expire a 429 badge deterministically even during a failed-poll streak).
- **Output Schema (strictly NO `remPct`, NO `usedPct`, NO secrets):**
  ```json
  {
    "id": "pi-gemini-ultra",
    "label": "Pi · Gemini Ultra",
    "provider": "google-ai-ultra",
    "collectedAtMs": 0,
    "oauth": { "status": "connected", "hasRefresh": true, "expiresAtMs": 0 },
    "observedStartIso": "2026-12-17T00:00:00.000Z",
    "pilotEndIso": "2027-01-09T00:00:00Z",
    "daysLeft": 22,
    "rateLimitState": "OK",
    "rateLimitUntilMs": null,
    "today": { "requests": 0, "input": 0, "cacheRead": 0, "output": 0, "byModel": {} },
    "pilot": { "requests": 0, "input": 0, "cacheRead": 0, "output": 0, "byModel": {} }
  }
  ```
- CLI entrypoint (`node ops/herdr/pi-gemini-ultra-telemetry.mjs`): prints JSON to stdout and exits `0`.

### 1.2 `ops/herdr/app/mods/df-status/main.js` (`Codex Pro` Stale-While-Revalidate — `PIGU-R1-02`, `PIGU-R1-03` closed)
- Export pure helpers `isRenderableCodexProvider(pr)` and `smoothCodexTelemetry(state, incomingHub)`:
  - `isRenderableCodexProvider(pr)`: returns `true` **IFF** `pr?.id === "codex" && pr.status === "ok" && Array.isArray(pr.windows) && pr.windows.length > 0 && pr.windows.every((w) => w && typeof w.label === "string" && w.label.trim().length > 0 && typeof w.remPct === "number" && Number.isFinite(w.remPct) && w.remPct >= 0 && w.remPct <= 100)`.
  - `state` holds `{ lastGoodCodex: null, codexFailStreak: 0, codexFallback: null }` initialized in `DarkfactoryStatus.init()`.
  - **Case 1 (`incomingHub` is valid object with a renderable `codex` provider):**
    - Deep-clone into `state.lastGoodCodex`, reset `state.codexFailStreak = 0`, clear `state.codexFallback = null`, and return `incomingHub` unchanged (preserving exact `deepEqual` in `df-status.test.mjs`).
  - **Case 2 (`incomingHub` is `null` [hub timeout/RPC error], OR `incomingHub.quotas.providers` lacks `codex`, OR `codex` fails `isRenderableCodexProvider` — including `status: "ok"` with empty/malformed `windows`!):**
    - When `incomingHub === null` (hub timeout/unreachable):
      - Keep `this.hub = null` and `setShared("df.telemetry", null)` + `setShared("df.roles", null)` **fail-closed** (preserving `df-status.test.mjs:177`!).
      - Still advance `state.codexFailStreak += 1` whenever `state.lastGoodCodex` exists (or if hub timed out after a good codex sample), and expose a separate Codex-only display channel **`setShared("df.codexFallback", fallback)`**:
        - Streak `1..2`: `{ ...state.lastGoodCodex, stale: true, staleTicks: streak, lastError: "timeout" }`
        - Streak `>= 3`: `{ id: "codex", label: "Codex Pro", status: "error", stale: false, staleTicks: streak, windows: [] }`
        - When `state.lastGoodCodex === null`: `setShared("df.codexFallback", null)`.
    - When `incomingHub` is non-null, and `codex` is missing or fails `isRenderableCodexProvider`:
      - Compute normalized error status: if `codex` had `status === "ok"` (but empty/malformed windows!), normalize failure status to `"invalid_windows"` (NEVER leave `"ok"` with empty windows at tick 3 — closes `PIGU-R1-03`!); if `codex` was missing, `"missing"`; otherwise `String(codex.status || "error")`.
      - If `!state.lastGoodCodex` (cold-start with no cached valid sample): ALWAYS sanitize any non-renderable `codex` entry (whether `status === "ok"` or any error status, including `windows: [null]` or malformed window objects) by setting `windows: []` (and normalizing `status === "ok"` to `"invalid_windows"`, preserving other error statuses), so malformed `windows` NEVER reach `factory-map/main.js` before the first good sample (`PIGU-R1-03` closed!). If `codex` was absent altogether, return `incomingHub` unchanged.
      - If `state.lastGoodCodex` exists: increment `state.codexFailStreak += 1`:
        - Streak `1..2`: replace/append `codex` in a shallow-cloned `incomingHub.quotas.providers` with `{ ...state.lastGoodCodex, windows: clone, stale: true, staleTicks: streak, lastError: normErr }` and clear `df.codexFallback = null`.
        - Streak `>= 3`: replace/append `codex` in `incomingHub.quotas.providers` with `{ id: "codex", label: state.lastGoodCodex.label || "Codex Pro", status: normErr, stale: false, staleTicks: streak, windows: [] }` and clear `df.codexFallback = null`.
  - Keep ZERO extra `exec` calls in `df-status/main.js`.

### 1.3 `ops/herdr/app/mods/factory-map/main.js` (`Pi · Gemini Ultra` Card, Freshness Guard & `Codex Pro` Fallback/Stale Badge — `PIGU-R1-02`, `PIGU-R1-06`, `PIGU-R1-07` closed)
- **Strict GPUI Compliance:** hex colors only (`#00000000` for empty fills), zero cross-mod relative imports, `OpenCode Go` card completely untouched!
- **`Codex Pro` soft `stale` badge & hub-timeout fallback (`PIGU-R1-02`):**
  - Read `const codexFallback = shared("df.codexFallback");`. When `providers` is empty (hub timed out) and `codexFallback` is present, render the `Codex Pro` fallback card (`stale` on ticks 1–2, `error` on tick 3+) instead of hiding Codex completely!
  - In `cardHeader(pr)`, when `pr.status === "ok" && pr.stale === true`, render a subtle `c.accent` pill `stale ${pr.staleTicks}/2` beside the title while keeping cached percentage tiles visible.
- **Validated & Freshness-Bounded `Pi · Gemini Ultra` Polling (`PIGU-R1-06`, `PIGU-R1-07` closed):**
  - Export / implement strict validator `normalizePiGeminiUltra(raw, nowMs)` validating required fields:
    - `raw?.id === "pi-gemini-ultra"`, finite `raw.collectedAtMs` strictly bounded against future clock skew (`raw.collectedAtMs <= nowMs + 60_000` — reject any far-future timestamp so a skewed sample can NEVER stay permanently fresh during an outage!),
    - valid `raw.oauth` (`status` in `connected|expired|disconnected`, `hasRefresh` bool; when `status === "connected"`, REQUIRE finite `expiresAtMs` — reject missing/non-finite `expiresAtMs`!),
    - finite `daysLeft >= 0`, `rateLimitState` in `OK|429 Exhausted` with `rateLimitUntilMs` finite when `"429 Exhausted"` (else `null`),
    - valid numeric `today` & `pilot` metric objects (`requests`, `input`, `cacheRead`, `output`, `byModel`). Reject malformed/partial JSON cleanly (returning `null`).
  - Freshness & Expiry Enforcement on **EVERY render** (including during failed polls and across both fresh and stale bands, `PI_ULTRA_STALE_MS = 120_000`, `PI_ULTRA_EXPIRE_MS = 10 * 60_000`):
    - Independent non-blocking `cx.spawn` poll every `30_000` ms calling `exec("node", ["__DF_WORKER_HOME__/.local/bin/pi-gemini-ultra-telemetry.mjs"], { on: "cloud-worker", timeout: 10000 })`.
    - On every render, compute `ageMs = nowMs - data.collectedAtMs`:
      - If `ageMs > PI_ULTRA_EXPIRE_MS` (>10m prolonged outage) or `ageMs < -60_000`: suppress stale `OAuth connected` / `429 Exhausted` values and render an honest `"telemetry stale / unavailable"` notice!
      - Always evaluate OAuth expiry against `nowMs` regardless of whether `ageMs` is fresh or stale: if `data.oauth.status === "connected" && data.oauth.expiresAtMs <= nowMs`, ALWAYS downgrade displayed OAuth status to `"expired"`!
      - Always evaluate 429 deadline against `nowMs` regardless of whether `ageMs` is fresh or stale: if `data.rateLimitState === "429 Exhausted" && (data.rateLimitUntilMs === null || data.rateLimitUntilMs <= nowMs)`, suppress the expired `"429 Exhausted"` claim (display `"OK"` when fresh, or `"stale"` without `"429 Exhausted"` when in stale band)!
      - When `PI_ULTRA_STALE_MS < ageMs <= PI_ULTRA_EXPIRE_MS`: display the honest `"stale"` indicator alongside the expiry-checked state.
- **`Pi · Gemini Ultra` card rendering (`renderPiGeminiUltraCard`):**
  - Render beside untouched `OpenCode Go` (`h_flex().gap(8)` row when both exist; full-width when alone), excluding `id === "pi-gemini-ultra"` from generic percentage tiles.
  - Strictly **0 `%` characters and 0 percentage progress bars**: displays `Pi · Gemini Ultra`, `OK` / `429 Exhausted` pill, `OAuth <status> · <daysLeft>d left · Jan 9 '27`, `Today` & `Pilot` tiles (`reqs` + `in / cache / out`), and per-model compact breakdown (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`).

## 2. Ticket Contract (`HERDR-PIGU-01`)

- **Allowed Paths (3 primary source files + 3 test files):**
  - `ops/herdr/pi-gemini-ultra-telemetry.mjs`
  - `ops/herdr/app/mods/df-status/main.js`
  - `ops/herdr/app/mods/factory-map/main.js`
  - `ops/herdr/df-status.test.mjs`
  - `ops/herdr/herdr-ops.test.mjs`
  - `ops/herdr/herdr-df3-panel.test.mjs`
- **Verification (`PIGU-R1-06`, `PIGU-R1-08` closed):**
  1. Separate syntax check per JS source file (`PIGU-R1-08`):
     `node --check ops/herdr/pi-gemini-ultra-telemetry.mjs && node --check ops/herdr/app/mods/df-status/main.js && node --check ops/herdr/app/mods/factory-map/main.js`
  2. `node --test ops/herdr/*.test.mjs` passes 100% covering:
     - `collectPiGeminiUltra`: connected/expired/disconnected OAuth + 0 token leakage, `daysLeft` to `2027-01-09`, `today` vs `pilot` capped at `pilotEndMs` + `observedStartIso`, unrelated error (`stopReason: "error"` without 429) stays `OK`, genuine `429`/`RESOURCE_EXHAUSTED` -> `429 Exhausted`, 15m expiry, newer success recovery, future-timestamp rejection, symlink skip, 0 `remPct`/`usedPct`.
     - `df-status` Codex SWR: cold-start malformed sample (`windows: [null]` with no prior cache -> normalized `windows: []` so `factory-map` renders cleanly without throwing, then recovers on valid sample), hub timeout ticks 1/2/3 (`df.codexFallback` stale -> error while `df.telemetry`/`df.roles` remain fail-closed `null`), missing `codex`, `status: "ok"` with empty/malformed windows normalized to `invalid_windows` at tick 3, and immediate recovery on `ok`.
     - `factory-map`: untouched `OpenCode Go`, `Pi · Gemini Ultra` card beside it with 0 `%`, far-future `collectedAtMs` rejection, missing-`expiresAtMs` `connected` OAuth rejection, failed-poll OAuth expiry downgrade & `rateLimitUntilMs` 429 deadline expiry across both fresh and stale bands, >10m outage suppression, and recovery, plus cold-start malformed/stale/error `Codex Pro` rendering.
  3. `cd v3 && go vet ./... && go test -race -count=1 ./...` passes (Docker L1).
  4. `dfc hygiene-check --repo . --range <base>..HEAD --json` returns `0 hits`.
- **Post-Proof Worker Install & Smoke (`PIGU-R1-06`, `D-118`):**
  - After `ff-only` local integration onto `main`, install `ops/herdr/pi-gemini-ultra-telemetry.mjs` onto `cloud-worker` via SHA-pinned `node ops/herdr/deploy-herdr.mjs --repo-root ~/projects/darkfactory --target-dir ~/.local/bin --sha "$(git rev-parse HEAD)" --files ops/herdr/pi-gemini-ultra-telemetry.mjs --apply`, and smoke-test `node ~/.local/bin/pi-gemini-ultra-telemetry.mjs` (confirming valid secret-free JSON, 0 `remPct`/`usedPct`).
  - After `cloud-worker` smoke passes, execute desktop Herdr app deployment (`deploy-herdr.mjs` onto online `laptop`) and verify live (`D-118`).
