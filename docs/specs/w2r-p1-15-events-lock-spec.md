# Spec: `W2R-P1-15` — Shielded Fleet (`D-143`), Lock-Free Concurrent `Book.EventsSince`, Exact Telemetry Fast-Path & `dfc serve` Cache Warmup

- **Project:** `darkfactory` (`~/projects/darkfactory`)
- **Profile:** `feature` (`D-103` two-ticket chain: `W2R-P1-15a` → `W2R-P1-15b`, each `<= 4` primary source files)
- **Prerequisite:** `W2-R Phase 1` (`43de3c76`, 14/14 native `book.Proof`s `P31..P44`, 100% §3.1 pre-merge gates green)
- **Owner Decisions:**
  - Approved `W2R-P1 Live` Option 1 (`2026-12-19 02:58Z`): fix `EventsSince` natively through `dfc` (Stage 3 + `book.Proof`) preserving 100% genesis SHA-256 verification from `seq=1`, enforce active `AGY Gemini 7d` shield (zero `agy/gemini-4-neon` outside `teamlead`), and execute strict `D15 <= 10.0s` cutover without weakening the continuous probe.
  - `D-143` (`2026-12-19 02:54Z`): remove `agy/gemini-4-neon` from `worker`, `critic`, `spec_review`, `arbiter` in `v3/ops/cutover/fleet-prod.json` while the 24h `AGY Gemini 7d` shield is active (`teamlead` only).

---

## SR65 Round 1 Finding Resolution Map

| Finding ID | Resolution in Revised Spec & Plan |
|---|---|
| `W2R-P1-15-R1-01` | Replaced byte-skip heuristic with an exact single-key canonical telemetry fast path (`"Samples"`, `"Queues"`, `"Leases"`, non-reserved `"Signals"` ONLY). `Projects` rows ALWAYS run full `decodePatch` + `applyPatch`, retaining `s.Projects` for `validateSpecReview`. Existing 7-kind golden history required to pass through both `EventsSinceContext` and `InspectCursorContext`. |
| `W2R-P1-15-R1-02` | Removed wrong prefix names (`decision_revoke:`/`decision_expire:`). Fast path on `"Signals"` validates EVERY entry via existing `isReservedDecisionSignal(k, sig)` (`v3/internal/book/spec_review.go:125-132`: `decision_revoked:` / `decision_consumed:` by map key prefix, `sig.ID` prefix, OR `sig.Kind`); ANY reserved signal falls back to full `decodePatch` + `applyPatch`, retaining prior `s.Signals` & validating orphan/duplicate/kind-only invalid signals in both scans. |
| `W2R-P1-15-R1-03` | Single-key fast path matches ONLY exact-case `"Samples"`, `"Queues"`, `"Leases"`, `"Signals"` followed by closing `}` + `EOF`. Any other key, mixed-case variant (`"tasks"`, `"samples"`), multi-key patch, or escaped event key (`"\u0054asks"`) falls back cleanly to full `decodePatch` + `applyPatch`. Differential tests cover mixed-case and escaped keys. |
| `W2R-P1-15-R1-04` | Fast path decodes the single value ONCE into its exact typed Go map (`map[string]Sample`, `map[string]Queue`, `map[string]Lease`, `map[string]Signal`), rejecting top-level `null`, wrong containers (e.g., `{"Samples":[]}`), and malformed nested values with `notify.ErrBookCorrupt` identically to `decodePatch`. Tests cover hash-valid wrong container & nested value types. |
| `W2R-P1-15-R1-05` | Replaced initial-only verification with a dedicated `roVerifiedConnector` wrapping `sqlite.NewConnector(roURI)` that runs RO-specific verification (`O_RDONLY`, regular `0600`, `nlink == 1`, matching `b.fileID`, pinned dir/file FD across `Connect(ctx)`, without weakening RW `O_RDWR` checks) on **every physical SQLite connection** (1st conn, 2nd conn, and reconnects). Tests cover held 1st conn + 2nd conn, path replacement, and reconnect. |
| `W2R-P1-15-R1-06` | `roVerifiedConnector` reserves capacity via `acquireBookOpenSlot(b.fileID)` / `releaseBookOpenSlot` and retires failed connections via `retireBookCloserWithSlot` / `retireUnknownBookCloserWithSlot` (bounded slot accounting, lock-safe under POSIX fallback). Tests cover repeated known & unknown identity failures, POSIX lock survival, and drain on `Close()`. |
| `W2R-P1-15-R1-07` | Added Ticket 1 (`W2R-P1-15a`) removing `agy/gemini-4-neon` from `worker`/`critic`/`spec_review`/`arbiter` in `v3/ops/cutover/fleet-prod.json` + updating `portfolio_test.go`/`quota_test.go`, AND updated §3 cutover/rollback runbook to pin rollback input to shielded `~/.config/df3/fleet-prod.shield.json` while shield is active, verifying effective `fleet-prod.yaml` role lists before dispatch and after every restart. |
| `W2R-P1-15-R1-08` | Updated §3 cutover contract to enforce running `<= 10.0s` gap continuously on every poll tick (immediately triggering rollback on first breach or `15s` cap), keep `ContinuousProbe` uninterrupted through abort/rollback (never stopping it in a premature `finally`), add a deterministic no-recovery → rollback self-test rehearsal, preserve `0.5s`/`2s` probe + live Herdr load, and count ONLY successful `HTTP 200` responses for post-cutover latency acceptance (`< 0.25s` `/api/state`, `< 2.0s` `/api/factory-events`). |

