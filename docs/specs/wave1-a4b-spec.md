# Wave 1 Phase A4b Focused Spec (`W1-04b` -> `W1-05a`)

Normative focused extract from `SR4`-approved `docs/specs/wave1-df-sdlc-catalog.md` (§2.5, §2.6) and `docs/specs/wave1-tickets.md` for the two non-security Phase A4 tickets remaining after `W1-04a`.

## 0. Predecessor Reconciliation & `R34` Closure (`A4B-R1-01`)
- **Superseded `R34` chain reconciled in `book.db`:** Prior request `R34` enqueued the dependency chain `T35 -> T36 -> T37 -> T38` (`T36` depends on `T35`, `T37` depends on `T36`, `T38` depends on `T37`). `T35` stalled at `4b6891f8` (`Q13` `red_stop` `CLI_EXIT`) before the 1-hour `pi-codex` OAuth pre-refresh fix (`21a54862`). `Q13` has been answered with `Choice: 1` (`HTTP 204` on `/api/answer`), transitioning `T35` to terminal `status: "stopped"` (`Q13.Status == "answered"`), so `T36` and its downstream chain `T37 -> T38` are permanently non-dispatchable and ONLY `wave1-phase-a4b` can execute.
- **Explicit Prerequisite Disposition for `W1-04a` (`d4a1d023c484689cdf81634a423b1ce86f0c5994`) — Authorized by Trusted Owner Decision `D2`:** Owner explicitly authorized this one-time off-Book recovery exception via BB `AskUserQuestion` and recorded trusted Book Decision **`D2`** (`dfc decide --kind spec_finding --case-id w1-a4b --ref A4B-R1-01 --outcome approved`, `AuthSource: cli_owner_key`, `At: 1797500763293`). `W1-04a` is already landed `ff-only` on `main` (ancestor of current `HEAD`) after repair and independent 3-family verification recorded in this session transcript: `cd v3 && go vet ./... && go test -race -count=1 ./...` (`16/16` packages PASS), `dfc hygiene-check` (`0` hits), independent Stage 5A review (`devin/swe-2.1` R2 `VERDICT=APPROVE`), and independent Stage 5B review (`openai/gpt-6.3-astra` R2 `VERDICT=APPROVE`). Because `d4a1d023` is already merged into `main`, re-running `W1-04a` through `dfc` cannot produce a non-empty `main..HEAD` diff without reverting `main`; accordingly, `docs/specs/wave1-tickets.md:274` records this Owner-approved (`D2`) off-Book `pi-codex` recovery exception for `W1-04a` (`d4a1d023`, carried verbatim into the `W1-13a` Release Manifest), while `wave1-phase-a4b` requires BOTH `W1-04b` and `W1-05a` to execute natively through `dfc` and produce immutable in-Book `book.Proof` (`release.Green`) records — exercising promoted `W1-04a` (`v3/internal/scorecard`, `GET /api/scorecard`) end-to-end under Docker L1, `make build`, Playwright E2E, and `make smoke`. Both `W1-04b` and `W1-05a` treat promoted `W1-04a` files outside their `allowed_paths` as read-only and fail closed if any prerequisite contract mismatch is observed.

## 1. `W1-04b`: Web Scorecard Tab, `"Darkfactory"` Branding & Playwright E2E (`A4B-R1-02`)
- **Allowed Paths:** `v3/web/src/`, `v3/web/checks/`, `v3/web/e2e/visual.spec.tsx`.
- **Canonical `/api/scorecard` Consumer Contract (from promoted `W1-04a`):**
  - Top-level response: `{"window": "24h|7d|30d|all", "at_ms": <int64>, "from_ms": <int64>, "summary": <WindowSummary>, "summary_24h": <WindowSummary>, "summary_7d": <WindowSummary>, "models": [<ModelRow>, ...]}`.
  - `<WindowSummary>` (19 fields): `accepted_in_book`, `intermediate_workers_done`, `published`, `attributed_terminal`, `unattributed`, `done_first_pass`, `reworked`, `failed_without_rework`, `stopped`, `first_pass_rate`, `rework_rate`, `failed_without_rework_rate`, `stopped_rate`, `total_runs`, `known_token_runs`, `known_cost_runs`, `tokens_in`, `tokens_out`, `cost_micro`.
  - `<ModelRow>`: `provider`, `family`, `model`, `worker` (`<WorkerBucket>` 15 fields), `critic` (`<ReviewBucket>` 15 fields), `spec_critic` (`<ReviewBucket>` 15 fields), `arbiter` (`<ReviewBucket>` 15 fields).
  - Telemetry display rules: `cost_micro == null` (`known_cost_runs == 0`) MUST display `"unmetered subscription"` (NEVER fake `$0.00`); `cost_micro == 0` with `known_cost_runs > 0` displays measured `$0.00`; partial telemetry (`known_token_runs < total_runs` or `known_cost_runs < total_runs`) clearly indicates partial coverage (`known/total`).
  - Window switcher supports `24h`, `7d` (default), `30d`, `all`.
