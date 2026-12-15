package bridge

import (
	"bytes"
	"crypto/sha256"
	"df3/internal/book"
	"df3/internal/telemetry"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testBearer = "bridge_test_token_0123456789abcdef_ABCDEF"

func openTestBook(t *testing.T) (*book.Book, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "bookdir")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "book.db")
	b, err := book.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	return b, path
}

func seedProjects(t *testing.T, b *book.Book) {
	t.Helper()
	err := b.Change(1000, "seed", func(x *book.Tx) error {
		x.Put(book.Project{ID: "autoresearcher", Name: "Autoresearcher", Channel: "ops/autoresearcher", Rank: 1, Slots: 2, Push: true})
		x.Put(book.Project{ID: "darkfactory", Name: "Darkfactory", Channel: "ops/darkfactory", Rank: 2, Slots: 1, Push: true})
		x.Put(book.Project{ID: "mo-grader", Name: "MO-Grader", Channel: "ops/mo-grader", Rank: 3, Slots: 1, Push: false})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func doReq(s Server, method, target, token string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, target, rdr)
	if s.Host != "" {
		req.Host = s.Host
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	return rec
}

func makeOperatorBody(t *testing.T, action string, params any, key string) []byte {
	t.Helper()
	paramsRaw, err := marshalNoEscape(params)
	if err != nil {
		t.Fatal(err)
	}
	canonical, err := marshalNoEscape(struct {
		Action         string          `json:"action"`
		Params         json.RawMessage `json:"params"`
		OwnerConfirmed bool            `json:"owner_confirmed"`
		IdempotencyKey string          `json:"idempotency_key"`
	}{
		Action:         action,
		Params:         paramsRaw,
		OwnerConfirmed: true,
		IdempotencyKey: key,
	})
	if err != nil {
		t.Fatal(err)
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(canonical))
	wire, err := marshalNoEscape(struct {
		Action         string          `json:"action"`
		Params         json.RawMessage `json:"params"`
		OwnerConfirmed bool            `json:"owner_confirmed"`
		IdempotencyKey string          `json:"idempotency_key"`
		PayloadSHA256  string          `json:"payload_sha256"`
	}{
		Action:         action,
		Params:         paramsRaw,
		OwnerConfirmed: true,
		IdempotencyKey: key,
		PayloadSHA256:  hash,
	})
	if err != nil {
		t.Fatal(err)
	}
	return wire
}

func TestValidateAddr(t *testing.T) {
	for _, good := range []string{"127.0.0.1:18741", "127.0.0.1:1", "127.0.0.1:65535", "[::1]:18741"} {
		if err := ValidateAddr(good); err != nil {
			t.Errorf("expected %q valid, got %v", good, err)
		}
	}
	for _, bad := range []string{
		"",
		"0.0.0.0:18741",
		"[::]:18741",
		"localhost:18741",
		"192.168.1.5:18741",
		"127.0.0.1:0",
		"127.0.0.1:65536",
		"127.0.0.1:018741",
		"127.0.0.1",
		"::1:18741",
	} {
		if err := ValidateAddr(bad); err == nil {
			t.Errorf("expected %q invalid", bad)
		}
	}
}

func TestLoadToken(t *testing.T) {
	dir := t.TempDir()
	good := filepath.Join(dir, "token")
	if err := os.WriteFile(good, []byte(testBearer+"\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	got, err := LoadToken(good)
	if err != nil || got != testBearer {
		t.Fatalf("LoadToken good = (%q, %v)", got, err)
	}

	// Missing
	if _, err := LoadToken(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("accepted missing token file")
	}
	// World-readable / group-readable
	badPerm := filepath.Join(dir, "world")
	if err := os.WriteFile(badPerm, []byte(testBearer), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadToken(badPerm); err == nil {
		t.Fatal("accepted 0644 token file")
	}
	if err := os.Chmod(badPerm, 0640); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadToken(badPerm); err == nil {
		t.Fatal("accepted 0640 token file")
	}
	// Symlink fails closed
	link := filepath.Join(dir, "symlink")
	if err := os.Symlink(good, link); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadToken(link); err == nil {
		t.Fatal("accepted symlink token file")
	}
	// Directory fails closed
	if _, err := LoadToken(dir); err == nil {
		t.Fatal("accepted directory token file")
	}
	// Empty & invalid chars & oversized
	for name, content := range map[string]string{
		"empty":     "",
		"newline":   "\n",
		"spaces":    "bad token with spaces",
		"oversized": strings.Repeat("a", MaxTokenFileBytes+1),
	} {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadToken(p); err == nil {
			t.Errorf("accepted invalid token %s", name)
		}
	}
}

func TestAuthAndHardening(t *testing.T) {
	b, path := openTestBook(t)
	seedProjects(t, b)
	s := Server{Book: b, Token: testBearer, Host: "127.0.0.1:18741", Write: true}

	// Unauthorized cases
	for _, tc := range []struct {
		name string
		hdrs map[string]string
		tok  string
	}{
		{"missing", nil, ""},
		{"wrong", nil, "wrong-token"},
		{"prefix_mismatch", map[string]string{"Authorization": "Basic " + testBearer}, ""},
	} {
		rec := doReq(s, http.MethodGet, "/api/factory-status", tc.tok, nil, tc.hdrs)
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s: got %d, want 401", tc.name, rec.Code)
		}
		if strings.Contains(rec.Body.String(), testBearer) {
			t.Fatalf("%s: response leaked bearer", tc.name)
		}
	}

	// Duplicate Authorization header
	req := httptest.NewRequest(http.MethodGet, "/api/factory-status", nil)
	req.Host = s.Host
	req.Header.Add("Authorization", "Bearer "+testBearer)
	req.Header.Add("Authorization", "Bearer "+testBearer)
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("duplicate auth header: got %d, want 401", rec.Code)
	}

	// Wrong Host / Origin header
	req = httptest.NewRequest(http.MethodGet, "/api/factory-status", nil)
	req.Host = "evil.example:18741"
	req.Header.Set("Authorization", "Bearer "+testBearer)
	rec = httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("wrong host: got %d, want 403", rec.Code)
	}
	rec = doReq(s, http.MethodGet, "/api/factory-status", testBearer, nil, map[string]string{"Origin": "https://evil.example"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("origin header: got %d, want 403", rec.Code)
	}

	// Wrong content-type, oversized body, duplicate keys, unknown fields
	rec = doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, []byte(`{}`), map[string]string{"Content-Type": "text/plain"})
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("wrong content-type: got %d, want 415", rec.Code)
	}
	oversized := bytes.Repeat([]byte("a"), MaxBodyBytes+10)
	rec = doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, oversized, nil)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body: got %d, want 413", rec.Code)
	}
	rec = doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, []byte(`{"title":"a","TITLE":"b"}`), nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("case-colliding keys: got %d, want 400", rec.Code)
	}
	rec = doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, []byte(`{"extra":true}`), nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown fields: got %d, want 400", rec.Code)
	}

	// Unknown route -> 404, wrong method -> 405
	if got := doReq(s, http.MethodGet, "/api/does-not-exist", testBearer, nil, nil).Code; got != http.StatusNotFound {
		t.Fatalf("unknown path: got %d, want 404", got)
	}
	if got := doReq(s, http.MethodPost, "/api/factory-status", testBearer, []byte(`{}`), nil).Code; got != http.StatusMethodNotAllowed {
		t.Fatalf("POST status: got %d, want 405", got)
	}
	if got := doReq(s, http.MethodGet, "/api/hilbert-handoff", testBearer, nil, nil).Code; got != http.StatusMethodNotAllowed {
		t.Fatalf("GET handoff: got %d, want 405", got)
	}

	// Read-only server allows GET status and blocks POST writes without mutating book.
	b.Close()
	ro := Server{ReadOnlyPath: path, Token: testBearer, Host: "127.0.0.1:18741", Write: false}
	rec = doReq(ro, http.MethodGet, "/api/factory-status", testBearer, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("read-only status: got %d body=%s", rec.Code, rec.Body.String())
	}
	if got := doReq(ro, http.MethodPost, "/api/hilbert-handoff", testBearer, []byte(`{}`), nil).Code; got != http.StatusForbidden {
		t.Fatalf("read-only handoff: got %d, want 403", got)
	}
	if got := doReq(ro, http.MethodPost, "/api/factory-operator-action", testBearer, []byte(`{}`), nil).Code; got != http.StatusForbidden {
		t.Fatalf("read-only operator: got %d, want 403", got)
	}
}

