package main

import (
	"context"
	"crypto/rand"
	"df3/internal/api"
	"df3/internal/book"
	"df3/internal/telemetry"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMeterKeysFilePermissionsAndFormats(t *testing.T) {
	dir := t.TempDir()
	secretA := rand.Text() + rand.Text()
	secretB := rand.Text() + rand.Text()

	jsonPath := filepath.Join(dir, "keys.json")
	if err := os.WriteFile(jsonPath, []byte(`{"cloud-worker":"`+secretA+`","cloud-hub":"`+secretB+`"}`), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := telemetry.LoadKeysFile(jsonPath); err == nil {
		t.Fatal("expected 0644 key file to be rejected")
	}
	if err := os.Chmod(jsonPath, 0600); err != nil {
		t.Fatal(err)
	}
	symPath := filepath.Join(dir, "keys-link.json")
	if err := os.Symlink(jsonPath, symPath); err != nil {
		t.Fatal(err)
	}
	if _, err := telemetry.LoadKeysFile(symPath); err == nil {
		t.Fatal("expected symlink key file to be rejected")
	}

	keys, err := telemetry.LoadKeysFile(jsonPath)
	if err != nil {
		t.Fatalf("LoadKeysFile JSON: %v", err)
	}
	if keys["cloud-worker"] != secretA || keys["cloud-hub"] != secretB {
		t.Fatalf("unexpected keys: %+v", keys)
	}
	got, err := telemetry.LoadMachineKey(jsonPath, "cloud-worker")
	if err != nil || got != secretA {
		t.Fatalf("LoadMachineKey JSON: got=%q err=%v", got, err)
	}

	envPath := filepath.Join(dir, "keys.env")
	if err := os.WriteFile(envPath, []byte("# comment\ncloud-worker="+secretA+"\ncloud-hub=\""+secretB+"\"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	envKeys, err := telemetry.LoadKeysFile(envPath)
	if err != nil || envKeys["cloud-worker"] != secretA || envKeys["cloud-hub"] != secretB {
		t.Fatalf("LoadKeysFile env: keys=%+v err=%v", envKeys, err)
	}
	rawPath := filepath.Join(dir, "worker.key")
	if err := os.WriteFile(rawPath, []byte(secretA+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := telemetry.LoadMachineKey(rawPath, "cloud-worker"); err != nil || got != secretA {
		t.Fatalf("LoadMachineKey raw: got=%q err=%v", got, err)
	}
}

func TestMeterOncePostsSignedSampleToLiveServe(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "private", "book.db")
	b, err := book.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	b.Close()

	ownerKey := rand.Text() + rand.Text()
	machineKey := rand.Text() + rand.Text()
	keysPath := filepath.Join(root, "meter-keys.json")
	if err := os.WriteFile(keysPath, []byte(`{"cloud-worker":"`+machineKey+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	spoolsDir := filepath.Join(root, "spools")
	if err := os.MkdirAll(filepath.Join(spoolsDir, "darkfactory"), 0700); err != nil {
		t.Fatal(err)
	}
	herdrFile := filepath.Join(root, "docs.json")
	if err := os.WriteFile(herdrFile, []byte(`{"spaces":[]}`), 0600); err != nil {
		t.Fatal(err)
	}

	// Reserve a free loopback port, then let `df3 serve --write --meter-keys-file` listen on it.
	probeLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probeLn.Addr().String()
	probeLn.Close()

	t.Setenv("DF3_OWNER_KEY", ownerKey)
	t.Setenv("DF3_MACHINE_KEYS", "")
	t.Setenv("DF3_METER_KEYS_FILE", "")

	serveCtx, serveCancel := context.WithCancel(t.Context())
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- run(serveCtx, []string{"serve", "--write", "--book", dbPath, "--addr", addr, "--meter-keys-file", keysPath})
	}()
	defer func() {
		serveCancel()
		if err := <-serveErr; err != nil {
			t.Errorf("df3 serve exited with error: %v", err)
		}
	}()

	// Wait for df3 serve to listen cleanly.
	client := &http.Client{Timeout: 2 * time.Second}
	ready := false
	for range 50 {
		resp, err := client.Get("http://" + addr + "/")
		if err == nil {
			resp.Body.Close()
			ready = true
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if !ready {
		t.Fatal("df3 serve did not become ready in time")
	}

	// Verify `df3 meter --help` succeeds.
	if err := run(t.Context(), []string{"meter", "--help"}); err != nil {
		t.Fatalf("df3 meter --help failed: %v", err)
	}

	// Run `df3 meter --once` posting a signed sample to `df3 serve`.
	if err := run(t.Context(), []string{
		"meter",
		"--once",
		"--url", "http://" + addr + "/api/sample",
		"--machine", "cloud-worker",
		"--role", "worker",
		"--key-file", keysPath,
		"--spools-dir", spoolsDir,
		"--herdr",
		"--herdr-registry", herdrFile,
	}); err != nil {
		t.Fatalf("df3 meter --once failed: %v", err)
	}

	// Verify the signed sample is immediately visible in GET /api/state?mode=live.
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+addr+"/api/state?mode=live", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+ownerKey)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/state?mode=live got %d, want 200", resp.StatusCode)
	}
	var snap api.Snapshot
	if err := json.NewDecoder(resp.Body).Decode(&snap); err != nil {
		t.Fatal(err)
	}
	host := snap.Hosts["cloud-worker"]
	if host == nil {
		t.Fatalf("expected cloud-worker sample in Hosts, got %+v", snap.Hosts)
	}
	if !host.Online || host.Role != "worker" || host.Total <= 0 || host.Free < 0 || host.Free > host.Total || host.Disk < 0 || host.Disk > 100 || host.Heartbeat <= 0 {
		t.Fatalf("unexpected sample values: %+v", host)
	}
}