- **UI Branding & Test Placement:**
  - Update user-facing `"Darkfactory v3"` / `"Порядок планировщика v3"` titles in `v3/web/src/` (including `v3/web/src/main.tsx` -> `"Порядок планировщика Darkfactory"`) AND update `v3/web/e2e/visual.spec.tsx` atomically in the same commit.
  - Place new Scorecard React/TS component tests in `v3/web/src/` (e.g., `v3/web/src/scorecard.test.tsx`, executed by `npm test` -> `vitest run src`) and pure-JS model checks in `v3/web/checks/` (executed by `node --test checks/*.test.mjs`). Existing smoke scripts in `v3/web/tests/` remain untouched and are executed by `cd v3 && make smoke`.
- **Candidate-SHA Verification Gate (`A4B-R1-02`):**
  - Because `v3/web/playwright.config.ts` launches `../bin/df3 serve --demo --write --addr 127.0.0.1:17313` with embedded `v3/web/dist/`, verification MUST build the candidate binary first:
    `cd v3 && make build && go vet ./... && go test -race -count=1 ./... && (cd web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && npm test && npm run e2e) && make smoke`.

## 2. `W1-05a`: `Book.EventsSince`, `v3/internal/notify` Projection & `/api/factory-events` on `df3-live-serve`
- **Allowed Paths:** `v3/internal/book/events.go`, `v3/internal/book/events_test.go`, `v3/internal/notify/`, `v3/internal/api/server.go`, `v3/internal/api/server_test.go`.
- **SSE Untouched:** `GET /api/events` on `df3-live-serve` stays unchanged (`text/event-stream`, verified by `cd v3 && make build && make smoke`).
- **`Book.EventsSince(afterSeq, afterIdx, limit)`:**
  - Verifies the **full SHA-256 hash chain from genesis (`seq=1`) through `head_seq`** (failing closed on ANY tampered transaction, including `seq < afterSeq`, mapped to HTTP `500 {"error":"BOOK_CORRUPT"}`), tracks prior `Task.Status` across replay, projects each transaction with `seq >= afterSeq` via `v3/internal/notify` using **only the replayed state AT transaction `seq`** (never reading future post-`seq` mutations), and filters strictly by `(seq > afterSeq) || (seq == afterSeq && idx > afterIdx)`.
- **Fact-to-Event Mapping & Strict Single-Winner Per-`(task, seq)` Suppression (`A4B-R1-03`):**
  - Orthogonal non-competing facts (always emitted when present in transaction `seq`):
    - `spec_review_completed`: `SpecReview` written in transaction `seq` with `Status ∈ {"pass", "revise", "block"}`.
    - `fast_track_submitted`: new `Task` created in transaction `seq` (absent in state prior to `seq`) with `FastTrack == true`.
    - `task_done`: `Task.Status` transitions from non-`"done"` to `"done"` in transaction `seq`.
  - Competing failure/attention facts — for any single `(task, seq)`, emit **at most ONE** event using strict priority suppression (`task_failed` > `rework_limit` > `red_stop` > `task_waiting_owner`):
    1. `task_failed`: `Task.Status` transitions from non-`"failed"` to `"failed"` (suppresses `rework_limit`, `red_stop`, `task_waiting_owner`).
    2. `rework_limit`: `Question` written in transaction `seq` with `Status == "open"`, `Kind == "decision"`, and `strings.HasPrefix(Text, "REWORK_LIMIT")` (suppresses `red_stop`, `task_waiting_owner`).
    3. `red_stop`: `Question` written in transaction `seq` with `Status == "open"` and `Kind ∈ {"red_stop", "release_confirm"}` (suppresses `task_waiting_owner`).
    4. `task_waiting_owner`: `Task.Status` transitions from non-`"waiting_owner"` to `"waiting_owner"` (emitted ONLY if none of 1–3 matched for that `(task, seq)`).
