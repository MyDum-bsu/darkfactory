package notify_test

import (
	"crypto/rand"
	"df3/internal/book"
	"df3/internal/notify"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestValidators(t *testing.T) {
	t.Run("consumer", func(t *testing.T) {
		valid := []string{
			"default",
			"a",
			"0",
			"hilbert",
			"herdr-status_1.0",
			strings.Repeat("a", 64),
			"webhook-extra",
			"my.webhook",
		}
		for _, id := range valid {
			if !notify.ValidConsumer(id) {
				t.Errorf("ValidConsumer(%q) = false, want true", id)
			}
			if got, err := notify.ParseConsumer(id); err != nil || got != id {
				t.Errorf("ParseConsumer(%q) = (%q, %v), want (%q, nil)", id, got, err, id)
			}
		}

		invalid := []string{
			"",
			"webhook",
			"Webhook",
			"DEFAULT",
			"-bad",
			".bad",
			"_bad",
			"bad/id",
			"bad:id",
			"bad id",
			strings.Repeat("a", 65),
		}
		for _, id := range invalid {
			if notify.ValidConsumer(id) {
				t.Errorf("ValidConsumer(%q) = true, want false", id)
			}
			if _, err := notify.ParseConsumer(id); err != notify.ErrInvalidConsumer {
				t.Errorf("ParseConsumer(%q) err = %v, want ErrInvalidConsumer", id, err)
			}
		}
	})

	t.Run("limit", func(t *testing.T) {
		for _, tc := range []struct {
			raw  string
			want int
		}{
			{"1", 1},
			{"50", 50},
			{"100", 100},
			{"101", 100},
			{"999999", 100},
		} {
			got, err := notify.ParseLimit(tc.raw)
			if err != nil || got != tc.want {
				t.Errorf("ParseLimit(%q) = (%d, %v), want (%d, nil)", tc.raw, got, err, tc.want)
			}
		}
		for _, bad := range []string{"", "0", "00", "-1", "+5", " 5", "5 ", "1.5", "abc", "99999999999999999999999999"} {
			if got, err := notify.ParseLimit(bad); err != notify.ErrInvalidLimit {
				t.Errorf("ParseLimit(%q) = (%d, %v), want ErrInvalidLimit", bad, got, err)
			}
		}
	})

	t.Run("cursor", func(t *testing.T) {
		for _, tc := range []struct {
			raw  string
			want notify.Cursor
		}{
			{"0:0", notify.Cursor{Seq: 0, Idx: 0}},
			{"1:0", notify.Cursor{Seq: 1, Idx: 0}},
			{"42:7", notify.Cursor{Seq: 42, Idx: 7}},
		} {
			got, err := notify.ParseCursor(tc.raw)
			if err != nil || got != tc.want || got.String() != tc.raw {
				t.Errorf("ParseCursor(%q) = (%+v, %v), want (%+v, nil)", tc.raw, got, err, tc.want)
			}
		}
		for _, bad := range []string{
			"", "0:1", "0:99", "00:0", "01:0", "1:00", "1:01",
			"-1:0", "1:-1", "+1:0", "1:+0", "1", "1:", ":0", "1:0:0",
			" 1:0", "1:0 ", "1:0\n", "abc:0", "1:xyz",
			"9223372036854775808:0", "1:99999999999999999999999",
		} {
			if got, err := notify.ParseCursor(bad); err != notify.ErrInvalidCursor {
				t.Errorf("ParseCursor(%q) = (%+v, %v), want ErrInvalidCursor", bad, got, err)
			}
		}
	})

	t.Run("cursor_bounds_formula", func(t *testing.T) {
		for _, tc := range []struct {
			c       notify.Cursor
			headSeq int64
			k       int
			want    bool
		}{
			{notify.Cursor{Seq: 0, Idx: 0}, 0, 0, true},
			{notify.Cursor{Seq: 0, Idx: 0}, 5, 3, true},
			{notify.Cursor{Seq: 0, Idx: 1}, 5, 3, false},
			{notify.Cursor{Seq: 1, Idx: 0}, 0, 0, false},
			{notify.Cursor{Seq: 5, Idx: 0}, 5, 0, true},
			{notify.Cursor{Seq: 5, Idx: 1}, 5, 0, false},
			{notify.Cursor{Seq: 5, Idx: 0}, 5, 3, true},
			{notify.Cursor{Seq: 5, Idx: 2}, 5, 3, true},
			{notify.Cursor{Seq: 5, Idx: 3}, 5, 3, false},
			{notify.Cursor{Seq: 6, Idx: 0}, 5, 0, false},
			{notify.Cursor{Seq: -1, Idx: 0}, 5, 0, false},
			{notify.Cursor{Seq: 1, Idx: -1}, 5, 3, false},
		} {
			if got := notify.ValidCursorForSeq(tc.c, tc.headSeq, tc.k); got != tc.want {
				t.Errorf("ValidCursorForSeq(%v, head=%d, k=%d) = %v, want %v", tc.c, tc.headSeq, tc.k, got, tc.want)
			}
		}
	})
}

func TestSanitizeSummaryRedactionAndTruncation(t *testing.T) {
	secretVal := rand.Text()

	// 1. Sensitive inputs always produce exact "[redacted]" (including past rune 180 and hidden by bidi/ESC).
	sensitiveCases := []string{
		"leak sk-" + secretVal,
		"Authorization" + ": Bearer " + secretVal,
		"contact owner" + "@example.invalid now",
		"path /home/" + "alice/secrets.txt",
		"token=" + secretVal,
		strings.Repeat("a", 220) + " sk-" + secretVal,
		"sk-\u202e" + secretVal,
		"Bearer \x1b" + secretVal,
	}
	for i, raw := range sensitiveCases {
		got := notify.SanitizeSummary(raw, book.Sensitive)
		if got != "[redacted]" {
			t.Errorf("sensitive case %d: got %q, want %q", i, got, "[redacted]")
		}
	}

	// Nil predicate fails closed to "[redacted]".
	if got := notify.SanitizeSummary("benign text", nil); got != "[redacted]" {
		t.Fatalf("nil sensitive predicate got %q, want [redacted]", got)
	}

	// 2. Strips \x1b and \u202e, collapses whitespace/control runes.
	got := notify.SanitizeSummary("  hello\x1b\u202eworld\t\n\r\x07next\u0000line  ", book.Sensitive)
	if got != "helloworld next line" {
		t.Fatalf("control/bidi normalization got %q, want %q", got, "helloworld next line")
	}

	// 3. Exact 180 runes preserved verbatim (no ellipsis).
	exact180 := strings.Repeat("a", 180)
	if got := notify.SanitizeSummary(exact180, book.Sensitive); got != exact180 || utf8.RuneCountInString(got) != 180 {
		t.Fatalf("180 runes altered: len=%d got=%q", utf8.RuneCountInString(got), got)
	}

	// 4. 181 ASCII runes truncated to 179 runes + "…" = strictly 180 runes.
	over181 := strings.Repeat("b", 181)
	got181 := notify.SanitizeSummary(over181, book.Sensitive)
	if utf8.RuneCountInString(got181) != 180 || !strings.HasSuffix(got181, "…") || got181 != strings.Repeat("b", 179)+"…" {
		t.Fatalf("181-rune truncation got len=%d %q", utf8.RuneCountInString(got181), got181)
	}

	// 5. Multi-byte UTF-8 (>180 runes) truncated strictly by rune count to 179 + "…" = 180 runes.
	multi := strings.Repeat("Я", 120) + strings.Repeat("🔥", 100)
	gotMulti := notify.SanitizeSummary(multi, book.Sensitive)
	if !utf8.ValidString(gotMulti) || utf8.RuneCountInString(gotMulti) != 180 || !strings.HasSuffix(gotMulti, "…") {
		t.Fatalf("multi-byte truncation failed: valid=%v runes=%d", utf8.ValidString(gotMulti), utf8.RuneCountInString(gotMulti))
	}
	wantMulti := strings.Repeat("Я", 120) + strings.Repeat("🔥", 59) + "…"
	if gotMulti != wantMulti {
		t.Fatalf("multi-byte truncation mismatch:\ngot:  %q\nwant: %q", gotMulti, wantMulti)
	}
}

func TestSingleWinnerSuppressionAndOrdering(t *testing.T) {
	shaTask := strings.Repeat("a", 40)
	shaQ := strings.Repeat("b", 40)

	t.Run("all_suppression_combinations", func(t *testing.T) {
		cases := []struct {
			name        string
			in          notify.TxInput
			wantKinds   []string
			wantStatus  string
			wantSummary string
			wantSHA     string
			wantProject string
		}{
			{
				name: "task_failed_suppresses_rework_limit_and_red_stop",
				in: notify.TxInput{
					Seq:             10,
					AtMs:            1000,
					PrevTaskExisted: map[string]bool{"T1": true},
					PrevTaskStatus:  map[string]string{"T1": "running"},
					DeltaTasks: map[string]notify.TaskFact{
						"T1": {ID: "T1", Project: "df", Request: "R1", SpecReviewID: "SR1", SHA: shaTask, Status: "failed", Title: "Fallback title", Feedback: "Build failed"},
					},
					DeltaQuestions: map[string]notify.QuestionFact{
						"Q1": {ID: "Q1", Task: "T1", Project: "df", Kind: "decision", Text: "REWORK_LIMIT · max", SHA: shaQ, Status: "open"},
						"Q2": {ID: "Q2", Task: "T1", Project: "df", Kind: "red_stop", Text: "Hard stop", SHA: shaQ, Status: "open"},
					},
				},
				wantKinds:   []string{notify.KindTaskFailed},
				wantStatus:  "failed",
				wantSummary: "Build failed",
				wantSHA:     shaTask,
				wantProject: "df",
			},
			{
				name: "rework_limit_suppresses_red_stop_and_waiting_owner",
				in: notify.TxInput{
					Seq:             11,
					AtMs:            1100,
					PrevTaskExisted: map[string]bool{"T1": true},
					PrevTaskStatus:  map[string]string{"T1": "running"},
					DeltaTasks: map[string]notify.TaskFact{
						"T1": {ID: "T1", Project: "df", Request: "R1", SpecReviewID: "SR1", SHA: shaTask, Status: "waiting_owner", Title: "T1 title", Feedback: "Task feedback"},
					},
					DeltaQuestions: map[string]notify.QuestionFact{
						"Q1": {ID: "Q1", Task: "T1", Project: "", Kind: "decision", Text: "REWORK_LIMIT · exhausted", SHA: "", Status: "open"},
						"Q2": {ID: "Q2", Task: "T1", Project: "df", Kind: "release_confirm", Text: "Confirm push?", SHA: shaQ, Status: "open"},
					},
				},
				wantKinds:   []string{notify.KindReworkLimit},
				wantStatus:  "open",
				wantSummary: "REWORK_LIMIT · exhausted",
				wantSHA:     shaTask,
				wantProject: "df",
			},
			{
				name: "release_confirm_suppresses_waiting_owner_with_open_status_and_q_text",
				in: notify.TxInput{
					Seq:             12,
					AtMs:            1200,
					PrevTaskExisted: map[string]bool{"T1": true},
					PrevTaskStatus:  map[string]string{"T1": "releasing"},
					DeltaTasks: map[string]notify.TaskFact{
						"T1": {ID: "T1", Project: "df", Request: "R1", SpecReviewID: "SR2", SHA: shaTask, Status: "waiting_owner", Title: "Release task", Feedback: "Ignored feedback"},
					},
					DeltaQuestions: map[string]notify.QuestionFact{
						"Q1": {ID: "Q1", Task: "T1", Project: "df", Kind: "release_confirm", Text: "HARDENED_RELEASE · confirm deploy?", SHA: shaQ, Status: "open"},
					},
				},
				wantKinds:   []string{notify.KindRedStop},
				wantStatus:  "open",
				wantSummary: "HARDENED_RELEASE · confirm deploy?",
				wantSHA:     shaQ,
				wantProject: "df",
			},
			{
				name: "red_stop_suppresses_waiting_owner",
				in: notify.TxInput{
					Seq:             13,
					AtMs:            1300,
					PrevTaskExisted: map[string]bool{"T1": true},
					PrevTaskStatus:  map[string]string{"T1": "running"},
					DeltaTasks: map[string]notify.TaskFact{
						"T1": {ID: "T1", Project: "df", Request: "R1", SpecReviewID: "SR2", SHA: shaTask, Status: "waiting_owner", Title: "Worker task"},
					},
					DeltaQuestions: map[string]notify.QuestionFact{
						"Q1": {ID: "Q1", Task: "T1", Project: "df", Kind: "red_stop", Text: "SCOPE_STRICT · out of bounds", SHA: "", Status: "open"},
					},
				},
				wantKinds:   []string{notify.KindRedStop},
				wantStatus:  "open",
				wantSummary: "SCOPE_STRICT · out of bounds",
				wantSHA:     shaTask,
				wantProject: "df",
			},
			{
				name: "non_competing_auth_question_allows_task_waiting_owner",
				in: notify.TxInput{
					Seq:             14,
					AtMs:            1400,
					PrevTaskExisted: map[string]bool{"T1": true},
					PrevTaskStatus:  map[string]string{"T1": "running"},
					DeltaTasks: map[string]notify.TaskFact{
						"T1": {ID: "T1", Project: "df", Request: "R1", SpecReviewID: "SR2", SHA: shaTask, Status: "waiting_owner", Title: "Auth fallback title", Feedback: ""},
					},
					DeltaQuestions: map[string]notify.QuestionFact{
						"Q1": {ID: "Q1", Task: "T1", Project: "df", Kind: "auth", Text: "Re-authenticate provider", SHA: shaTask, Status: "open"},
					},
				},
				wantKinds:   []string{notify.KindTaskWaitingOwner},
				wantStatus:  "waiting_owner",
				wantSummary: "Auth fallback title",
				wantSHA:     shaTask,
				wantProject: "df",
			},
			{
				name: "answered_red_stop_does_not_suppress_or_emit",
				in: notify.TxInput{
					Seq:             15,
					AtMs:            1500,
					PrevTaskExisted: map[string]bool{"T1": true},
					PrevTaskStatus:  map[string]string{"T1": "queued"},
					DeltaTasks: map[string]notify.TaskFact{
						"T1": {ID: "T1", Project: "df", Request: "R1", SHA: shaTask, Status: "waiting_owner", Title: "Title", Feedback: "Needs input"},
					},
					DeltaQuestions: map[string]notify.QuestionFact{
						"Q1": {ID: "Q1", Task: "T1", Project: "df", Kind: "red_stop", Text: "Old answered stop", SHA: shaQ, Status: "answered"},
					},
				},
				wantKinds:   []string{notify.KindTaskWaitingOwner},
				wantStatus:  "waiting_owner",
				wantSummary: "Needs input",
				wantSHA:     shaTask,
				wantProject: "df",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				got := notify.ProjectTx(tc.in, book.Sensitive)
				if len(got) != len(tc.wantKinds) {
					t.Fatalf("got %d events (%+v), want %d (%v)", len(got), got, len(tc.wantKinds), tc.wantKinds)
				}
				if got[0].Kind != tc.wantKinds[0] || got[0].Status != tc.wantStatus || got[0].Summary != tc.wantSummary || got[0].SHA != tc.wantSHA || got[0].Project != tc.wantProject {
					t.Fatalf("unexpected event: %+v", got[0])
				}
				if got[0].Request != "R1" || got[0].AtMs != tc.in.AtMs {
					t.Fatalf("unexpected request/at_ms: %+v", got[0])
				}
			})
		}
	})

	t.Run("orthogonal_non_competing_and_deterministic_ordering", func(t *testing.T) {
		secretVal := rand.Text()
		in := notify.TxInput{
			Seq:  20,
			AtMs: 2000,
			PrevTaskExisted: map[string]bool{
				"T2": true,
			},
			PrevTaskStatus: map[string]string{
				"T2": "running",
			},
			DeltaSpecReviews: map[string]notify.SpecReviewFact{
				"SR2": {ID: "SR2", CaseID: "case-b", Project: "beta", Round: 2, Status: "pass", Summary: ""},
				"SR1": {ID: "SR1", CaseID: "case-a", Project: "alpha", Round: 1, Status: "revise", Summary: "token=" + secretVal},
			},
			DeltaTasks: map[string]notify.TaskFact{
				"T3": {ID: "T3", Project: "alpha", Request: "R3", SHA: shaTask, Status: "done", Title: strings.Repeat("x", 200), FastTrack: true},
				"T2": {ID: "T2", Project: "alpha", Request: "R2", SHA: shaTask, Status: "waiting_owner", Title: "Wait task", FastTrack: true},
			},
			DeltaQuestions: map[string]notify.QuestionFact{
				"Q1": {ID: "Q1", Task: "T2", Project: "alpha", Kind: "red_stop", Text: "Stop T2", SHA: shaQ, Status: "open"},
			},
		}

		got := notify.ProjectTx(in, book.Sensitive)
		// Expected order by (project, kind_rank, entity_id):
		// alpha:
		//   0: spec_review_completed (rank 1, SR1) - redacted summary, cursor intact!
		//   1: fast_track_submitted  (rank 2, T3)  - truncated 180-rune summary (T2 already existed -> no fast_track!)
		//   2: task_done             (rank 3, T3)  - orthogonal with fast_track_submitted
		//   3: red_stop              (rank 6, T2)  - suppresses task_waiting_owner on T2
		// beta:
		//   4: spec_review_completed (rank 1, SR2) - empty summary fallback "case-b round 2 pass"
		wantOrder := []struct {
			cursor, project, kind, task, sr, summary string
		}{
			{"20:0", "alpha", notify.KindSpecReviewCompleted, "", "SR1", "[redacted]"},
			{"20:1", "alpha", notify.KindFastTrackSubmitted, "T3", "", strings.Repeat("x", 179) + "…"},
			{"20:2", "alpha", notify.KindTaskDone, "T3", "", strings.Repeat("x", 179) + "…"},
			{"20:3", "alpha", notify.KindRedStop, "T2", "", "Stop T2"},
			{"20:4", "beta", notify.KindSpecReviewCompleted, "", "SR2", "case-b round 2 pass"},
		}
		if len(got) != len(wantOrder) {
			t.Fatalf("got %d events (%+v), want %d", len(got), got, len(wantOrder))
		}
		for i, w := range wantOrder {
			e := got[i]
			if e.Cursor != w.cursor || e.Seq != 20 || e.Idx != i || e.Project != w.project || e.Kind != w.kind || e.Task != w.task || e.SpecReview != w.sr || e.Summary != w.summary {
				t.Fatalf("event[%d] mismatch:\ngot:  %+v\nwant: %+v", i, e, w)
			}
		}

		// Repeat 20 times to confirm zero map-iteration nondeterminism.
		for range 20 {
			again := notify.ProjectTx(in, book.Sensitive)
			if !reflect.DeepEqual(again, got) {
				t.Fatalf("nondeterministic projection:\nfirst: %+v\nagain: %+v", got, again)
			}
		}
	})
}