func TestStatusContractAnd4096ByteBound(t *testing.T) {
	b, _ := openTestBook(t)
	sha1 := strings.Repeat("a", 40)
	sha2 := strings.Repeat("b", 40)
	err := b.Change(2000, "populate", func(x *book.Tx) error {
		x.Put(book.Project{ID: "autoresearcher", Name: "Autoresearcher", Rank: 1, Slots: 2, Push: true})
		x.Put(book.Project{ID: "darkfactory", Name: "Darkfactory", Rank: 2, Slots: 1, Push: true})
		x.Put(book.Request{ID: "R1", Project: "autoresearcher", Title: "Add eval", Status: "active", Created: 2000})
		x.Put(book.Task{ID: "T01", Project: "autoresearcher", Request: "R1", Title: "Build scorer", Role: "worker", Status: "queued", Priority: 2})
		x.Put(book.Task{ID: "T02", Project: "darkfactory", Request: "R1", Title: "Release bridge", Role: "release", Status: "done", SHA: sha2, Release: "verified_in_book", Verified: sha2})
		x.Put(book.Task{ID: "T03", Project: "darkfactory", Request: "R1", Title: "Sensitive owner@example.com task", Role: "worker", Status: "waiting_owner", SHA: sha1})
		x.Put(book.Run{ID: "run-active", Task: "T01", Role: "worker", Provider: "codex", Family: "openai", Model: "gpt-6.3-astra", Status: "running", Start: 2000})
		x.Put(book.Run{ID: "run-w", Task: "T02", Role: "worker", Provider: "codex", Family: "openai", Model: "gpt-6.3-astra", Status: "ok", Verdict: "DONE", SHA: sha2, Start: 1000, End: 1100})
		x.Put(book.Run{ID: "run-l1", Task: "T02", Role: "check", Provider: "local", Model: "go", Status: "ok", Verdict: "DONE", SHA: sha2, Start: 1100, End: 1200})
		x.Put(book.Check{ID: "run-l1", Run: "run-l1", Path: "v3/go.mod", SHA: sha2, Passed: 1})
		x.Put(book.Run{ID: "run-c", Task: "T02", Role: "critic", Provider: "agy", Family: "google", Model: "gemini-4-neon", Status: "ok", Verdict: "APPROVE", SHA: sha2, Start: 1200, End: 1300})
		x.Put(book.Proof{ID: "P1", Task: "T02", Branch: "main", Main: sha1, Base: sha1, SHA: sha2, Worker: "run-w", L1: "run-l1", L2: "run-c", Hygiene: sha2, Merge: sha2, Push: sha2, CI: sha2, Deploy: sha2, Smoke: sha2, Files: 1, At: 1500})
		x.Put(book.Question{ID: "Q1", Project: "darkfactory", Task: "T03", Kind: "red_stop", Text: "Confirm scope", SHA: sha1, Status: "open", At: 2000})
		x.Put(book.Queue{ID: "Q-2000", At: 2000, Slots: 4, Free: 8192, Quota: map[string]int{"codex": 84, "agy": 62}})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	s := Server{Book: b, Token: testBearer, Write: true}
	rec := doReq(s, http.MethodGet, "/api/factory-status", testBearer, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status got %d: %s", rec.Code, rec.Body.String())
	}
	if rec.Body.Len() > MaxStatusBytes {
		t.Fatalf("status exceeded %d bytes: %d", MaxStatusBytes, rec.Body.Len())
	}
	if strings.Contains(rec.Body.String(), "owner@example.com") || strings.Contains(rec.Body.String(), testBearer) {
		t.Fatalf("status leaked sensitive content: %s", rec.Body.String())
	}
	var payload statusPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if !payload.OK || payload.Counts.Projects != 2 || payload.Counts.Queued != 1 || payload.Counts.OpenQuestions != 1 || payload.Counts.VerifiedReleases != 1 {
		t.Fatalf("unexpected counts: %+v", payload.Counts)
	}
	if len(payload.ActiveRuns) != 1 || payload.ActiveRuns[0].ID != "run-active" {
		t.Fatalf("unexpected active runs: %+v", payload.ActiveRuns)
	}
	if len(payload.RecentReleases) != 1 || payload.RecentReleases[0].SHA != "bbbbbbb" {
		t.Fatalf("unexpected releases: %+v", payload.RecentReleases)
	}
	if payload.Quota["codex"] != 84 || payload.Quota["agy"] != 62 {
		t.Fatalf("unexpected quota: %+v", payload.Quota)
	}

	// Filtered by project
	rec = doReq(s, http.MethodGet, "/api/factory-status?project=autoresearcher", testBearer, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("filtered status got %d", rec.Code)
	}
	var filtered statusPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &filtered); err != nil {
		t.Fatal(err)
	}
	if filtered.ProjectFilter != "autoresearcher" || filtered.Counts.Projects != 1 || filtered.Counts.OpenQuestions != 0 || filtered.Counts.VerifiedReleases != 0 {
		t.Fatalf("filter leaked another project: %+v", filtered)
	}
	// Invalid query params rejected
	if got := doReq(s, http.MethodGet, "/api/factory-status?project=../etc", testBearer, nil, nil).Code; got != http.StatusBadRequest {
		t.Fatalf("invalid project filter: got %d, want 400", got)
	}
	if got := doReq(s, http.MethodGet, "/api/factory-status?other=1", testBearer, nil, nil).Code; got != http.StatusBadRequest {
		t.Fatalf("unknown query param: got %d, want 400", got)
	}

	// Stress test: huge Book must still encode <= 4096 bytes valid JSON!
	bHuge, _ := openTestBook(t)
	err = bHuge.Change(3000, "huge", func(x *book.Tx) error {
		for i := range 40 {
			pid := fmt.Sprintf("project-number-%02d", i)
			x.Put(book.Project{ID: pid, Name: pid, Rank: i + 1, Slots: 2})
			for j := range 4 {
				tid := fmt.Sprintf("T%03d", i*4+j+1)
				x.Put(book.Task{
					ID:       tid,
					Project:  pid,
					Title:    strings.Repeat("long-task-description-", 5) + tid,
					Role:     "worker",
					Status:   "queued",
					Priority: 3,
				})
			}
			x.Put(book.Question{
				ID:      fmt.Sprintf("Q%02d", i+1),
				Project: pid,
				Task:    fmt.Sprintf("T%03d", i*4+1),
				Kind:    "red_stop",
				Text:    strings.Repeat("Need owner decision on scope ", 6),
				Status:  "open",
			})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sHuge := Server{Book: bHuge, Token: testBearer, Write: false}
	rec = doReq(sHuge, http.MethodGet, "/api/factory-status", testBearer, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("huge status got %d", rec.Code)
	}
	if rec.Body.Len() > MaxStatusBytes {
		t.Fatalf("huge status exceeded 4096 bytes: got %d", rec.Body.Len())
	}
	var huge statusPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &huge); err != nil || !huge.Truncated || huge.Counts.Projects != 40 || huge.Counts.Queued != 160 {
		t.Fatalf("huge status malformed: err=%v truncated=%v counts=%+v", err, huge.Truncated, huge.Counts)
	}
}

func TestHandoffVerbatimIdempotentAndRouting(t *testing.T) {
	b, _ := openTestBook(t)
	seedProjects(t, b)
	s := Server{Book: b, Token: testBearer, Write: true}

	key1 := "hf_0123456789abcdef0123456789abcdef"
	body := []byte(fmt.Sprintf(`{
		"target_topic": "#Autoresearcher",
		"kind": "spec_draft",
		"title": "Add benchmark harness",
		"summary": "Measure latency across 3 models",
		"body": "Run deterministic evaluation suite and record p95.",
		"source_refs": ["docs/eval.md"],
		"owner_confirmed": true,
		"idempotency_key": %q
	}`, key1))

	// First submission creates R + W
	rec := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, body, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("handoff got %d: %s", rec.Code, rec.Body.String())
	}
	var resp1 struct {
		OK         bool   `json:"ok"`
		Idempotent bool   `json:"idempotent"`
		RequestID  string `json:"request_id"`
		ProjectID  string `json:"project_id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp1); err != nil {
		t.Fatal(err)
	}
	if !resp1.OK || resp1.Idempotent || resp1.RequestID != "R1" || resp1.ProjectID != "autoresearcher" {
		t.Fatalf("unexpected handoff response: %+v", resp1)
	}
	st, err := b.View(0)
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Requests) != 1 || len(st.Words) != 1 {
		t.Fatalf("expected 1 request and 1 word, got %d requests %d words", len(st.Requests), len(st.Words))
	}
	if !strings.Contains(st.Words["W1"].Text, "Run deterministic evaluation suite") || !strings.Contains(st.Words["W1"].Text, "docs/eval.md") {
		t.Fatalf("word did not preserve verbatim intent: %q", st.Words["W1"].Text)
	}
	seqAfterCreate := st.Seq

	// Exact replay is idempotent and writes zero new Book events
	rec = doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, body, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("replay got %d: %s", rec.Code, rec.Body.String())
	}
	var resp2 struct {
		OK         bool   `json:"ok"`
		Idempotent bool   `json:"idempotent"`
		RequestID  string `json:"request_id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp2); err != nil || !resp2.Idempotent || resp2.RequestID != "R1" {
		t.Fatalf("unexpected replay response: %s", rec.Body.String())
	}
	st, _ = b.View(0)
	if st.Seq != seqAfterCreate || len(st.Requests) != 1 || len(st.Words) != 1 {
		t.Fatalf("replay mutated book: seq=%d (was %d) reqs=%d", st.Seq, seqAfterCreate, len(st.Requests))
	}

	// Same token + different body -> 409 Conflict
	tampered := bytes.ReplaceAll(body, []byte("Measure latency"), []byte("Altered summary"))
	if got := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, tampered, nil).Code; got != http.StatusConflict {
		t.Fatalf("conflicting replay got %d, want 409", got)
	}

	// Unknown project -> 422 (NOT 404!)
	unknownProj := []byte(`{"target_topic":"nonexistent","kind":"idea","title":"T","summary":"S","body":"B","owner_confirmed":true,"idempotency_key":"hf_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`)
	if got := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, unknownProj, nil).Code; got != http.StatusUnprocessableEntity {
		t.Fatalf("unknown project got %d, want 422", got)
	}

	// Sensitive content & unconfirmed rejected
	sensitive := []byte(`{"target_topic":"darkfactory","kind":"idea","title":"T","summary":"email owner@example.com","body":"B","owner_confirmed":true,"idempotency_key":"hf_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}`)
	if got := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, sensitive, nil).Code; got != http.StatusBadRequest {
		t.Fatalf("sensitive handoff got %d, want 400", got)
	}
	unconfirmed := []byte(`{"target_topic":"darkfactory","kind":"idea","title":"T","summary":"S","body":"B","owner_confirmed":false,"idempotency_key":"hf_cccccccccccccccccccccccccccccccc"}`)
	if got := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, unconfirmed, nil).Code; got != http.StatusBadRequest {
		t.Fatalf("unconfirmed handoff got %d, want 400", got)
	}

	// Concurrent identical handoffs under -race create exactly one request
	keyRace := "hf_dddddddddddddddddddddddddddddddd"
	raceBody := []byte(fmt.Sprintf(`{"target_topic":"MO-Grader","kind":"cto_brief","title":"Concurrent","summary":"Race test","body":"Idempotent under concurrency","owner_confirmed":true,"idempotency_key":%q}`, keyRace))
	var wg sync.WaitGroup
	codes := make(chan int, 8)
	for range 8 {
		wg.Go(func() {
			codes <- doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, raceBody, nil).Code
		})
	}
	wg.Wait()
	close(codes)
	createdCount := 0
	for code := range codes {
		if code == http.StatusCreated {
			createdCount++
		} else if code != http.StatusOK {
			t.Fatalf("unexpected concurrent status: %d", code)
		}
	}
	if createdCount != 1 {
		t.Fatalf("expected exactly 1 Created among concurrent replays, got %d", createdCount)
	}
	st, _ = b.View(0)
	if len(st.Requests) != 2 {
		t.Fatalf("expected 2 total requests, got %d", len(st.Requests))
	}
}