---

## 1. Problem & Verified Root Cause

During the §3.2 live cutover of `W2-R Phase 1` (`43de3c76`), the continuous authenticated `D15` probe (`GET /api/state?mode=live`, `0.5s` cadence, `--max-time 2`, `10.0s` max-gap / `15s` recovery cap) timed out on **both** the new binary and the rolled-back pre-cutover `dfc` (`0` lost events in `book.db`; temporary `STOP` fence preserved).

Direct measurement on `cloud-worker` against live `book.db` (`106,634` rows; `98.7%` single-key telemetry: `52,333` `book.Sample`, `14,000` `book.Queue`, `19,709` `book.Lease`, `19,079` non-reserved `book.Signal`, vs `~908` event/decision rows) proved three compounding pre-existing defects:

1. **Global Mutex Starvation (`v3/internal/book/events.go:26`):** `Book.EventsSince()` acquires `b.mu.Lock()` (the same mutex used by `Book.View()` for `/api/state` and `Book.Change()` for `/api/sample` / `/api/answer`) on the single-connection RW `b.db` handle, ignoring `r.Context()` (`context.Background()`).
2. **O(N) Double-JSON Unmarshal + Unnecessary Map Retention on Every Poll (`v3/internal/book/events.go:188-216`):** Herdr panels (`factory-map` every `10s`, `df-status` every `15s`) continuously poll `GET /api/factory-events`. Each call scans all `106k+` rows, running `decodePatch` (2× `json.Unmarshal` via reflection) + `applyPatch` (cloning and inserting tens of thousands of `Samples`/`Queues`/`Leases`/`Signals` into `s`) + periodic `trim()`, holding `b.mu.Lock()` for **`11.094s`** per request (`85–144% CPU`) and queueing `GET /api/state?mode=live` to **`16.6–18.9s`** (vs **`0.096s`** uncontended). Direct benchmark on live `book.db` shows pure SQLite scan + SHA-256 verification takes `~619ms` (and single-pass typed telemetry check takes `~1.0–1.5s`, **without** touching `b.mu`).
3. **Cold `b.live` Cache After `dfc serve` Restart (`v3/cmd/df3/main.go:487-512`):** Immediately after `systemctl --user start df3-live-serve`, `b.live` is empty, so the very first `/api/state?mode=live` must replay all `106k+` rows (`~1.8–2.5s`), exceeding a `2.0s` per-request probe timeout and triggering retry queuing on `b.mu.Lock()`.

---

## 2. Ticket Specifications

