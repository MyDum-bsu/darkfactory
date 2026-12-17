# Wave 1 Phase A4b Focused Spec (`W1-04b` -> `W1-05a`)

Normative focused extract from `SR4`-approved `docs/specs/wave1-df-sdlc-catalog.md` (§2.5, §2.6) and `docs/specs/wave1-tickets.md` for the two non-security Phase A4 tickets remaining after `W1-04a` (`d4a1d023` promoted to `main`).

## 1. `W1-04b`: Web Scorecard Tab, `"Darkfactory"` Branding & Playwright E2E
- **Allowed Paths:** `v3/web/src/`, `v3/web/checks/`, `v3/web/tests/`, `v3/web/e2e/visual.spec.tsx`.
- **Canonical `/api/scorecard` Consumer Contract (from promoted `W1-04a`):**
  - Top-level response: `{"window": "24h|7d|30d|all", "at_ms": <int64>, "from_ms": <int64>, "summary": <WindowSummary>, "summary_24h": <WindowSummary>, "summary_7d": <WindowSummary>, "models": [<ModelRow>, ...]}`.
  - `<WindowSummary>` (19 fields): `accepted_in_book`, `intermediate_workers_done`, `published`, `attributed_terminal`, `unattributed`, `done_first_pass`, `reworked`, `failed_without_rework`, `stopped`, `first_pass_rate`, `rework_rate`, `failed_without_rework_rate`, `stopped_rate`, `total_runs`, `known_token_runs`, `known_cost_runs`, `tokens_in`, `tokens_out`, `cost_micro`.
  - `<ModelRow>`: `provider`, `family`, `model`, `worker` (`<WorkerBucket>` 15 fields), `critic` (`<ReviewBucket>` 15 fields), `spec_critic` (`<ReviewBucket>` 15 fields), `arbiter` (`<ReviewBucket>` 15 fields).
  - Telemetry display rules: `cost_micro == null` (`known_cost_runs == 0`) MUST display `"unmetered subscription"` (NEVER fake `$0.00`); `cost_micro == 0` with `known_cost_runs > 0` displays measured `$0.00`; partial telemetry (`known_token_runs < total_runs` or `known_cost_runs < total_runs`) clearly indicates partial coverage (`known/total`).
  - Window switcher supports `24h`, `7d` (default), `30d`, `all`.
- **UI Branding & E2E Alignment:**
  - Update user-facing `"Darkfactory v3"` / `"Порядок планировщика v3"` titles in `v3/web/src/` (including `v3/web/src/main.tsx` -> `"Порядок планировщика Darkfactory"`) AND update `v3/web/e2e/visual.spec.tsx` atomically in the same commit.
- **Verification Gate:** `cd v3/web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && npm test && npm run e2e` plus Go tests pass.

## 2. `W1-05a`: `Book.EventsSince`, `v3/internal/notify` Projection & `/api/factory-events` on `df3-live-serve`
- **Allowed Paths:** `v3/internal/book/events.go`, `v3/internal/book/events_test.go`, `v3/internal/notify/`, `v3/internal/api/server.go`, `v3/internal/api/server_test.go`.
- **SSE Untouched:** `GET /api/events` on `df3-live-serve` stays unchanged (`text/event-stream`, verified by `cd v3 && make smoke`).
- **`Book.EventsSince(afterSeq, afterIdx, limit)`:**
  - Verifies the **full SHA-256 hash chain from genesis (`seq=1`) through `head_seq`** (failing closed with error -> HTTP `500 {"error":"BOOK_CORRUPT"}` on any tampered transaction, including `seq < afterSeq`), tracks prior `Task.Status` across replay, projects each transaction with `seq >= afterSeq` via `v3/internal/notify`, and filters strictly by `(seq > afterSeq) || (seq == afterSeq && idx > afterIdx)`.
- **Fact-to-Event Mapping & Strict Single-Winner Per-`(task, seq)` Suppression:**
  - Orthogonal non-competing facts (always emitted when present in transaction `seq`):
    - `spec_review_completed`: `SpecReview` written with `Status ∈ {"pass", "revise", "block"}`.
    - `fast_track_submitted`: new `Task` created with `FastTrack == true`.
    - `task_done`: `Task.Status` transitions from non-`"done"` to `"done"`.
  - Competing failure/attention facts — for any single `(task, seq)`, emit **at most ONE** event using strict priority suppression (`task_failed` > `rework_limit` > `red_stop` > `task_waiting_owner`):
    1. `task_failed`: `Task.Status` transitions from non-`"failed"` to `"failed"` (suppresses `rework_limit`, `red_stop`, `task_waiting_owner`).
    2. `rework_limit`: `Question` opened (`Status == "open"`) with `Kind == "decision"` and `strings.HasPrefix(Text, "REWORK_LIMIT")` (suppresses `red_stop`, `task_waiting_owner`).
    3. `red_stop`: `Question` opened (`Status == "open"`) with `Kind ∈ {"red_stop", "release_confirm"}` (suppresses `task_waiting_owner`).
    4. `task_waiting_owner`: `Task.Status` transitions from non-`"waiting_owner"` to `"waiting_owner"` (emitted ONLY if none of 1–3 matched for that `(task, seq)`).
