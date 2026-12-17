# Specification: Herdr `Pi · Gemini Ultra` Honest Telemetry Card & `Codex Pro` Anti-Blink (Stale-While-Revalidate)

Status: active
Owner Directive: Approved by Owner (`2026-12-17` via CTO handoff):
1. Do **NOT** touch, alter, or remove the existing `OpenCode Go` subscription card.
2. Add an honest **`Pi · Gemini Ultra`** card beside `OpenCode Go` for the Google AI Ultra 3rd-party pilot pool (provider `google-ai-ultra` in Pi, ending `2027-01-09`) with **ZERO fake percentages**: show real OAuth status (`connected` / `expired` / `disconnected`, plus `daysLeft` to `2027-01-09`), local session token totals (`in / cache / out`) and request counts across `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, and `gemini-3.5-flash-lite` for both **Today (UTC)** and **Pilot period**, plus honest rate-limit state (`OK` vs `429 Exhausted`).
3. Smooth transient `Codex Pro: error` blinks via stale-while-revalidate in `df-status/main.js` (holding the last valid `codex` reading across **2** consecutive failed/timeout ticks with a soft `stale` indicator in `factory-map/main.js`, and switching to `error` ONLY after `>= 3` consecutive failed ticks).

Overnight Guardrail: Execute cleanly through `dfc` -> `book.Proof` -> local `ff-only` `main` integration + live verification of `ops/herdr/pi-gemini-ultra-telemetry.mjs` on `cloud-worker`; **NO overnight `git push`** and **NO overnight laptop deploy** (desktop Herdr deploy via `deploy-herdr.mjs` remains `[CODE ONLY — PENDING_LAPTOP_APPLY]` until laptop returns online and owner confirms daytime deploy).

## 1. Component Contracts

### 1.1 `ops/herdr/pi-gemini-ultra-telemetry.mjs` (Pure Node.js ESM Collector)
- **Zero external dependencies** (`node:fs/promises`, `node:os`, `node:path`, `node:url` only).
- Exports:
  - `PILOT_MODELS = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.5-flash-lite"]`
  - `PILOT_START_MS = Date.UTC(2026, 11, 1)` (`2026-12-01T00:00:00Z`)
  - `PILOT_END_MS = Date.UTC(2027, 0, 9)` (`2027-01-09T00:00:00Z`)
  - `RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000` (15 minutes)
  - `async function collectPiGeminiUltra({ authPath, sessionsDir, nowMs = Date.now(), pilotStartMs = PILOT_START_MS, pilotEndMs = PILOT_END_MS } = {})`
- **Strict Secret Hygiene & File Confinement:**
  - Read `authPath` (default `join(homedir(), ".pi", "agent", "auth.json")`) ONLY after `lstat` confirms it is a regular non-symlink file `<= 1 MiB`. Parse JSON and inspect ONLY `doc?.["google-ai-ultra"]`:
    - `hasAccess = typeof entry.access === "string" && entry.access.length > 0`
    - `hasRefresh = typeof entry.refresh === "string" && entry.refresh.length > 0`
    - `expiresAtMs = typeof entry.expires === "number" && Number.isFinite(entry.expires) ? entry.expires : null`
    - **NEVER copy, return, serialize, or log any token, refresh string, DPoP key, or nonce!**
  - Compute `oauthStatus`:
    - If `entry` is absent/non-object -> `"disconnected"`
    - Else if `hasAccess && expiresAtMs !== null && expiresAtMs > nowMs` -> `"connected"`
    - Else -> `"expired"` (retaining `hasRefresh` boolean so UI can show `expired` cleanly).
  - Compute `daysLeft = Math.max(0, Math.ceil((pilotEndMs - nowMs) / 86_400_000))`.
