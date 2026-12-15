package main

import (
	"context"
	"crypto/rand"
	"df3/internal/book"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestServePublicOriginValidationAndWiring(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "private", "book.db")
	b, err := book.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	b.Close()

	t.Setenv("DF3_PUBLIC_ORIGIN", "")
	for _, bad := range []string{
		"http://worker.example.test:7313",
		"https://worker.example.test:7313/",
		"https://worker.example.test:7313/api",
		"https://user@worker.example.test:7313",
		"https://*.example.test:7313",
		"not-a-url",
	} {
		err := run(t.Context(), []string{"serve", "--book", dbPath, "--addr", "127.0.0.1:17313", "--public-origin", bad})
		if err == nil || !strings.Contains(err.Error(), "PUBLIC_ORIGIN") {
			t.Fatalf("expected PUBLIC_ORIGIN fault for --public-origin %q, got %v", bad, err)
		}
	}

	// Invalid DF3_PUBLIC_ORIGIN env var is also rejected fail-closed.
	t.Setenv("DF3_PUBLIC_ORIGIN", "http://insecure.example.test:7313")
	if err := run(t.Context(), []string{"serve", "--book", dbPath, "--addr", "127.0.0.1:17313"}); err == nil || !strings.Contains(err.Error(), "PUBLIC_ORIGIN") {
		t.Fatalf("expected PUBLIC_ORIGIN fault for invalid DF3_PUBLIC_ORIGIN env, got %v", err)
	}

	// Valid DF3_PUBLIC_ORIGIN env var is wired into df3 serve and accepts reverse-proxied Host + Origin.
	const publicHost = "worker.example.test:7313"
	const publicOrigin = "https://" + publicHost
	ownerKey := rand.Text() + rand.Text()
	t.Setenv("DF3_OWNER_KEY", ownerKey)
	t.Setenv("DF3_PUBLIC_ORIGIN", publicOrigin)
	t.Setenv("DF3_MACHINE_KEYS", "")
	t.Setenv("DF3_METER_KEYS_FILE", "")

	probeLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probeLn.Addr().String()
	probeLn.Close()

	serveCtx, serveCancel := context.WithCancel(t.Context())
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- run(serveCtx, []string{"serve", "--book", dbPath, "--addr", addr})
	}()
	defer func() {
		serveCancel()
		if err := <-serveErr; err != nil {
			t.Errorf("df3 serve exited with error: %v", err)
		}
	}()

	client := &http.Client{Timeout: 2 * time.Second}
	ready := false
	for range 50 {
		resp, err := client.Get("http://" + addr + "/healthz")
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	if !ready {
		t.Fatal("df3 serve did not become ready")
	}

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+addr+"/api/state?mode=live", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = publicHost
	req.Header.Set("Origin", publicOrigin)
	req.Header.Set("Authorization", "Bearer "+ownerKey)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("proxied GET /api/state?mode=live got %d, want 200", resp.StatusCode)
	}
}