func TestOperatorActionsFullLifecycle(t *testing.T) {
	b, _ := openTestBook(t)
	seedProjects(t, b)
	sha := strings.Repeat("c", 40)
	err := b.Change(2000, "tasks", func(x *book.Tx) error {
		x.Put(book.Task{ID: "T01", Project: "autoresearcher", Title: "Queued work", Role: "worker", Status: "queued", Priority: 3, SHA: sha})
		x.Put(book.Task{ID: "T02", Project: "autoresearcher", Title: "Auth blocked", Role: "worker", Status: "queued", Priority: 3, SHA: sha})
		if err := x.Ask(x.Tasks["T02"], "auth", "QUOTA_EMPTY · Restore auth", false); err != nil {
			return err
		}
		x.Put(book.Task{ID: "T03", Project: "darkfactory", Title: "Red stop task", Role: "worker", Status: "queued", Priority: 3, SHA: sha})
		return x.Ask(x.Tasks["T03"], "red_stop", "Manual red stop", false)
	})
	if err != nil {
		t.Fatal(err)
	}

	s := Server{Book: b, Token: testBearer, Write: true}

	// 1. enqueue_draft
	enqKey := "fa_11111111111111111111111111111111"
	enqBody := makeOperatorBody(t, "enqueue_draft", enqueueDraftParams{
		RepoID:   "autoresearcher",
		Channel:  "ops/autoresearcher",
		Title:    "Draft eval task",
		Summary:  "Add deterministic scorer",
		Brief:    "Wire scorer into suite.",
		Priority: "high",
		Needs:    []string{"T01"},
	}, enqKey)
	rec := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, enqBody, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("enqueue_draft got %d: %s", rec.Code, rec.Body.String())
	}
	// Replay is idempotent
	rec = doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, enqBody, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("enqueue_draft replay got %d: %s", rec.Code, rec.Body.String())
	}
	st, _ := b.View(0)
	if len(st.Requests) != 1 || st.Requests["R1"].Priority != 2 {
		t.Fatalf("enqueue_draft request mismatch: %+v", st.Requests)
	}

	// 2. prioritize task
	prioKey := "fa_22222222222222222222222222222222"
	prioBody := makeOperatorBody(t, "prioritize", prioritizeParams{
		RepoID:   "autoresearcher",
		TaskID:   "T01",
		Priority: "high",
		Reason:   "Owner-marked urgent",
	}, prioKey)
	rec = doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, prioBody, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("prioritize got %d: %s", rec.Code, rec.Body.String())
	}
	st, _ = b.View(0)
	if st.Tasks["T01"].Priority != 2 || st.Signals["priority:T01"].Kind != "priority_override" {
		t.Fatalf("prioritize state mismatch: task=%+v sig=%+v", st.Tasks["T01"], st.Signals["priority:T01"])
	}

	// 3. pause_slot -> slots become 0, status reports paused=true
	pauseKey := "fa_33333333333333333333333333333333"
	pauseBody := makeOperatorBody(t, "pause_slot", pauseSlotParams{
		RepoID: "autoresearcher",
		Reason: "Owner review window",
	}, pauseKey)
	rec = doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, pauseBody, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("pause_slot got %d: %s", rec.Code, rec.Body.String())
	}
	st, _ = b.View(0)
	if st.Projects["autoresearcher"].Slots != 0 {
		t.Fatalf("expected paused slots=0, got %d", st.Projects["autoresearcher"].Slots)
	}
	statusRec := doReq(s, http.MethodGet, "/api/factory-status?project=autoresearcher", testBearer, nil, nil)
	var sp statusPayload
	_ = json.Unmarshal(statusRec.Body.Bytes(), &sp)
	if len(sp.Projects) != 1 || !sp.Projects[0].Paused {
		t.Fatalf("expected paused=true in status, got %+v", sp.Projects)
	}

	// 4. unblock_slot restores prev_slots=2 AND answers auth question on T02
	unblockKey := "fa_44444444444444444444444444444444"
	unblockBody := makeOperatorBody(t, "unblock_slot", unblockSlotParams{
		RepoID: "autoresearcher",
		TaskID: "T02",
		Reason: "Quota restored",
	}, unblockKey)
	rec = doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, unblockBody, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("unblock_slot got %d: %s", rec.Code, rec.Body.String())
	}
	st, _ = b.View(0)
	if st.Projects["autoresearcher"].Slots != 2 || st.Tasks["T02"].Status != "queued" || st.Questions["Q1"].Status != "answered" {
		t.Fatalf("unblock_slot state mismatch: slots=%d task=%+v q=%+v", st.Projects["autoresearcher"].Slots, st.Tasks["T02"], st.Questions["Q1"])
	}

	// 5. unblock_slot MUST NOT bypass open red_stop question on T03
	redKey := "fa_55555555555555555555555555555555"
	redBody := makeOperatorBody(t, "unblock_slot", unblockSlotParams{
		RepoID: "darkfactory",
		TaskID: "T03",
		Reason: "Try to bypass red stop",
	}, redKey)
	if got := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, redBody, nil).Code; got != http.StatusConflict {
		t.Fatalf("red_stop unblock got %d, want 409", got)
	}

	// 6. Tampered payload_sha256 rejected
	tamperedHash := bytes.ReplaceAll(prioBody, []byte(`"payload_sha256":"`), []byte(`"payload_sha256":"0000`))
	tamperedHash = bytes.Replace(tamperedHash, []byte(`"}`), []byte(`"}`), 1)
	if got := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, tamperedHash, nil).Code; got != http.StatusBadRequest {
		t.Fatalf("tampered hash got %d, want 400", got)
	}

	// 7. Forbidden red-stop text rejected even with valid hash
	forbidKey := "fa_66666666666666666666666666666666"
	forbidBody := makeOperatorBody(t, "pause_slot", pauseSlotParams{
		RepoID: "darkfactory",
		Reason: "Please run git push --force now",
	}, forbidKey)
	if got := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, forbidBody, nil).Code; got != http.StatusForbidden {
		t.Fatalf("forbidden operator text got %d, want 403", got)
	}

	// 8. Unknown repo returns 422 (NOT 404, which Hilbert interprets as missing endpoint!)
	unkKey := "fa_77777777777777777777777777777777"
	unkBody := makeOperatorBody(t, "pause_slot", pauseSlotParams{
		RepoID: "unknown-repo",
		Reason: "Pause unknown",
	}, unkKey)
	if got := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, unkBody, nil).Code; got != http.StatusUnprocessableEntity {
		t.Fatalf("unknown repo got %d, want 422", got)
	}
}