- **Exact Per-Kind Field Mapping at Transaction `seq` (`A4B-R1-03`):**
  - `at_ms` is ALWAYS the transaction timestamp `ts` of transaction `seq` in `book_events`. Any absent string field is `""`. Let `t` be the task at transaction `seq` (from `delta.Tasks[taskID]` if written in `seq`, else `stateAtSeq.Tasks[taskID]`), `q` be the winning `Question` written in `seq`, and `sr` be the `SpecReview` written in `seq`:
    | `kind` | `kind_rank` | `project` | `task` | `request` | `spec_review` | `sha` | `status` | `rawSummary` source |
    | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
    | `spec_review_completed` | `1` | `sr.Project` | `""` | `""` | `sr.ID` | `""` | `sr.Status` | `sr.Summary` (fallback if empty: `sr.CaseID + " round " + strconv.Itoa(sr.Round) + " " + sr.Status`) |
    | `fast_track_submitted` | `2` | `t.Project` | `t.ID` | `t.Request` | `t.SpecReviewID` | `t.SHA` | `t.Status` | `t.Title` |
    | `task_done` | `3` | `t.Project` | `t.ID` | `t.Request` | `t.SpecReviewID` | `t.SHA` | `"done"` | `t.Title` |
    | `task_failed` | `4` | `t.Project` | `t.ID` | `t.Request` | `t.SpecReviewID` | `t.SHA` | `"failed"` | `t.Feedback` if non-empty, else `t.Title` |
    | `rework_limit` | `5` | `q.Project` (fallback `t.Project`) | `q.Task` | `t.Request` | `t.SpecReviewID` | `q.SHA` (fallback `t.SHA`) | `q.Status` (`"open"`) | `q.Text` |
    | `red_stop` | `6` | `q.Project` (fallback `t.Project`) | `q.Task` | `t.Request` | `t.SpecReviewID` | `q.SHA` (fallback `t.SHA`) | `q.Status` (`"open"`) | `q.Text` |
    | `task_waiting_owner` | `7` | `t.Project` | `t.ID` | `t.Request` | `t.SpecReviewID` | `t.SHA` | `"waiting_owner"` | `t.Feedback` if non-empty, else `t.Title` |
  - Example: when `release_confirm` writes an open `Question` and a `waiting_owner` `Task` in the same transaction `seq`, suppression selects `red_stop` with `status: "open"`, `rawSummary: q.Text`, `sha: q.SHA` (fallback `t.SHA`), `request: t.Request`, `spec_review: t.SpecReviewID`, and `at_ms: txAt`.
- **Deterministic Intra-Transaction Ordering (`idx = 0..k-1`) & Redaction (`<= 180` runes):**
  - Within each `seq`, sort emitted events by `(project, kind_rank, entity_id)` where `entity_id` is `task` (or `spec_review` when `task == ""`), then assign `idx = 0..k-1` and `cursor = "<seq>:<idx>"`.
  - Redaction & truncation rule (NEVER drops events or shifts cursors; does NOT call `fault.Summary(..., 180)`): (1) if `book.Sensitive(rawSummary)` is true -> `summary = "[redacted]"`; (2) otherwise strip `\x1b` and `\u202e`, collapse whitespace/control runes via `strings.Join(strings.FieldsFunc(cleaned, func(c rune) bool { return unicode.IsSpace(c) || unicode.IsControl(c) }), " ")`, and if `len(runes) > 180` truncate to `string(runes[:179]) + "…"` (strictly `<= 180` runes total); (3) if `book.Sensitive(summary)` is true -> `summary = "[redacted]"`.
