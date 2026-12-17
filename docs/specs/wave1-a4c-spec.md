# Wave 1 Phase A4c Focused Spec (`W1-05b` · `SecurityAudit: true`, `D-88` off-OpenAI)

Normative focused extract from `SR4`-approved `docs/specs/wave1-df-sdlc-catalog.md` (§2.6) and `docs/specs/wave1-tickets.md` (`W1-05b`), aligned with the exact cursor boolean formula from `docs/specs/wave1-a4b-spec.md` (`A4B-R1-04`).

## 0. Prerequisite Gate
- `W1-05b` depends on `W1-05a` (`Book.EventsSince`, `v3/internal/notify`, canonical §2.6 Event JSON and cursor semantics): **SATISFIED** — `W1-05a` is promoted `ff-only` onto `main` at `3055a1315ca7a8bacee7ad117cedc44fe80ad541` with native in-Book `book.Proof` `P22` (`T40`, `R35`, `SR8`) and full green candidate gate (`17/17` Go packages `-race`, `37/37` Playwright E2E, `make smoke`, `0` hygiene hits).
- `SecurityAudit: true` (`D-88`): OpenAI family seats are excluded across ALL stages and roles (`Stage 3`, `worker`, `5A`, `5B`, `arbiter`, retries, fallbacks).

## 1. `W1-05b`: Hilbert Bridge Strict `seq:idx` ACK & Loopback Webhook
- **Allowed Paths:** `v3/internal/bridge/bridge.go`, `v3/internal/bridge/bridge_test.go`, `v3/cmd/df3/main.go`.
- **Consumer Identity & Isolation:**
  - `consumer` MUST match `^[a-z0-9][a-z0-9._-]{0,63}$` AND MUST NOT equal reserved `"webhook"` (HTTP `400 {"error":"INVALID_CONSUMER"}` on violation). `"webhook"` is reserved exclusively for the internal webhook pump so external HTTP callers can never collide with or corrupt `delivery:webhook`.
  - Required in `POST /api/factory-events/ack`; optional query param in `GET /api/factory-events` (defaults to `"default"` when omitted; empty `?consumer=` -> HTTP `400 {"error":"INVALID_CONSUMER"}`).
- **Durable Delivery Signal (`delivery:<consumer>`):**
  - Persisted in `book.db` as `book.Signal{ID: "delivery:" + consumer, Kind: "delivery", Ref: JSON({"acked_cursor":"S:I","max_served_cursor":"S:I","updated_at":ms,"last_error_cursor":"...","last_error":"..."})}` (`last_error_cursor` and `last_error` omitted via `omitempty` when empty; `last_error` strictly a short sanitized error code such as `"HTTP_400"` or `"REDIRECT_DENIED"` passing `book.Clean(sig.Ref)`).
- **`GET /api/factory-events[?after=SEQ:IDX&limit=50&consumer=ID]` on `df3-hilbert-bridge`:**
  - Reuses the exact `W1-05a` query validation & pagination contract BEFORE computing results or writing state (any error response NEVER mutates `delivery:<consumer>`):
    - `consumer` validation -> `400 {"error":"INVALID_CONSUMER"}`.
    - `limit` (optional, default `50`, base-10 integer `>= 1`, `> 100` clamped to `100`) -> `400 {"error":"INVALID_LIMIT"}`.
    - `after` (optional, default `"0:0"`, canonical `^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$` fitting `int64`/`int`): let `k = len(projected(seq))`; if `seq == 0` valid iff `idx == 0`; if `seq > 0` valid iff `seq <= head_seq && ((k == 0 && idx == 0) || (k > 0 && idx >= 0 && idx < k))`; else `400 {"error":"INVALID_CURSOR"}`.
    - Tampered SHA-256 chain (`1..head_seq`) -> `500 {"error":"BOOK_CORRUPT"}`.
  - Returns canonical `{cursor, next_cursor, head_seq, has_more, events, recent_events}` (`<= 64 KiB` event-boundary cap).
  - When `--write` is enabled: after validating and building the response, durably advances `delivery:<consumer>.max_served_cursor = max(existing, response.next_cursor)` in `book.db` (so restarts/disconnects preserve both `acked_cursor` and `max_served_cursor`).
  - When read-only (without `--write`): still serves events read-only without mutating `book.db`.
- **Strict `POST /api/factory-events/ack` Contract:**
  - When bridge runs read-only (without `--write`): HTTP `403 {"error":"READ_ONLY"}`.
  - Request JSON (`strict.Decode`, `DisallowUnknownFields`, max body `64 KiB`): `{"consumer": "<id>", "cursor": "<SEQ>:<IDX>"}`.
  - Validates strictly:
    1. Non-reserved `consumer` matching `^[a-z0-9][a-z0-9._-]{0,63}$` (`!= "webhook"`) -> else `400 {"error":"INVALID_CONSUMER"}`.
    2. Canonical `SEQ:IDX` cursor with `seq <= head_seq`, `seq == 0` iff `idx == 0`, and for `seq > 0`: `(k == 0 && idx == 0) || (k > 0 && idx >= 0 && idx < k)` -> else `400 {"error":"INVALID_CURSOR"}`.
    3. Served-range bound: `cursor <= max_served_cursor[consumer]` from durable `delivery:<consumer>` (or, if no prior `delivery:<consumer>` signal exists, strictly equal to the current bootstrap cursor — rejecting unserved/skipped future cursors such as `101:9` when tx `101` has events `101:0..2` with `400 {"error":"INVALID_CURSOR"}`).
    4. Monotonicity: `cursor < acked_cursor[consumer]` -> `400 {"error":"INVALID_CURSOR"}`; `cursor == acked_cursor[consumer]` -> idempotent `200 {"ok":true,"consumer":"<id>","acked_cursor":"<SEQ:IDX>"}`; `cursor > acked_cursor[consumer]` -> durably updates `delivery:<consumer>.acked_cursor` and returns `200 {"ok":true,"consumer":"<id>","acked_cursor":"<SEQ:IDX>"}`.
