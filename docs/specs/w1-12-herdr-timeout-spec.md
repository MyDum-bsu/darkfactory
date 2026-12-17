# Wave 1 Live Hotfix Spec: Align Herdr `readDf3` & `localRead` Timeouts with Live 44k-Row `/api/factory-events` (`W1-12c`)

## Context & Observed Live Defect (`D-118`)
- On `cloud-worker`, `Book.EventsSince` verifies the full genesis-to-head SHA-256 hash chain and typed payload integrity across all `book_events` rows (`44,200+` rows in live `book.db`).
- Live measurement from `laptop` to `<DF3_WEB_URL>/api/factory-events?after=0:0&limit=50` returned `HTTP 200` in `5.77s`.
- Current Herdr read timeouts in `ops/herdr/app/mods/factory-map/df3-view.js` (`AbortSignal.timeout(5000)` on HTTPS and `timeout: 8000` on worker `exec`) and `ops/herdr/app/mods/factory-map/df3-model.js` (`curl -fsS --max-time 4` inside `localRead`) abort before `5.77s`, causing `fetchFactoryEvents()` to return `null` on both the HTTPS path and the `cloud-worker` loopback fallback path.
- Superseded fast-track attempts `T42` (`Q14` stopped) and `T43` (stopped due to 1-file Scope Fence) are replaced by this 3-file ticket preserving full typed `Book.EventsSince` integrity.

## Contract Requirements
1. **`ops/herdr/app/mods/factory-map/df3-model.js` (`localRead`):**
   - Raise `curl -fsS --max-time 4` to `curl -fsS --max-time 14` (strictly `< 15000ms` outer `exec` timeout so `curl` terminates cleanly before `exec` kills the shell, and strictly `> 5.77s` with headroom for production `book.db` growth).
   - Keep strict POSIX single-quote safety (zero escaped single quotes inside single quotes) and zero credential leakage on error.
2. **`ops/herdr/app/mods/factory-map/df3-view.js` (`readDf3`):**
   - Raise HTTPS `AbortSignal.timeout(5000)` to `AbortSignal.timeout(15000)`.
   - Raise `cloud-worker` fallback `exec("sh", ["-c", script], { on: ..., timeout: 8000 })` to `timeout: 15000`.
3. **Regression Tests (`ops/herdr/herdr-df3-panel.test.mjs`):**
   - Verify `LOCAL_API_SH`, `LOCAL_SCORECARD_SH`, and `factoryEventsRequest("0:0").script` specify `--max-time 14` (aligned strictly `< 15000ms` exec budget).
   - Verify `readDf3` / `fetchFactoryEvents` passes `15000` timeout to both HTTPS `AbortSignal.timeout` and worker `exec` fallback, and succeeds when a delayed worker response exceeds the old 4s/5s budget (simulated without slow wall-clock sleep).
4. **Verification Gate:**
   - `node --test ops/herdr/herdr-df3-panel.test.mjs ops/herdr/df-status.test.mjs ops/herdr/herdr-map-v4.test.mjs ops/herdr/instant-quote.test.mjs` passes 100% (`>= 135` tests, `0` failures).
   - `dfc hygiene-check --repo . --range BASE..SHA` (with exact ticket base commit `BASE` and candidate commit `SHA`) exits `0` with `0` hits (in addition to clean worktree delta).
   - Live `D-118` proof after deploy to `laptop`: record pre-deploy `df3.factoryEventsCursor` in `laptop:~/.config/herdr-app/shared.json` (do NOT reset a live cursor), verify exact SHA-256 mod parity on `laptop`, and confirm within a bounded polling window (`<= 45s`) either fresh post-reload bootstrap of a valid `SEQ:IDX` cursor (when previously absent) or cursor advancement to/past a known newer Book `head_seq` (when previously present).
