package telemetry

import (
	"df3/internal/book"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func syntheticJWT(exp int64) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	pay, _ := json.Marshal(map[string]any{"exp": exp, "sub": "opaque-subject-never-emitted"})
	return hdr + "." + base64.RawURLEncoding.EncodeToString(pay) + ".synthetic_sig_not_a_real_token"
}

func TestProbeAuthPathsRedactsSecretsAndDetectsExpiry(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	dir := t.TempDir()

	// 1. Codex expiring in 4h (crit), AGY healthy with 1h auto-refresh, Pi stale >96h (crit).
	codexPath := filepath.Join(dir, "codex-auth.json")
	codexSecret := "opaque-refresh-canary-value-99887766"
	codexBody, _ := json.Marshal(map[string]any{
		"tokens": map[string]any{
			"access_token":  syntheticJWT(now.Add(4 * time.Hour).Unix()),
			"refresh_token": codexSecret,
		},
	})
	if err := os.WriteFile(codexPath, codexBody, 0600); err != nil {
		t.Fatal(err)
	}

	agyPath := filepath.Join(dir, "agy-oauth")
	agyBody, _ := json.Marshal(map[string]any{
		"token": map[string]any{
			"access_token":  "opaque-agy-access-canary",
			"refresh_token": "opaque-agy-refresh-canary",
			"expiry":        now.Add(45 * time.Minute).Format(time.RFC3339Nano),
		},
	})
	if err := os.WriteFile(agyPath, agyBody, 0600); err != nil {
		t.Fatal(err)
	}

	piPath := filepath.Join(dir, "pi-auth.json")
	piBody, _ := json.Marshal(map[string]any{
		"openai": map[string]any{
			"type":    "oauth",
			"access":  syntheticJWT(now.Add(-120 * time.Hour).Unix()),
			"refresh": "opaque-pi-refresh-canary",
			"expires": now.Add(-120 * time.Hour).UnixMilli(),
		},
	})
	if err := os.WriteFile(piPath, piBody, 0600); err != nil {
		t.Fatal(err)
	}

	warnings := ProbeAuthPaths(AuthProbePaths{CodexAuth: codexPath, AgyAuth: agyPath, PiAuth: piPath}, now)
	if len(warnings) != 2 {
		t.Fatalf("expected 2 warnings (codex crit + pi-openai crit; healthy agy excluded), got %+v", warnings)
	}
	if warnings[0].Provider != "codex" || warnings[0].Severity != "crit" || warnings[0].Code != "AUTH_EXPIRING_SOON" {
		t.Fatalf("unexpected codex warning: %+v", warnings[0])
	}
	if warnings[1].Provider != "pi-openai" || warnings[1].Severity != "crit" || warnings[1].Code != "AUTH_STALE_REFRESH" {
		t.Fatalf("unexpected pi warning: %+v", warnings[1])
	}
	rawJSON, _ := json.Marshal(warnings)
	for _, secret := range []string{codexSecret, "opaque-agy-access-canary", "opaque-pi-refresh-canary", "synthetic_sig_not_a_real_token", "opaque-subject-never-emitted"} {
		if strings.Contains(string(rawJSON), secret) {
			t.Fatalf("auth warning leaked secret %q: %s", secret, rawJSON)
		}
	}

	// 2. Codex expiring in 30h -> warn; AGY missing refresh token and expired -> crit.
	codexWarnBody, _ := json.Marshal(map[string]any{
		"tokens": map[string]any{
			"access_token": syntheticJWT(now.Add(30 * time.Hour).Unix()),
		},
	})
	if err := os.WriteFile(codexPath, codexWarnBody, 0600); err != nil {
		t.Fatal(err)
	}
	agyExpiredBody, _ := json.Marshal(map[string]any{
		"token": map[string]any{
			"expiry": now.Add(-10 * time.Minute).Format(time.RFC3339),
		},
	})
	if err := os.WriteFile(agyPath, agyExpiredBody, 0600); err != nil {
		t.Fatal(err)
	}
	warnings2 := ProbeAuthPaths(AuthProbePaths{CodexAuth: codexPath, AgyAuth: agyPath}, now)
	if len(warnings2) != 2 {
		t.Fatalf("expected 2 warnings, got %+v", warnings2)
	}
	if warnings2[0].Provider != "agy" || warnings2[0].Severity != "crit" || warnings2[0].Code != "AUTH_EXPIRED" {
		t.Fatalf("expected agy crit first, got %+v", warnings2[0])
	}
	if warnings2[1].Provider != "codex" || warnings2[1].Severity != "warn" || warnings2[1].Code != "AUTH_EXPIRING_SOON" {
		t.Fatalf("expected codex warn second, got %+v", warnings2[1])
	}

	// 3. Healthy codex (>7d left) + healthy agy -> empty warnings slice.
	codexOKBody, _ := json.Marshal(map[string]any{
		"tokens": map[string]any{
			"access_token":  syntheticJWT(now.Add(7 * 24 * time.Hour).Unix()),
			"refresh_token": "ok",
		},
	})
	if err := os.WriteFile(codexPath, codexOKBody, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(agyPath, agyBody, 0600); err != nil {
		t.Fatal(err)
	}
	if okW := ProbeAuthPaths(AuthProbePaths{CodexAuth: codexPath, AgyAuth: agyPath}, now); len(okW) != 0 {
		t.Fatalf("expected 0 warnings for healthy auth, got %+v", okW)
	}
}

func TestEvaluateMemGuards(t *testing.T) {
	at := int64(1797312000000)
	hosts := map[string]*book.Sample{
		"cloud-worker": {Machine: "cloud-worker", Free: 24000, Total: 32000, At: at, Online: true},
		"cloud-hub":    {Machine: "cloud-hub", Free: 780, Total: 4096, At: at, Online: true},
		"cloud-brain":  {Machine: "cloud-brain", Free: 2800, Total: 16000, At: at, Online: true},
		"offline-box":  nil,
	}
	guards := EvaluateMemGuards(hosts, 0, 1536, 0, at)
	if len(guards) != 2 {
		t.Fatalf("expected 2 mem guards (hub crit, brain warn), got %+v", guards)
	}
	if guards[0].Machine != "cloud-hub" || guards[0].Severity != "crit" || guards[0].Code != "MEM_GUARD_CRIT" {
		t.Fatalf("expected cloud-hub crit first, got %+v", guards[0])
	}
	if guards[1].Machine != "cloud-brain" || guards[1].Severity != "warn" || guards[1].Code != "MEM_GUARD_WARN" {
		t.Fatalf("expected cloud-brain warn second, got %+v", guards[1])
	}
	if !strings.Contains(guards[0].Message, "mem-guard crit") {
		t.Fatalf("unexpected guard message: %q", guards[0].Message)
	}

	// Scheduler fallback when no host samples are online yet.
	fb := EvaluateMemGuards(nil, 1, 1536, 1200, at)
	if len(fb) != 1 || fb[0].Machine != "scheduler" || fb[0].Severity != "crit" {
		t.Fatalf("expected scheduler crit fallback, got %+v", fb)
	}
}
