# Spec: `W2R-P1-15` — Lock-Free Concurrent `Book.EventsSince`, Telemetry Fast-Path & `dfc serve` Cache Warmup

- **Project:** `darkfactory` (`~/projects/darkfactory`)
- **Profile:** `feature` (`D-103` single-ticket hotfix: 4 primary source files + 3 test files)
- **Prerequisite:** `W2-R Phase 1` (`43de3c76`, 14/14 native `book.Proof`s `P31..P44`, 100% §3.1 pre-merge gates green)
- **Owner Decision:** Approved `W2R-P1 Live` Option 1 (`2026-12-19 02:58Z`): fix `EventsSince` natively through `dfc` (Stage 3 + `book.Proof`) preserving 100% genesis SHA-256 verification from `seq=1`, then execute strict `D15 <= 10.0s` cutover without weakening the continuous probe.

---

## 1. Problem & Verified Root Cause

During the §3.2 live cutover of `W2-R Phase 1` (`43de3c76`), the continuous authenticated `D15` probe (`GET /api/state?mode=live`, `0.5s` cadence, `--max-time 2`, `10.0s` max-gap / `15s` recovery cap) timed out on **both** the new binary and the rolled-back pre-cutover `dfc` (`0` lost events in `book.db`; temporary `STOP` fence preserved).

Direct measurement on `cloud-worker` against live `book.db` (`106,515` rows; `98.96%` telemetry: `52,333` `book.Sample`, `14,000` `book.Queue`, `13,940` `book.Signal/heartbeat`, `13,819` `book.Lease/heartbeat`, `5,890` `book.Lease/reconcile`, `5,139` `book.Signal/subscription`, vs only `~908` event/decision rows) proved three compounding pre-existing defects:

1. **Global Mutex Starvation (`v3/internal/book/events.go:26`):** `Book.EventsSince()` acquires `b.mu.Lock()` (the same mutex used by `Book.View()` for `/api/state` and `Book.Change()` for `/api/sample` / `/api/answer`) on the single-connection RW `b.db` handle, ignoring `r.Context()` (`context.Background()`).
2. **O(N) Full Double-JSON Unmarshal on Every Poll (`v3/internal/book/events.go:188-216`):** Herdr panels (`factory-map` every `10s`, `df-status` every `15s`) continuously poll `GET /api/factory-events`. Each call scans all `106,515` rows and runs `decodePatch` (2× `json.Unmarshal` via reflection) + `applyPatch` + `trim` on every telemetry row, holding `b.mu.Lock()` for **`11.094s`** per request (`85–144% CPU`), queueing `GET /api/state?mode=live` to **`16.6–18.9s`** (vs **`0.096s`** uncontended).
3. **Cold `b.live` Cache After `dfc serve` Restart (`v3/cmd/df3/main.go:487-512`):** Immediately after `systemctl --user start df3-live-serve`, `b.live` is empty, so the very first `/api/state?mode=live` must replay all `106k+` rows (`~1.8–2.5s`), exceeding a `2.0s` per-request probe timeout and triggering retry queuing on `b.mu.Lock()`.

---

## 2. Ticket Specification: `W2R-P1-15`

- **Allowed Paths (4 primary source files + 3 test files):**
  - `v3/internal/book/book.go`
  - `v3/internal/book/events.go`
  - `v3/internal/book/events_test.go`
  - `v3/internal/api/server.go`
  - `v3/internal/api/server_test.go`
  - `v3/cmd/df3/main.go`
  - `v3/cmd/df3/serve_test.go`

### Requirement 1 — Lock-Free Concurrent Read-Only WAL Pool & Context API (`v3/internal/book/book.go`, `v3/internal/book/events.go`)
1. Record the verified absolute database path (`path string`) on `Book` inside `Open()` and `OpenExisting()`, along with dedicated read-only pool fields (`roMu sync.Mutex`, `roDB *sql.DB`, `closed bool`) completely independent of `b.mu`.
2. Expose context-aware read APIs:
   - `func (b *Book) EventsSinceContext(ctx context.Context, afterSeq int64, afterIdx int, limit int) (notify.Response, error)`
   - `func (b *Book) InspectCursorContext(ctx context.Context, seq int64, idx int) (int64, notify.Cursor, error)`
   - Keep `EventsSince(...)` and `InspectCursor(...)` as thin wrappers delegating with `context.Background()` so all existing callers remain source-compatible.