- **Deterministic Intra-Transaction Ordering (`idx = 0..k-1`) & Redaction (`<= 180` runes):**
  - Within each `seq`, sort emitted events by `(project, kind_rank, entity_id)` where `kind_rank` is `spec_review_completed=1, fast_track_submitted=2, task_done=3, task_failed=4, rework_limit=5, red_stop=6, task_waiting_owner=7` and `entity_id` is `task` (or `spec_review` when `task == ""`), then assign `idx = 0..k-1` and `cursor = "<seq>:<idx>"`.
  - Redaction & truncation rule (NEVER drops events or shifts cursors; does NOT call `fault.Summary(..., 180)`): (1) if `book.Sensitive(rawSummary)` is true -> `summary = "[redacted]"`; (2) otherwise strip `\x1b` and `\u202e`, collapse whitespace/control runes via `strings.Join(strings.FieldsFunc(cleaned, func(c rune) bool { return unicode.IsSpace(c) || unicode.IsControl(c) }), " ")`, and if `len(runes) > 180` truncate to `string(runes[:179]) + "…"` (strictly `<= 180` runes total); (3) if `book.Sensitive(summary)` is true -> `summary = "[redacted]"`.
- **Canonical Event JSON & `/api/factory-events` Contract:**
  - Event object: `{"cursor": "SEQ:IDX", "seq": <int64>, "idx": <int>, "at_ms": <int64>, "kind": "<kind>", "project": "<id>", "task": "<T_ID>", "request": "<R_ID>", "spec_review": "<SR_ID>", "sha": "<sha>", "status": "<status>", "summary": "<redacted-or-normalized <=180 runes>"}`.
  - Strict query validation:
    - `consumer` (optional, default `"default"`): must match `^[a-z0-9][a-z0-9._-]{0,63}$` and must NOT equal reserved `"webhook"`; else HTTP `400 {"error":"INVALID_CONSUMER"}`.
    - `limit` (optional, default `50`): base-10 integer `>= 1` (`> 100` clamped to `100`); empty/non-integer/`<= 0` -> HTTP `400 {"error":"INVALID_LIMIT"}`.
    - `after` (optional, default `"0:0"`): canonical `^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$` fitting `int64`/`int`, `seq <= head_seq`, `"0:0"` only when `seq == 0`, and for `seq > 0` `0 <= idx < len(projected(seq))` or (`idx == 0` iff `len(projected(seq)) == 0`); else HTTP `400 {"error":"INVALID_CURSOR"}`.
    - Chain tamper -> HTTP `500 {"error":"BOOK_CORRUPT"}`.
  - Response JSON (`<= 64 KiB` truncated cleanly on an event boundary): `{"cursor": "<requested_after_or_0:0>", "next_cursor": "<SEQ:IDX>", "head_seq": <int64>, "has_more": <bool>, "events": [<Event>, ...], "recent_events": [<Event>, ...]}`.
  - Bootstrap (`after` omitted or `"0:0"`): `next_cursor` = `"0:0"` if `head_seq == 0`, `"<head_seq>:<k-1>"` if `k > 0`, `"<head_seq>:0"` if `k == 0`; `"events": []`, `"has_more": false`, `"recent_events"` up to `min(limit, 20)` latest display events ascending (bounded to `64 KiB`).
  - Non-bootstrap (`after != "0:0"`): `"recent_events": []`; if `len(events) > 0`, `next_cursor = events[len(events)-1].cursor` and `has_more = true` iff more events exist strictly after `next_cursor` through `head_seq`; if `len(events) == 0`, `next_cursor = after` and `has_more = false`.
  - `api.Project` scrubs `ReportRelPath` and `LogSource` from `SpecReviews` in `/api/state`.
- **Verification Gate:** `cd v3 && go vet ./... && go test -race -count=1 ./... && make build && make smoke`.
