package main

import (
	"bytes"
	"context"
	"df3/internal/book"
	"df3/internal/fault"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func reserveLoopbackAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

func TestBridgeCLIFlagsFailClosed(t *testing.T) {
	dir := t.TempDir()
	tokPath := filepath.Join(dir, "token")
	if err := os.WriteFile(tokPath, []byte("cli_test_bearer_token_123456"), 0600); err != nil {
		t.Fatal(err)
	}
	badPerm := filepath.Join(dir, "world-token")
	if err := os.WriteFile(badPerm, []byte("cli_test_bearer_token_123456"), 0644); err != nil {
		t.Fatal(err)
	}
	missingBook := filepath.Join(dir, "missing.db")

	for _, tc := range []struct {
		args []string
		code string
	}{
		{[]string{"bridge"}, "BRIDGE_FLAGS"},
		{[]string{"bridge", "--book", missingBook}, "BRIDGE_FLAGS"},
		{[]string{"bridge", "--book", missingBook, "--token-file", tokPath, "--addr", "0.0.0.0:18741"}, "BRIDGE_ADDR"},
		{[]string{"bridge", "--book", missingBook, "--token-file", tokPath, "--addr", "localhost:18741"}, "BRIDGE_ADDR"},
		{[]string{"bridge", "--book", missingBook, "--token-file", badPerm}, "BRIDGE_TOKEN"},
		{[]string{"bridge", "--book", missingBook, "--token-file", tokPath}, "BRIDGE_BOOK"},
		{[]string{"status", "--book", missingBook, "--json", "--token-file", tokPath}, "CLI_MODE"},
	} {
		err := run(t.Context(), tc.args)
		detail := fault.Text(err, "DENIED")
		if err == nil || !strings.HasPrefix(detail, tc.code+" · ") || book.Sensitive(detail) {
			t.Errorf("args=%v: got %q, want prefix %q", tc.args, detail, tc.code+" · ")
		}
	}
	if _, err := os.Stat(missingBook); !os.IsNotExist(err) {
		t.Fatal("read-only bridge created missing Book")
	}
}

func TestBridgeCLILoopbackRoundTrip(t *testing.T) {
	root := t.TempDir()
	bookDir := filepath.Join(root, "private")
	if err := os.MkdirAll(bookDir, 0700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(bookDir, "book.db")
	b, err := book.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Change(1000, "seed", func(x *book.Tx) error {
		x.Put(book.Project{ID: "darkfactory", Name: "Darkfactory", Rank: 1, Slots: 2})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	b.Close()

	token := "cli_roundtrip_bearer_token_987654321"
	tokPath := filepath.Join(root, "bridge.token")
	if err := os.WriteFile(tokPath, []byte(token+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	addr := reserveLoopbackAddr(t)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"bridge", "--write", "--book", dbPath, "--addr", addr, "--token-file", tokPath})
	}()

	client := &http.Client{Timeout: 2 * time.Second}
	baseURL := "http://" + addr

	// Wait for listener ready via unauthorized probe (must return 401).
	deadline := time.Now().Add(3 * time.Second)
	var unauthCode int
	for time.Now().Before(deadline) {
		resp, err := client.Get(baseURL + "/api/factory-status")
		if err == nil {
			unauthCode = resp.StatusCode
			_ = resp.Body.Close()
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if unauthCode != http.StatusUnauthorized {
		cancel()
		t.Fatalf("expected 401 on unauthorized probe, got %d", unauthCode)
	}

	// Authorized status
	req, _ := http.NewRequest(http.MethodGet, baseURL+"/api/factory-status", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status got %d", resp.StatusCode)
	}

	// Authorized handoff
	payload := `{"target_topic":"darkfactory","kind":"idea","title":"CLI bridge proof","summary":"End-to-end check","body":"Verify verbatim R and W persistence.","owner_confirmed":true,"idempotency_key":"hf_00112233445566778899aabbccddeeff"}`
	postReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/hilbert-handoff", strings.NewReader(payload))
	postReq.Header.Set("Authorization", "Bearer "+token)
	postReq.Header.Set("Content-Type", "application/json")
	postResp, err := client.Do(postReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = postResp.Body.Close()
	if postResp.StatusCode != http.StatusCreated {
		t.Fatalf("handoff got %d, want 201", postResp.StatusCode)
	}

	// Stop bridge cleanly
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("bridge shutdown error: %v", err)
	}

	// Verify persisted in Book via df3 status --json
	var out bytes.Buffer
	if err := status(t.Context(), dbPath, &out); err != nil {
		t.Fatal(err)
	}
	var summary struct {
		Requests []struct {
			ID      string `json:"id"`
			Project string `json:"project"`
			Title   string `json:"title"`
		} `json:"requests"`
	}
	if err := json.Unmarshal(out.Bytes(), &summary); err != nil {
		t.Fatal(err)
	}
	if len(summary.Requests) != 1 || summary.Requests[0].Project != "darkfactory" || !strings.Contains(summary.Requests[0].Title, "CLI bridge proof") {
		t.Fatalf("unexpected persisted status: %s", fmt.Sprintf("%+v", summary.Requests))
	}
}