3. Implement lazy read-only WAL pool acquisition `b.getReadOnlyDB()` guarded strictly by `b.roMu`:
   - Never open `roDB` inside `Open()` or `OpenExisting()`, so `Open`/`OpenExisting` open **zero** extra file descriptors and preserve all existing FD-bound and POSIX-lock tests.
   - Under `b.roMu`, if `b.closed` return `(nil, ErrDenied)`. If `b.roDB != nil`, return `(b.roDB, nil)`. If `b.path == ""` (synthetic unit-test `&Book{db: ...}`), return `(nil, nil)` so callers fall back safely to `b.mu.Lock()` + `b.db`.
   - Before opening `roDB`, verify `os.Lstat(b.path)` is a regular `0600` file with `nlink == 1` and, when `b.tracked`, matches `b.fileID`.
   - Open SQLite read-only WAL pool with URI `file:<abs>?mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)&vfs=unix`, `SetMaxOpenConns(2)`, `SetMaxIdleConns(2)`, `SetConnMaxIdleTime(0)`, `SetConnMaxLifetime(0)`.
   - Force initial connection establishment (`PingContext` / `Conn`) and, when `b.tracked`, verify the opened connection file identity matches `b.fileID` (using existing identity verification helpers; on mismatch retire the pool cleanly via `retireBookCloser`/`retireUnknownBookCloser` and fail closed).
   - Release `b.roMu` BEFORE executing `eventsSinceQuery(ctx, roDB, ...)` or `inspectCursorQuery(ctx, roDB, ...)`, and **NEVER** acquire `b.mu` on the `roDB` path so concurrent `View(0)` and `Change()` never wait behind `/api/factory-events`.
4. In `Book.Close()`: acquire `b.roMu`, set `b.closed = true`, detach `ro := b.roDB; b.roDB = nil`, unlock `b.roMu`, and close `ro` (if non-nil) alongside `b.db.Close()` and `releaseBookFDRef(b.fileID)`.

### Requirement 2 — Fast Non-Event Telemetry Scan with 100% Genesis SHA-256 Chain Verification (`v3/internal/book/events.go`)
1. Both `eventsSinceQuery` and `inspectCursorQuery` MUST preserve **100% full genesis-to-head SHA-256 chain verification** from `seq = 1` through `head_seq` on every call — **never** skip rows or cache across genesis verification:
   - Check `seq == s.Seq+1`, `m.At > last`, `prev == head`, and `digest(seq, m, typ, prev, p) == hash` on **every** row, returning `notify.ErrBookCorrupt` on any mismatch or gap.
2. Honor `ctx` cancellation promptly:
   - Check `ctx.Err()` before starting, every 256 rows inside the scan loop, and after the loop (returning `ctx.Err()` directly instead of wrapping it as `notify.ErrBookCorrupt`).
3. Implement a sound fast-path predicate `needsFullEventDecode(p []byte) bool`:
   - Return `true` whenever `p` contains any of the following byte markers:
     - Event-bearing keys: `"Tasks"`, `"Questions"`, `"SpecReviews"`
     - Validation-bearing keys: `"Decisions"`, `"decision_revoke:"`, `"decision_expire:"`
     - Strict `decodePatch` / escape fallback markers: `null`, `\u` (JSON Unicode escape so no key can be obfuscated as `\u0054asks`).
   - When `needsFullEventDecode(p)` is `false` (~95% of live rows: `Samples`, `Queues`, normal `Signals`, `Leases`, `Runs`, `Checks`, `Words`, `Projects`, `Requests`):
     - Verify `json.Valid(p)` AND that `trimmed := bytes.TrimSpace(p)` is a JSON object (`len(trimmed) >= 2 && trimmed[0] == '{' && trimmed[len(trimmed)-1] == '}'`); fail closed with `notify.ErrBookCorrupt` otherwise.
     - Skip `decodePatch(p)`, `applyPatch(&s, patch)`, `buildTxInput`, `notify.ProjectTx`, and `trim`.
     - Maintain exact cursor/bootstrap invariants (`headSeqCount = 0` when `isBootstrap` / in `inspectCursorQuery`; `afterSeqCount = 0` when `seq64 == afterSeq` / `targetSeq`; update `s.Seq`, `s.Last`, `last`, `head`).
   - When `needsFullEventDecode(p)` is `true`: run the exact existing `decodePatch(p)` + `applyPatch(&s, patch)` + `notify.ProjectTx` logic (calling `trim(s, last)` every 256 rows only when `len(s.Samples) > 0 || len(s.Queues) > 0`).

### Requirement 3 — Context Propagation in `/api/factory-events` (`v3/internal/api/server.go`)
1. Update `serveFactoryEvents(w, r, db, q)` to pass `r.Context()` to `db.EventsSinceContext(r.Context(), after.Seq, after.Idx, limit)`.
2. When `errors.Is(err, context.Canceled)` or `errors.Is(err, context.DeadlineExceeded)`, return immediately without writing a spurious HTTP 503 error.
3. Preserve all existing auth, CORS, query-parameter validation, error codes (`400 INVALID_CONSUMER`/`INVALID_LIMIT`/`INVALID_CURSOR`, `500 BOOK_CORRUPT`, `503`), and response schema unchanged.