- **Session Log Aggregation (`sessionsDir`, default `join(homedir(), ".pi", "agent", "sessions")`):**
  - Scan non-symlink session subdirectories (`<sessionsDir>/<slug>/*.jsonl`, skipping symlinks and files `> 16 MiB`; tolerant of missing directories or malformed JSONL lines).
  - Process every line where `row?.type === "message" && row?.message?.role === "assistant" && row?.message?.provider === "google-ai-ultra"`.
  - Parse entry timestamp `tsMs` from `row.timestamp` (ISO string or epoch ms) or `row.message.timestamp`; skip entries with unparseable timestamps.
  - Bucket into:
    - `today`: UTC calendar date of `tsMs` equals UTC calendar date of `nowMs`,
    - `pilot`: `tsMs >= pilotStartMs && tsMs <= nowMs + 60_000`.
  - For each bucket (`today` and `pilot`), aggregate `{ requests, input, cacheRead, output, byModel }` where `byModel` pre-initializes all 4 `PILOT_MODELS` (plus any other valid `google-ai-ultra` model ID seen) with `{ requests, input, cacheRead, output }` using non-negative finite integer usage fields (`usage.input`, `usage.cacheRead`, `usage.output`).
  - Rate-limit detection (`rateLimitState`: `"OK"` | `"429 Exhausted"`):
    - Identify 429/exhaustion error messages when `msg.stopReason === "error"` or non-empty `msg.errorMessage` matches `/\b429\b|RESOURCE_EXHAUSTED|quota|rate[- ]?limit/i` -> track max `last429AtMs`.
    - Identify successful completions when `msg.stopReason !== "error"` and `(input > 0 || output > 0 || cacheRead > 0 || totalTokens > 0)` -> track max `lastSuccessAtMs`.
    - Emit `"429 Exhausted"` **IFF** `last429AtMs !== null && (nowMs - last429AtMs) <= RATE_LIMIT_WINDOW_MS && (lastSuccessAtMs === null || last429AtMs > lastSuccessAtMs)`; otherwise `"OK"`.
- **Output Schema (strictly NO `remPct`, NO `usedPct`, NO secrets):**
  ```json
  {
    "id": "pi-gemini-ultra",
    "label": "Pi · Gemini Ultra",
    "provider": "google-ai-ultra",
    "collectedAtMs": 0,
    "oauth": { "status": "connected", "hasRefresh": true, "expiresAtMs": 0 },
    "pilotEndIso": "2027-01-09T00:00:00Z",
    "daysLeft": 22,
    "rateLimitState": "OK",
    "today": { "requests": 0, "input": 0, "cacheRead": 0, "output": 0, "byModel": {} },
    "pilot": { "requests": 0, "input": 0, "cacheRead": 0, "output": 0, "byModel": {} }
  }
  ```
- CLI entrypoint (when invoked directly via `node ops/herdr/pi-gemini-ultra-telemetry.mjs`): prints JSON to stdout and exits `0`.

### 1.2 `ops/herdr/app/mods/df-status/main.js` (`Codex Pro` Stale-While-Revalidate)
- Export pure helper `smoothCodexTelemetry(state, incomingHub)`:
  - `state` holds `{ lastGoodCodex: null, codexFailStreak: 0 }` (initialized on `DarkfactoryStatus` in `init()`).
  - If `!incomingHub || !Array.isArray(incomingHub?.quotas?.providers)`: return `incomingHub` unchanged (preserving fail-closed `this.hub = null` when the hub command fails!).
  - Locate the `codex` entry (`p?.id === "codex"`) in `incomingHub.quotas.providers`:
    - If not present: return `incomingHub` unchanged.
    - If `codex.status === "ok" && Array.isArray(codex.windows) && codex.windows.length > 0`: store a deep-cloned copy in `state.lastGoodCodex`, reset `state.codexFailStreak = 0`, and return `incomingHub` unchanged (preserving exact deep equality in existing `df-status.test.mjs`).
    - Otherwise (non-ok `codex.status` or empty/missing windows):
      - If `!state.lastGoodCodex`: increment `state.codexFailStreak += 1` and return `incomingHub` unchanged (never fabricate data before a valid sample was observed).
      - Increment `state.codexFailStreak += 1`.
      - If `state.codexFailStreak <= 2`: return a shallow-cloned hub whose `quotas.providers` replaces the `codex` item with `{ ...state.lastGoodCodex, windows: state.lastGoodCodex.windows.map((w) => ({ ...w })), stale: true, staleTicks: state.codexFailStreak, lastError: String(codex.status || "error") }`.
      - If `state.codexFailStreak >= 3`: return a shallow-cloned hub whose `codex` item keeps the real incoming failure status with `stale: false` and `staleTicks: state.codexFailStreak`.
- Wire `this.hub = smoothCodexTelemetry(this.codexSmooth, parsedHub)` inside `refreshTelemetry()` right before `setShared("df.telemetry", this.hub)` WITHOUT adding any extra `exec` call to `df-status/main.js`!