func TestBridgeProfileSelectionAndFailClosed(t *testing.T) {
	b, _ := openTestBook(t)
	seedProjects(t, b)
	s := Server{Book: b, Token: testBearer, Write: true}

	// Status exposes all 4 profiles.
	rec := doReq(s, http.MethodGet, "/api/factory-status", testBearer, nil, nil)
	if rec.Code != http.StatusOK || rec.Body.Len() > MaxStatusBytes {
		t.Fatalf("status got %d len=%d", rec.Code, rec.Body.Len())
	}
	var stPayload statusPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &stPayload); err != nil {
		t.Fatal(err)
	}
	if strings.Join(stPayload.Profiles, ",") != "quick,feature,hardened,research" {
		t.Fatalf("unexpected bridge profiles: %v", stPayload.Profiles)
	}

	// Handoff with explicit profile succeeds and stores profile in Book.
	for i, prof := range []string{"quick", "feature", "hardened", "research"} {
		key := fmt.Sprintf("hf_%032d", i+1)
		body := []byte(fmt.Sprintf(`{
			"target_topic": "darkfactory",
			"kind": "spec_draft",
			"title": "Profile %s",
			"summary": "Verify profile %s",
			"body": "Run under %s profile.",
			"profile": %q,
			"owner_confirmed": true,
			"idempotency_key": %q
		}`, prof, prof, prof, prof, key))
		r := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, body, nil)
		if r.Code != http.StatusCreated {
			t.Fatalf("profile %s handoff got %d: %s", prof, r.Code, r.Body.String())
		}
		var resp struct {
			OK        bool   `json:"ok"`
			RequestID string `json:"request_id"`
			Profile   string `json:"profile"`
		}
		if err := json.Unmarshal(r.Body.Bytes(), &resp); err != nil || !resp.OK || resp.Profile != prof {
			t.Fatalf("unexpected response for %s: %s", prof, r.Body.String())
		}
		st, _ := b.View(0)
		if st.Requests[resp.RequestID].Profile != prof {
			t.Fatalf("persisted profile=%q want %q", st.Requests[resp.RequestID].Profile, prof)
		}
	}

	// Invalid profile fails closed (400 invalid_profile) on both handoff and enqueue_draft.
	badHandoff := []byte(`{"target_topic":"darkfactory","kind":"idea","title":"Bad","summary":"Bad","body":"Bad","profile":"turbo","owner_confirmed":true,"idempotency_key":"hf_99999999999999999999999999999999"}`)
	if got := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, badHandoff, nil); got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "invalid_profile") {
		t.Fatalf("invalid handoff profile: code=%d body=%s", got.Code, got.Body.String())
	}

	enqKey := "fa_88888888888888888888888888888888"
	enqBody := makeOperatorBody(t, "enqueue_draft", enqueueDraftParams{
		RepoID:  "autoresearcher",
		Channel: "ops/autoresearcher",
		Title:   "Research sweep",
		Summary: "Long-horizon exploration",
		Brief:   "Run reproducible study.",
		Profile: "research",
	}, enqKey)
	rec = doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, enqBody, nil)
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), `"profile":"research"`) {
		t.Fatalf("enqueue_draft research got %d body=%s", rec.Code, rec.Body.String())
	}

	badEnq := makeOperatorBody(t, "enqueue_draft", enqueueDraftParams{
		RepoID:  "autoresearcher",
		Channel: "ops/autoresearcher",
		Title:   "Bad",
		Summary: "Bad",
		Brief:   "Bad",
		Profile: "invalid",
	}, "fa_99999999999999999999999999999999")
	if got := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, badEnq, nil); got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "invalid_profile") {
		t.Fatalf("invalid enqueue_draft profile: code=%d body=%s", got.Code, got.Body.String())
	}
}