- **Loopback-Only Webhook Delivery (`--notify-webhook URL` + `--notify-webhook-token-file PATH`):**
  - **Startup & Validation:** `--notify-webhook URL` requires `--write` (fails closed at startup with non-zero exit if configured without `--write`). URL MUST parse with scheme `http` or `https` and literal loopback host `127.0.0.1` or `[::1]` (rejecting non-loopback hosts, hostnames like `localhost`, userinfo, and empty host at startup). HTTP `3xx` redirects are strictly denied via `CheckRedirect` returning an error. Per-request HTTP timeout is `5s`. Optional `--notify-webhook-token-file PATH` (`0600` regular file, validated via existing `LoadToken`) sends the trimmed token in the HTTP `Authorization` header using RFC 6750 scheme (`"Bearer" + " " + token`).
  - **Pump Lifecycle & Cadence:** When configured on a `--write` bridge, the background webhook pump starts immediately when the bridge server starts (bound to server lifecycle `ctx`), executes an immediate bootstrap/flush pass at `t = 0`, and polls on a deterministic **`1s` cadence** (`PollInterval`, default `1s`, injectable in Go options for fast deterministic tests).
  - **Request Format & Ordering:** Single event per `POST` (no batching) in strict ascending `seq:idx` order, `Content-Type: application/json`, headers `X-Darkfactory-Cursor: <SEQ:IDX>` and `Idempotency-Key: <SEQ:IDX>`, body = exact canonical Event JSON object.
  - **Independent Durable Cursor (`delivery:webhook`):** Owns dedicated `book.Signal` `delivery:webhook`, isolated from all polling consumers. On first startup with no `delivery:webhook` signal, initializes `delivery:webhook` (`acked_cursor = max_served_cursor = bootstrap_cursor`) so old history is not replayed; thereafter delivers each newly projected event with `cursor > delivery:webhook.acked_cursor` in ascending order.
  - **Status Classes, Exact Attempts & Dead-Letter Rule:**
    - `2xx` (`200..299`): success -> durably advance `delivery:webhook.acked_cursor` (and `max_served_cursor`) to `event.cursor` and proceed to next event.
    - Retriable (network error, `5s` timeout, HTTP `429`, HTTP `5xx`): execute **`1` initial `POST` + up to `4` retries = `5` total attempts** within a single poll cycle with inter-attempt sleeps **`1s`, `2s`, `4s`, `8s`** (`1s * 2^(attempt-1)` capped at `30s`, interruptible on `ctx.Done()`; injectable sleep/clock in Go tests); if all `5` attempts fail, stop the current cycle WITHOUT advancing `delivery:webhook.acked_cursor` so the next `1s` poll cycle resumes at the same event.
    - Permanent non-retriable (`3xx` redirect refusal / `CheckRedirect` error, or non-`429` HTTP `4xx`): do NOT retry in the current cycle or future poll cycles; log sanitized error, record `last_error_cursor = event.cursor` and sanitized `last_error` code (e.g. `"REDIRECT_DENIED"`, `"HTTP_400"`) in `delivery:webhook`, and durably advance `delivery:webhook.acked_cursor` (and `max_served_cursor`) to `event.cursor` to prevent infinite loops and head-of-line blocking.
- **Verification Gate (`bridge_test.go` + `go test -race`):**
  - Cover: `GET` validation errors (`400 INVALID_CONSUMER` incl. reserved `"webhook"`, `400 INVALID_LIMIT`, `400 INVALID_CURSOR` incl. `0:1` & `seq:k`, `500 BOOK_CORRUPT`) with zero `delivery:<consumer>` mutation; `--write` vs read-only `GET` (`max_served_cursor` advance vs no mutation); `POST /ack` RO `403`, invalid `idx`, regression, unserved future cursor (`101:9`), idempotent repeat `200`, restart persistence across reopen of `book.db`; `--notify-webhook` without `--write` startup refusal; non-loopback/hostname URL startup refusal; redirect `3xx` refusal; `5`-attempt retriable backoff leaving `acked_cursor` unchanged on exhaustion and succeeding on next poll; permanent `3xx`/`4xx` recording `last_error_cursor`/`last_error` and advancing `acked_cursor` without re-retrying; restart dedup of `delivery:webhook`; RFC 6750 auth header when `--notify-webhook-token-file` is configured.
  - Gate: `cd v3 && go vet ./... && go test -race -count=1 ./...`.