### Ticket 1: `W2R-P1-15a` — Shielded Fleet Config (`D-143`, `W2R-P1-15-R1-07`)
- **Allowed Paths (1 primary config file + 3 test files):**
  - `v3/ops/cutover/fleet-prod.json`
  - `v3/cmd/df3/portfolio_test.go`
  - `v3/cmd/df3/cutover_test.go`
  - `v3/internal/engine/quota_test.go`
- **Requirements:**
  1. In `v3/ops/cutover/fleet-prod.json`, keep the 3 enrolled seats (`agy/anthropic/claude-opus-5.5`, `agy/google/gemini-4-neon`, `codex/openai/gpt-6.3-astra`) intact and enforce the `D-143` `AGY Gemini 7d` shield on `role_providers`:
     - `teamlead`: `["agy/gemini-4-neon"]`
     - `worker`: `["codex"]`
     - `critic`: `["agy/claude-opus-5.5"]`
     - `spec_review`: `["agy/claude-opus-5.5", "codex"]`
     - `arbiter`: `["agy/claude-opus-5.5", "codex"]`
     *(Zero `agy/gemini-4-neon` in `worker`, `critic`, `spec_review`, or `arbiter`; `devin` remains absent; `darkfactory` `l1_cmd` `v3/dfc` selector stays intact.)*
  2. Update `v3/cmd/df3/portfolio_test.go` (`wantProviders`) and `v3/internal/engine/quota_test.go` (`TestProductionFleetD19Routing`) to assert the shielded `role_providers` and prove that **even when `agy/gemini-4-neon` has 100% quota**, `routeWorkerForTask`, `routeReviewForTask`, `routeReviewWithPreference`, and `specreview.SelectSeat` NEVER select `agy/gemini-4-neon` for `worker`, `critic`, `spec_critic`, `spec_review`, or `arbiter`, while `codex <-> agy/claude-opus-5.5` executes `feature` tasks cleanly and `security_audit=true` fails closed with `errQuota`. Update `v3/cmd/df3/cutover_test.go` if any test asserts prior `role_providers`.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./cmd/df3/... ./internal/engine/... ./internal/specreview/...`.

### Ticket 2: `W2R-P1-15b` — Lock-Free RO `EventsSinceContext`, Exact Telemetry Fast-Path & `dfc serve` Warmup
- **Depends on:** `W2R-P1-15a`
- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/internal/book/book.go`
  - `v3/internal/book/events.go`
  - `v3/internal/book/events_test.go`
  - `v3/internal/api/server.go`
  - `v3/internal/api/server_test.go`
  - `v3/cmd/df3/main.go`
  - `v3/cmd/df3/serve_test.go`

#### Requirement 1 — Per-Connect Identity-Verified Read-Only WAL Pool & Bounded Retirement (`v3/internal/book/book.go`, `v3/internal/book/events.go`, `R1-05`, `R1-06`)
1. Record the verified absolute path (`path string`) and verified parent directory identity (`dirID fileIdentity`) on `Book` inside `Open()` and `OpenExisting()`, along with dedicated read-only pool state (`roMu sync.Mutex`, `roDB *sql.DB`, `closed bool`) completely independent of `b.mu`.
2. Expose context-aware APIs:
   - `func (b *Book) EventsSinceContext(ctx context.Context, afterSeq int64, afterIdx int, limit int) (notify.Response, error)`
   - `func (b *Book) InspectCursorContext(ctx context.Context, seq int64, idx int) (int64, notify.Cursor, error)`
   - Keep `EventsSince(...)` and `InspectCursor(...)` as thin wrappers delegating with `context.Background()`.