- **Canonical Event JSON, Exact Cursor Validation (`A4B-R1-04`) & `/api/factory-events` Pagination:**
  - Event object: `{"cursor": "SEQ:IDX", "seq": <int64>, "idx": <int>, "at_ms": <int64>, "kind": "<kind>", "project": "<id>", "task": "<T_ID>", "request": "<R_ID>", "spec_review": "<SR_ID>", "sha": "<sha>", "status": "<status>", "summary": "<redacted-or-normalized <=180 runes>"}`.
  - Strict query validation:
    - `consumer` (optional, default `"default"`): must match `^[a-z0-9][a-z0-9._-]{0,63}$` and must NOT equal reserved `"webhook"`; else HTTP `400 {"error":"INVALID_CONSUMER"}`.
    - `limit` (optional, default `50`): base-10 integer `>= 1` (`> 100` clamped to `100`); empty/non-integer/`<= 0` -> HTTP `400 {"error":"INVALID_LIMIT"}`.
    - `after` (optional, default `"0:0"`): must match canonical `^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$` fitting `int64`/`int`. Let `k = len(projected(seq))`:
      - If `seq == 0`: valid **iff** `idx == 0` (reject `0:1` and any `0:N` with `N > 0`).
      - If `seq > 0`: valid **iff** `seq <= head_seq` AND **`((k == 0 && idx == 0) || (k > 0 && idx >= 0 && idx < k))`** (reject `seq > head_seq`, `seq:k` for any `k > 0`, and `seq:1` for `k == 0`).
      - Any violation returns HTTP `400 {"error":"INVALID_CURSOR"}`.
    - Chain tamper at any `seq` (`1..head_seq`) returns HTTP `500 {"error":"BOOK_CORRUPT"}`.
  - Response JSON (`<= 64 KiB` truncated cleanly on an event boundary): `{"cursor": "<requested_after_or_0:0>", "next_cursor": "<SEQ:IDX>", "head_seq": <int64>, "has_more": <bool>, "events": [<Event>, ...], "recent_events": [<Event>, ...]}`.
  - Bootstrap (`after` omitted or `"0:0"`): `next_cursor` = `"0:0"` if `head_seq == 0`, `"<head_seq>:<k-1>"` if `k > 0`, `"<head_seq>:0"` if `k == 0`; `"events": []`, `"has_more": false`, `"recent_events"` up to `min(limit, 20)` latest display events ascending (bounded to `64 KiB`).
  - Non-bootstrap (`after != "0:0"`): `"recent_events": []`; if `len(events) > 0`, `next_cursor = events[len(events)-1].cursor` and `has_more = true` iff more events exist strictly after `next_cursor` through `head_seq`; if `len(events) == 0`, `next_cursor = after` and `has_more = false`.
  - `api.Project` scrubs `ReportRelPath` and `LogSource` from `SpecReviews` in `/api/state`.
- **Mandatory Go Regression Tests & SSE Smoke (`A4B-R1-05`):**
  - All `factory-events` regression cases MUST be tested inside `W1-05a`'s allowed Go test files (`v3/internal/book/events_test.go`, `v3/internal/notify/*_test.go`, `v3/internal/api/server_test.go`):
    1. Exact golden JSON fixtures for every one of the 7 event kinds proving identical replay output per cursor even after later transactions mutate tasks/questions.
    2. Genesis-to-head tamper rejection when tampered `seq < afterSeq` (HTTP `500 {"error":"BOOK_CORRUPT"}`).
    3. All single-winner suppression combinations (including `release_confirm` + `waiting_owner` -> `red_stop` with `status: "open"`, `summary: q.Text`).
    4. Sensitive-text `"[redacted]"` and `> 180`-rune truncation (`179` runes + `"…"` = `180` runes) preserving exact cursors without dropping events.
    5. Invalid query rejection (`400 INVALID_CONSUMER` incl. reserved `"webhook"`, `400 INVALID_LIMIT`, `400 INVALID_CURSOR` incl. `0:1`, `seq:k` for `k > 0`, `seq:1` for `k == 0`, `head_seq+1:0`, malformed/negative).
    6. Empty-book bootstrap, empty-tx head bootstrap, caught-up non-bootstrap (`next_cursor == after`, `has_more == false`), `limit=1` pagination across 3 events in a single transaction, and `64 KiB` event-boundary truncation preserving `has_more: true` and lossless resume on the next request.
    7. `SpecReviews` `ReportRelPath`/`LogSource` scrubbing in `/api/state`.
  - Keep `cd v3 && make build && make smoke` to prove existing SSE `GET /api/events` and meter/serve behavior remain completely untouched.