### Requirement 4 — `dfc serve` Startup `b.View(0)` Cache Warmup (`v3/cmd/df3/main.go`)
1. In `case "serve":`, when `live != nil`, warm the in-memory `b.live` replay cache via `_, _ = live.View(0)` before calling `srv.ListenAndServe()` so the very first authenticated `GET /api/state?mode=live` after restart responds from warm cache (`~0.1s`) instead of incurring a cold `~2s` replay against a `2s` probe timeout.
2. Do NOT abort `dfc serve` startup if warmup returns an error (preserving existing fail-closed HTTP 503 behavior on `/api/state` when a Book is corrupt).

### Requirement 5 — Unit, Concurrency, Security & Performance Tests
1. **`v3/internal/book/events_test.go`:**
   - **Equivalence & escape/null/corrupt guards:** Mixed Book with telemetry rows (`Samples`, `Queues`, `Leases`, `Signals`, `Runs`, `Checks`), all 7 event kinds, `\u0054asks` Unicode-escaped key (verifying fallback decodes it identically), top-level `null` patch rejection (`ErrBookCorrupt`), and non-object/invalid JSON rejection (`ErrBookCorrupt`).
   - **Genesis tamper detection on fast-path telemetry rows:** Tamper a fast-path `book.Sample` payload before, at, and after `afterSeq` and assert `EventsSinceContext` and `InspectCursorContext` return `notify.ErrBookCorrupt`.
   - **Lock-free concurrency:** Hold `b.mu.Lock()` in a test goroutine while calling `b.EventsSinceContext` concurrently (verifying it completes without blocking on `b.mu`), and run concurrent `View(0)` + `Change()` + `EventsSinceContext()` under `-race`.
   - **Context cancellation:** Pre-cancelled `ctx` passed to `EventsSinceContext` and `InspectCursorContext` returns `context.Canceled` (not `ErrBookCorrupt`).
   - **Close & zero-extra-FD invariant:** `Open`/`OpenExisting` without `EventsSince` open zero extra FDs; after `Book.Close()`, `EventsSinceContext` returns `ErrDenied`.
   - **Scale sanity test:** 10,000 telemetry rows + task transitions verify exact cursor/events cleanly under `-race`.
2. **`v3/internal/api/server_test.go`:**
   - Verify `/api/factory-events` handles a pre-cancelled request context cleanly without emitting 503 and serves `/api/state?mode=live` concurrently with `/api/factory-events` without deadlock/blocking.
3. **`v3/cmd/df3/serve_test.go`:**
   - Verify `serve` warms `live.View(0)` before listening so the first `GET /api/state?mode=live` hits the pre-warmed cache (and still starts cleanly if a Book is corrupt, returning 503 on `/api/state`).

---

## 3. Verification & Live Cutover Acceptance (`D15`, `D-116`, `D-118`)

1. **Ticket L1:** `cd v3 && go vet ./... && go test -race -count=1 ./internal/book/... ./internal/api/... ./cmd/df3/...`.
2. **Pre-Merge Candidate Gates (on final proof SHA before moving `main`):**
   - `cd v3 && make check` (`17/17` Go `-race`, `tsc`, `vite build`, `42/42` Playwright E2E, `smoke.mjs`, `meter.mjs`),
   - `DF_TEST_IMAGE=<pinned> make docker-smoke` AND `env -u DF_TEST_IMAGE DF3_TEST_IMAGE=<pinned> make docker-smoke`,
   - Linux + `bwrap` `-tags=bwrap ./internal/runtime/...` (`0 SKIP`),
   - `node --test ops/herdr/*.test.mjs` (`250/250 PASS`),
   - `dfc hygiene-check --range github/main..HEAD --json` (`0 hits`).
3. **Strict `D15 <= 10.0s` Live Cutover (`§3.2` of `wave2-rebrand-phase1-spec.md`, zero probe weakening):**
   - Run the exact unmodified continuous authenticated `0.5s` / `--max-time 2` probe on `GET /api/state?mode=live` while `herdr-core` is live and polling `/api/factory-events`, asserting `max_gap_s <= 10.0s`, 3 consecutive post-restart `HTTP 200` within `15s`, `4/4` services `active` with exact `/proc/<MainPID>/exe` SHA-256 match, `book_events` continuity (`0` lost events), installed runners (`df-pi-runner 1.1.0`, `df-pi-codex 1.2.0`), and `hc-space-doctor` (`0 failures`).
   - Measure live post-cutover latency & CPU: `GET /api/factory-events` `< 0.5s`, `GET /api/state?mode=live` `< 0.2s`, `df3-live-serve` steady CPU `< 10%`.
4. **Release (`D-116`, `D-118`):** `git push github main`, deploy `ops/herdr/app` to online `laptop` via `deploy-herdr.mjs --df-web-url ...`, and transition immediately to **Wave A (`D-141..D-144`)**.