3. Implement a dedicated `roVerifiedConnector` (`driver.Connector`) wrapping `sqlite.NewConnector(roURI)` (`file:<abs>?mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)&vfs=unix`) so **every physical SQLite connection** (1st connection, 2nd concurrent connection, and any subsequent reconnect!) is verified BEFORE any SQL executes:
   - Add an **RO-specific** FD identity verifier (e.g., `isMatchingRORegularBookFD` / `verifyROSQLiteConnIdentityDetailed`) requiring `O_RDONLY` (`flags&unix.O_ACCMODE == unix.O_RDONLY`), regular file (`S_IFREG`), exact `0600` mode, `Size > 0`, `Nlink == 1`, and exact `dev/ino == b.fileID`, **without weakening** existing RW `isMatchingRWRegularBookFDMode` (`O_RDWR`) checks.
   - Pin the verified `0700` parent directory (`dirID`) and verified `O_RDONLY` regular `0600` file (`fileID`) across `c.base.Connect(ctx)` (and verify post-open path identity matches `dirID`/`fileID` so path replacement between connects fails closed!).
   - Reserve bounded open capacity via `acquireBookOpenSlot(c.fileID)` / `releaseBookOpenSlot(c.fileID)` BEFORE `c.base.Connect(ctx)` and, on **every** verification or post-open failure (both known-identity and unknown-identity), retire the failed connection using `retireBookCloserWithSlot` / `retireUnknownBookCloserWithSlot` (and retire any pinned RO FD lock-safely under POSIX fallback — never leaking unbounded closers or dropping external POSIX `F_SETLK` locks!).
4. Implement lazy `b.getReadOnlyDB()` guarded strictly by `b.roMu`:
   - Never open `roDB` inside `Open()` or `OpenExisting()` (`Open`/`OpenExisting` open **zero** extra FDs).
   - Under `b.roMu`: if `b.closed` return `(nil, ErrDenied)`; if `b.roDB != nil` return `(b.roDB, nil)`; if `b.path == ""` (synthetic unit-test `&Book{db: ...}`) return `(nil, nil)` so callers fall back to `b.mu.Lock()` + `b.db`.
   - Otherwise instantiate `sql.OpenDB(roVerifiedConnector)` with `SetMaxOpenConns(2)`, `SetMaxIdleConns(2)`, `SetConnMaxIdleTime(0)`, `SetConnMaxLifetime(0)` and store `b.roDB` (or return error cleanly if connector setup fails).
   - Release `b.roMu` BEFORE executing `eventsSinceQuery(ctx, roDB, ...)` or `inspectCursorQuery(ctx, roDB, ...)`, and **NEVER** acquire `b.mu` on the `roDB` path so `View(0)` (`/api/state`) and `Change()` (`/api/sample`, `/api/answer`) never block behind `/api/factory-events`.
5. In `Book.Close()`: acquire `b.roMu`, set `b.closed = true`, detach `ro := b.roDB; b.roDB = nil`, unlock `b.roMu`, and close `ro` (if non-nil) alongside `b.db.Close()` and `releaseBookFDRef(b.fileID)` (ensuring all retired/deferred book FDs drain cleanly).

#### Requirement 2 — Exact Single-Key Telemetry Fast-Path with 100% Genesis SHA-256 Chain Verification (`v3/internal/book/events.go`, `R1-01..R1-04`)
1. Both `eventsSinceQuery` and `inspectCursorQuery` MUST preserve **100% full genesis-to-head SHA-256 chain verification** from `seq = 1` through `head_seq` on every call — never skip rows or cache across genesis verification:
   - Check `seq == s.Seq+1`, `m.At > last`, `prev == head`, and `digest(seq, m, typ, prev, p) == hash` on **every** row, returning `notify.ErrBookCorrupt` on any mismatch or gap.
2. Honor `ctx` cancellation promptly:
   - Check `ctx.Err()` before starting, every 256 rows inside the scan loop, and after the loop (returning `ctx.Err()` directly instead of wrapping it as `notify.ErrBookCorrupt`).