### 1.3 `ops/herdr/app/mods/factory-map/main.js` (`Pi · Gemini Ultra` Card + `Codex Pro` Soft Stale Badge)
- **Strict GPUI Compliance:** hex colors only (`#00000000` for empty fills), zero cross-mod relative imports, `OpenCode Go` card untouched!
- **`Codex Pro` soft `stale` badge:** in `cardHeader(pr)`, when `pr.status === "ok" && pr.stale === true`, render a subtle `c.accent` badge `stale` (e.g. `stale · ${pr.staleTicks}/2` or `stale`) beside the title while preserving the cached percentage tiles below!
- **`Pi · Gemini Ultra` polling & data lookup:**
  - Initialize `this.piGeminiUltra = null` in `FactoryMap.init()`.
  - Add a dedicated non-blocking `cx.spawn` loop (every `30000` ms, completely separate from `refreshSnapshot` and `refreshDf3` so existing `execCalls` assertions stay 100% green!) invoking `this.refreshPiGeminiUltra()` -> `exec("node", ["__DF_WORKER_HOME__/.local/bin/pi-gemini-ultra-telemetry.mjs"], { on: "cloud-worker", timeout: 10000 })`, parsing valid JSON with `id === "pi-gemini-ultra"` into `this.piGeminiUltra` (retaining previous value or `null` gracefully on error).
  - Resolve display data in `renderFleetView` via: `const piUltra = hub?.piGeminiUltra ?? providers.find((p) => p?.id === "pi-gemini-ultra") ?? this.piGeminiUltra ?? null;`
- **`Pi · Gemini Ultra` card rendering (`renderPiGeminiUltraCard`):**
  - Render right next to `OpenCode Go` (when `opencode` is present AND `piUltra` is present, render an `h_flex().gap(8)` row containing `renderTilesCard(opencode, (el) => el.flex_1())` and `renderPiGeminiUltraCard(piUltra, (el) => el.flex_1())`; when only one exists, render it full-width; NEVER remove or modify `OpenCode Go`!).
  - Exclude `id === "pi-gemini-ultra"` from the generic `renderTilesCard` fallback loop (so it NEVER renders duplicate or empty percentage tiles!).
  - Card contents (strictly **0 `%` characters / 0 progress bars**):
    - Header: `"Pi · Gemini Ultra"` + honest status pill (`"OK"` in `c.doneText`/`c.doneBg` vs `"429 Exhausted"` in `c.danger`/`c.dangerBg`).
    - Sub-header metadata line: `OAuth ${oauth.status}` + `${daysLeft}d left · Jan 9 '27` (compact, truncated safely).
    - Two compact metric tiles side by side:
      - `Today`: `${today.requests} req` + `${fmtTok(today.input)} / ${fmtTok(today.cacheRead)} / ${fmtTok(today.output)}` (`in/cache/out`).
      - `Pilot`: `${pilot.requests} req` + `${fmtTok(pilot.input)} / ${fmtTok(pilot.cacheRead)} / ${fmtTok(pilot.output)}` (`in/cache/out`).
    - Compact per-model summary rows (for the 4 tracked models `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite` — showing short model name + pilot/today request counts and total tokens when `requests > 0`, or `"no usage yet"` if all zero).

## 2. Ticket Contract (`HERDR-PIGU-01`)

- **Allowed Paths (3 primary source files + 3 test files):**
  - `ops/herdr/pi-gemini-ultra-telemetry.mjs`
  - `ops/herdr/app/mods/df-status/main.js`
  - `ops/herdr/app/mods/factory-map/main.js`
  - `ops/herdr/df-status.test.mjs`
  - `ops/herdr/herdr-ops.test.mjs`
  - `ops/herdr/herdr-df3-panel.test.mjs`
- **Verification:**
  1. `node --test ops/herdr/*.test.mjs` passes 100% (all 234 existing + new tests for collector, Codex SWR 2-tick hold / 3rd-tick error / recovery, `Pi · Gemini Ultra` card rendering with 0 fake `%`, and untouched `OpenCode Go`).
  2. `node --check ops/herdr/pi-gemini-ultra-telemetry.mjs ops/herdr/app/mods/df-status/main.js ops/herdr/app/mods/factory-map/main.js` passes.
  3. `cd v3 && go vet ./... && go test -race -count=1 ./...` passes (Docker L1).
  4. `dfc hygiene-check --repo . --range <base>..HEAD --json` returns `0 hits`.
  5. Live `cloud-worker` smoke check after `ff-only` integration: `node ops/herdr/pi-gemini-ultra-telemetry.mjs` runs against real `~/.pi/agent/auth.json` + `~/.pi/agent/sessions/` and emits valid secret-free JSON (`0` tokens/secrets, `0` `remPct`/`usedPct` fields). Desktop Herdr app deployment via `deploy-herdr.mjs` remains `[CODE ONLY — PENDING_LAPTOP_APPLY]` overnight.