func TestBuildResponse64KiBCap(t *testing.T) {
	// 100 events with 180-rune 4-byte emoji summaries (~95 KiB total JSON > 65536).
	longEmoji := strings.Repeat("🔥", 180)
	events := make([]notify.Event, 100)
	for i := range events {
		events[i] = notify.Event{
			Cursor:     notify.Cursor{Seq: int64(i + 2), Idx: 0}.String(),
			Seq:        int64(i + 2),
			Idx:        0,
			AtMs:       10000 + int64(i),
			Kind:       notify.KindTaskDone,
			Project:    "darkfactory",
			Task:       "T" + strings.Repeat("0", 3) + string(rune('A'+(i%26))),
			Request:    "R1",
			SpecReview: "SR1",
			SHA:        strings.Repeat("f", 40),
			Status:     "done",
			Summary:    longEmoji,
		}
	}

	page1 := notify.BuildIncrementalResponse(notify.Cursor{Seq: 1, Idx: 0}, 101, events, false)
	raw1, err := json.Marshal(page1)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw1) > notify.MaxPayloadBytes {
		t.Fatalf("page1 exceeded 64 KiB: got %d bytes", len(raw1))
	}
	if len(page1.Events) == 0 || len(page1.Events) >= len(events) {
		t.Fatalf("expected clean partial split, got %d of %d events", len(page1.Events), len(events))
	}
	if !page1.HasMore {
		t.Fatal("truncated page1 must set has_more=true")
	}
	if page1.NextCursor != page1.Events[len(page1.Events)-1].Cursor {
		t.Fatalf("next_cursor=%q, want last event cursor %q", page1.NextCursor, page1.Events[len(page1.Events)-1].Cursor)
	}

	// Verify one additional event truly would have exceeded 64 KiB (maximal prefix).
	over := page1
	over.Events = events[:len(page1.Events)+1]
	over.NextCursor = over.Events[len(over.Events)-1].Cursor
	rawOver, _ := json.Marshal(over)
	if len(rawOver) <= notify.MaxPayloadBytes {
		t.Fatalf("expected %d events to exceed 64 KiB, got %d bytes", len(over.Events), len(rawOver))
	}

	// Verify bootstrap recent_events 64 KiB suffix cap keeps latest events.
	boot := notify.BuildBootstrapResponse(101, 1, events[:20])
	rawBoot, err := json.Marshal(boot)
	if err != nil {
		t.Fatal(err)
	}
	if len(rawBoot) > notify.MaxPayloadBytes {
		t.Fatalf("bootstrap exceeded 64 KiB: got %d bytes", len(rawBoot))
	}
	if boot.HasMore || len(boot.Events) != 0 || boot.NextCursor != "101:0" {
		t.Fatalf("unexpected bootstrap metadata: %+v", boot)
	}
}