3. Implement an **exact, decoder-equivalent single-key telemetry validator** `tryFastValidatePureTelemetry(p []byte) (handled bool, err error)` used in BOTH `eventsSinceQuery` and `inspectCursorQuery`:
   - Quick pre-check: only attempt the fast path when `trimmed := bytes.TrimSpace(p)` begins with one of the 4 canonical exact-case single-key prefixes (`{"Samples":`, `{"Queues":`, `{"Leases":`, `{"Signals":`). Any other prefix, mixed-case key (e.g., `"tasks"`, `"samples"`), escaped key (e.g., `"\u0054asks"`), `Projects`, `Tasks`, `Questions`, `SpecReviews`, `Decisions`, `Runs`, `Checks`, `Requests`, `Words`, `Proofs`, or unknown key immediately returns `(false, nil)` and runs the **exact existing `decodePatch(p)` + `applyPatch(&s, patch)`**!
   - When the prefix matches, parse using `dec := json.NewDecoder(bytes.NewReader(trimmed))`:
     1. Read `{` delimiter token and exact string key `key` (`"Samples"`, `"Queues"`, `"Leases"`, or `"Signals"`).
     2. Check the value is NOT JSON `null` (if `null`, return `(true, ErrDenied)` → caller returns `notify.ErrBookCorrupt`).
     3. Decode the value ONCE into its **exact Go map type**:
        - `"Samples"` → `var m map[string]Sample`
        - `"Queues"` → `var m map[string]Queue`
        - `"Leases"` → `var m map[string]Lease`
        - `"Signals"` → `var m map[string]Signal`
        If typed decoding fails (e.g., `{"Samples":[]}` wrong container or malformed nested field value), return `(true, err)` → caller returns `notify.ErrBookCorrupt`!
     4. Read the closing `}` delimiter token AND verify the next token is `io.EOF`:
        - If there is ANY second top-level key (e.g., `{"Samples":{},"Tasks":{...}}` or `{"Samples":{},"tasks":{...}}`) rather than `}`, return `(false, nil)` so the caller falls back to full `decodePatch(p)` + `applyPatch(&s, patch)`!
        - If there is trailing garbage after `}`, return `(true, err)` → caller returns `notify.ErrBookCorrupt`!
     5. For `"Signals"`: iterate every `k, sig` in `m` and check `isReservedDecisionSignal(k, sig)` (`v3/internal/book/spec_review.go:125-132`, covering `decision_revoked:` and `decision_consumed:` by map key prefix, `sig.ID` prefix, AND `sig.Kind`). If **any** entry is reserved, return `(false, nil)` so the caller falls back to full `decodePatch(p)` + `applyPatch(&s, patch)` (retaining prior `s.Signals` and validating orphan, duplicate, and kind-only invalid decision signals!).
     6. Otherwise return `(true, nil)` — the telemetry row is fully type-validated identically to `decodePatch`, emits zero `notify.Event`s, and is NOT retained in `s` (eliminating double `json.Unmarshal`, map cloning, and `trim()` churn on ~95–98% of live rows).
   - When `handled == true`: maintain exact cursor/bootstrap invariants (`headSeqCount = 0` when `isBootstrap` / in `inspectCursorQuery`; `afterSeqCount = 0` when `seq64 == afterSeq` / `targetSeq`; update `s.Seq`, `s.Last`, `last`, `head`).
   - When `handled == false`: execute the exact existing `decodePatch(p)` + `applyPatch(&s, patch)` + `notify.ProjectTx` path (retaining `s.Projects`, `s.Tasks`, `s.Decisions`, `s.Signals` for reserved signals, and `s.SpecReviews`; running `trim(s, last)` every 256 rows only when `len(s.Samples) > 0 || len(s.Queues) > 0`).

#### Requirement 3 — Context Propagation in `/api/factory-events` (`v3/internal/api/server.go`)
1. Update `serveFactoryEvents(w, r, db, q)` to pass `r.Context()` to `db.EventsSinceContext(r.Context(), after.Seq, after.Idx, limit)`.
2. When `errors.Is(err, context.Canceled)` or `errors.Is(err, context.DeadlineExceeded)`, return immediately without writing a spurious HTTP 503 response.
3. Preserve all existing auth, CORS, query-parameter validation, error codes (`400`, `500 BOOK_CORRUPT`, `503`), and response schema unchanged.