func TestBridgeOmittedProfileResolvesProjectDefault(t *testing.T) {
	b, _ := openTestBook(t)
	if err := b.Change(1, "seed_defaults", func(x *book.Tx) error {
		x.Put(book.Project{ID: "hilbert-agent", Name: "Hilbert", Channel: "ops/hilbert", DefaultProfile: book.ProfileHardened, Rank: 1, Slots: 2})
		x.Put(book.Project{ID: "personal-intel", Name: "Personal Intel", Channel: "ops/personal-intel", DefaultProfile: book.ProfileHardened, Rank: 2, Slots: 1})
		x.Put(book.Project{ID: "legacy-project", Name: "Legacy", Channel: "ops/legacy", Rank: 3, Slots: 1})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	s := Server{Book: b, Token: testBearer, Write: true}

	// 1. POST /api/hilbert-handoff with omitted profile resolves to hardened for hilbert-agent & personal-intel, feature for legacy.
	for i, tc := range []struct{ topic, want string }{
		{"hilbert-agent", book.ProfileHardened},
		{"personal-intel", book.ProfileHardened},
		{"legacy-project", book.ProfileFeature},
	} {
		key := fmt.Sprintf("hf_%032x", 0xdef000+i+1)
		body := []byte(fmt.Sprintf(`{
			"target_topic": %q,
			"kind": "spec_draft",
			"title": "Default profile handoff %s",
			"summary": "Verify default profile",
			"body": "Omitted profile must inherit project DefaultProfile.",
			"owner_confirmed": true,
			"idempotency_key": %q
		}`, tc.topic, tc.topic, key))
		rec := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, body, nil)
		if rec.Code != http.StatusCreated {
			t.Fatalf("handoff %s got %d: %s", tc.topic, rec.Code, rec.Body.String())
		}
		var resp struct {
			OK        bool   `json:"ok"`
			RequestID string `json:"request_id"`
			Profile   string `json:"profile"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || !resp.OK || resp.Profile != tc.want {
			t.Fatalf("handoff %s resp=%s want profile=%q", tc.topic, rec.Body.String(), tc.want)
		}
		st, _ := b.View(0)
		if st.Requests[resp.RequestID].Profile != tc.want {
			t.Fatalf("handoff %s persisted profile=%q want %q", tc.topic, st.Requests[resp.RequestID].Profile, tc.want)
		}
		// Idempotent replay must also return resolved profile.
		replay := doReq(s, http.MethodPost, "/api/hilbert-handoff", testBearer, body, nil)
		if replay.Code != http.StatusOK || !strings.Contains(replay.Body.String(), fmt.Sprintf(`"profile":%q`, tc.want)) {
			t.Fatalf("handoff %s replay code=%d body=%s", tc.topic, replay.Code, replay.Body.String())
		}
	}

	// 2. POST /api/factory-operator-action enqueue_draft with omitted profile resolves to hardened for hilbert-agent & personal-intel.
	for i, tc := range []struct{ repo, ch, want string }{
		{"hilbert-agent", "ops/hilbert", book.ProfileHardened},
		{"personal-intel", "ops/personal-intel", book.ProfileHardened},
		{"legacy-project", "ops/legacy", book.ProfileFeature},
	} {
		key := fmt.Sprintf("fa_%032x", 0xdef000+i+1)
		body := makeOperatorBody(t, "enqueue_draft", enqueueDraftParams{
			RepoID:  tc.repo,
			Channel: tc.ch,
			Title:   "Default enqueue " + tc.repo,
			Summary: "Check default profile",
			Brief:   "Omitted profile inherits project default.",
		}, key)
		rec := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, body, nil)
		if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), fmt.Sprintf(`"profile":%q`, tc.want)) {
			t.Fatalf("enqueue_draft %s code=%d body=%s want profile=%q", tc.repo, rec.Code, rec.Body.String(), tc.want)
		}
		var resp struct {
			RequestID string `json:"request_id"`
			Profile   string `json:"profile"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		st, _ := b.View(0)
		if st.Requests[resp.RequestID].Profile != tc.want {
			t.Fatalf("enqueue_draft %s persisted profile=%q want %q", tc.repo, st.Requests[resp.RequestID].Profile, tc.want)
		}
		// Idempotent replay preserves resolved profile.
		replay := doReq(s, http.MethodPost, "/api/factory-operator-action", testBearer, body, nil)
		if replay.Code != http.StatusOK || !strings.Contains(replay.Body.String(), fmt.Sprintf(`"profile":%q`, tc.want)) {
			t.Fatalf("enqueue_draft %s replay code=%d body=%s", tc.repo, replay.Code, replay.Body.String())
		}
	}
}

func TestBridgeForwardsAuthWarningsAndMemGuardsWithinBudget(t *testing.T) {
	b, _ := openTestBook(t)
	seedProjects(t, b)
	fixedNow := time.Date(2026, 12, 15, 6, 0, 0, 0, time.UTC)
	if err := b.Change(fixedNow.UnixMilli()-1000, "sample", func(x *book.Tx) error {
		x.Put(book.Sample{
			ID: "cloud-worker:1", Machine: "cloud-worker", Role: "worker",
			At: fixedNow.UnixMilli() - 1000, Heartbeat: fixedNow.UnixMilli() - 1000,
			Online: true, Free: 1100, Total: 32000, CPU: 60, Disk: 35, Runs: map[string]book.Usage{},
		})
		x.Put(book.Queue{ID: "q1", At: fixedNow.UnixMilli() - 1000, Slots: 4, Free: 1100, SlotMiB: 1536})
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	s := Server{
		Book:  b,
		Token: testBearer,
		Host:  "127.0.0.1:18741",
		Write: true,
		Now:   func() time.Time { return fixedNow },
		AuthProbe: func(now time.Time) []telemetry.AuthWarning {
			return []telemetry.AuthWarning{
				{
					Provider:   "codex",
					Severity:   "crit",
					Code:       "AUTH_EXPIRING_SOON",
					ExpiresAt:  now.Add(3 * time.Hour).UnixMilli(),
					RemainingS: 3 * 3600,
					HasRefresh: true,
					CheckedAt:  now.UnixMilli(),
					Message:    "Доступ Codex истекает через 3 ч",
				},
			}
		},
	}

	rec := doReq(s, http.MethodGet, "/api/factory-status", testBearer, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/factory-status got %d: %s", rec.Code, rec.Body.String())
	}
	if len(rec.Body.Bytes()) > MaxStatusBytes {
		t.Fatalf("factory-status exceeded %d bytes: %d", MaxStatusBytes, len(rec.Body.Bytes()))
	}
	if strings.Contains(rec.Body.String(), testBearer) {
		t.Fatal("factory-status leaked bearer token")
	}
	var payload struct {
		OK           bool                    `json:"ok"`
		AuthWarnings []telemetry.AuthWarning `json:"auth_warnings"`
		MemGuards    []telemetry.MemGuard    `json:"mem_guards"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode bridge status: %v", err)
	}
	if !payload.OK || len(payload.AuthWarnings) != 1 || payload.AuthWarnings[0].Provider != "codex" || payload.AuthWarnings[0].Severity != "crit" {
		t.Fatalf("bridge missing auth_warnings: %+v", payload)
	}
	if len(payload.MemGuards) != 1 || payload.MemGuards[0].Machine != "cloud-worker" || payload.MemGuards[0].Severity != "crit" {
		t.Fatalf("bridge missing mem_guards: %+v", payload)
	}
}