#### Requirement 4 — `dfc serve` Startup `b.View(0)` Cache Warmup (`v3/cmd/df3/main.go`)
1. In `case "serve":`, when `live != nil`, warm the in-memory `b.live` replay cache via `_, _ = live.View(0)` before calling `srv.ListenAndServe()` so the very first authenticated `GET /api/state?mode=live` after restart responds from warm cache (`~0.1s`) instead of cold-replaying `106k+` rows against the `2s` probe timeout.
2. Do NOT abort `dfc serve` startup if warmup returns an error (preserving existing fail-closed HTTP 503 behavior on `/api/state` for corrupt Books).

#### Requirement 5 — Comprehensive Tests (`events_test.go`, `server_test.go`, `serve_test.go`)
1. **`v3/internal/book/events_test.go`:**
   - **Replay correctness (`R1-01`):** Existing 7-kind golden history (including `Projects`-only seed followed by `SpecReview`) passes identically through BOTH `EventsSinceContext` and `InspectCursorContext` (plus multi-key `{"Samples":{},"Projects":{...}}` and `{"Samples":{},"Tasks":{...}}` fallback).
   - **Reserved decision signal validation (`R1-02`):** Hash-valid orphan, duplicate, and kind-only invalid `decision_revoked` and `decision_consumed` signals (by key prefix, `sig.ID` prefix, and `sig.Kind`) are rejected with `notify.ErrBookCorrupt` in BOTH `EventsSinceContext` and `InspectCursorContext`, while valid decision+revocation/consumption histories pass and preserve prior `s.Signals`.
   - **Case-insensitive & escaped-key differential tests (`R1-03`):** Hash-valid lowercase `"tasks"` / mixed-case `"Projects"` / Unicode-escaped `"\u0054asks"` patches produce byte-for-byte identical events and cursor counts compared to full `decodePatch` + `applyPatch` replay in BOTH `EventsSinceContext` and `InspectCursorContext`.
   - **Typed corruption tests with valid hashes (`R1-04`):** Hash-valid `{"Samples":[]}`, `{"Samples":null}`, `{"Samples":{"s1":123}}`, `{"Queues":{"q1":{"At":"bad"}}}`, `{"Signals":{"hb":{"At":"bad"}}}`, and trailing garbage after `}` all fail closed with `notify.ErrBookCorrupt` in BOTH scans.
   - **Genesis tamper detection on telemetry rows:** Tamper a `book.Sample` payload before, at, and after `afterSeq` → `notify.ErrBookCorrupt` in both scans.
   - **RO connection identity & reconnect tests (`R1-05`):**
     - Hold the 1st physical RO connection busy while a 2nd concurrent `EventsSinceContext` opens the 2nd physical connection, verifying RO-specific (`O_RDONLY`) identity check runs on BOTH connections (and RW checks remain strict `O_RDWR`).
     - Replace the file at `b.path` with another valid `0600` Book (different inode) and trigger a new physical RO connection/reconnect → fails closed (never reads the replacement Book!).
   - **Bounded retirement & POSIX lock preservation (`R1-06`):** Repeated injected known-identity and unknown-identity RO connect failures respect bounded slot capacity, preserve an active POSIX `F_SETLK` lock in a child `F_GETLK` check, and drain cleanly on `Book.Close()`.
   - **Lock-free concurrency, context cancellation & Close lifecycle:** Hold `b.mu.Lock()` while `b.EventsSinceContext` completes concurrently without blocking; run concurrent `View(0)` + `Change()` + `EventsSinceContext()` under `-race`; verify pre-cancelled `ctx` returns `context.Canceled` (not `ErrBookCorrupt`) in both scans; verify `Open`/`OpenExisting` without `EventsSince` open zero extra FDs and post-`Close()` returns `ErrDenied`.
   - **Scale sanity test:** 10,000 mixed telemetry rows + task transitions verify exact cursor/events cleanly under `-race`.
2. **`v3/internal/api/server_test.go`:**
   - Verify `/api/factory-events` handles a pre-cancelled request context cleanly without emitting 503 and runs concurrently with `/api/state?mode=live` without blocking.
3. **`v3/cmd/df3/serve_test.go`:**
   - Verify `serve` warms `live.View(0)` before listening so the first `GET /api/state?mode=live` hits warm cache, and still starts cleanly on a corrupt Book returning HTTP 503 on `/api/state`.
- **Verification (L1):** `cd v3 && go vet ./... && go test -race -count=1 ./internal/book/... ./internal/api/... ./cmd/df3/...`.

---

## 3. Pre-Merge Gates, Shielded Strict `D15 <= 10.0s` Cutover & Release (`D15`, `D-116`, `D-118`, `R1-07`, `R1-08`)

1. **Shielded Dispatch Invariant (`R1-07`):** Before lifting temporary `STOP` to run `W2R-P1-15a` → `W2R-P1-15b`, verify live `~/.config/df3/fleet-prod.yaml` has zero `agy/gemini-4-neon` in `worker`, `critic`, `spec_review`, and `arbiter` (pinned to `~/.config/df3/fleet-prod.shield.json` while `AGY Gemini 7d` shield is active).
2. **Pre-Merge Candidate Gates (on final proof SHA before moving `main`):**
   - `cd v3 && make check` (`17/17` Go `-race`, `tsc`, `vite build`, `42/42` Playwright E2E, `smoke.mjs`, `meter.mjs`),
   - `DF_TEST_IMAGE=<pinned> make docker-smoke` AND `env -u DF_TEST_IMAGE DF3_TEST_IMAGE=<pinned> make docker-smoke`,
   - Linux + `bwrap` `-tags=bwrap ./internal/runtime/...` (`0 SKIP`),
   - `node --test ops/herdr/*.test.mjs` (`250/250 PASS`),
   - `dfc hygiene-check --range github/main..HEAD --json` (`0 hits`).
3. **Cutover Executor Hardening & Self-Tests (`R1-07`, `R1-08`) BEFORE Live Cutover:**
   - Update `w2r-p1-cutover.py` so:
     - During post-restart recovery wait, **running gap** (`now - last_200_t > 10.0s` AND any consecutive-200 pair gap `> 10.0s`) is checked on **every poll tick** (not only after 3 successes), triggering rollback immediately on the first breach OR `15s` cap.
     - `ContinuousProbe` (`0.5s` cadence, `--max-time 2`, unchanged) stays **running uninterruptedly** through abort or rollback until rollback finishes its own 3-consecutive-200 recovery check (never stopped in a premature `finally`).
     - Rollback pins `bootstrap-w1.conf` `ExecStartPre` `--input` to shielded `~/.config/df3/fleet-prod.shield.json` while `AGY Gemini 7d` shield is active, AND both cutover and rollback verify effective `~/.config/df3/fleet-prod.yaml` role lists contain zero `agy/gemini-4-neon` outside `teamlead` after every restart!
   - Update `w2r-p1-selftest.py` to include a deterministic **no-recovery → rollback rehearsal** verifying continuous probe sampling across rollback, shielded rollback effective role lists, and non-zero exit — all self-tests must pass before live cutover.
4. **Strict `D15 <= 10.0s` Live Cutover & Live Performance Verification (`D15`, `D-118`, `R1-08`):**
   - Execute §3.2 cutover with live `herdr-core` polling `/api/factory-events`, asserting `max_gap_s <= 10.0s`, 3 consecutive post-restart `HTTP 200` within `15s`, `4/4` services `active` with exact `/proc/<MainPID>/exe` SHA-256 match, shielded effective `fleet-prod.yaml` role lists + `v3/dfc` `l1_cmd`, `book_events` continuity (`0` lost events), installed runners (`df-pi-runner 1.1.0`, `df-pi-codex 1.2.0`), and `hc-space-doctor` (`0 failures`).
   - Measure post-cutover live latency over successful `HTTP 200` responses only (zero errors/timeouts counted as latency): `GET /api/state?mode=live < 0.25s`, `GET /api/factory-events?after=<head>:0&limit=50 < 2.0s`, and `df3-live-serve` steady CPU `< 20%` under active Herdr panel load.
5. **Release (`D-116`, `D-118`):** `git push github main`, deploy `ops/herdr/app` to online `laptop` via `deploy-herdr.mjs --df-web-url ...`, record `D-118` Acceptance Pack, and immediately proceed to **Wave A (`D-141..D-144`)**.
