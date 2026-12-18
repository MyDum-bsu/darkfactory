package telemetry

import (
	"crypto/rand"
	"df3/internal/book"
	"encoding/base64"
	"encoding/json"
	"math"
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
		"cloud-hub":    {Machine: "cloud-hub", Role: "hub", Free: 350, Total: 4096, At: at, Online: true},
		"cloud-brain":  {Machine: "cloud-brain", Role: "worker", Free: 2800, Total: 16000, At: at, Online: true},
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

func TestEvaluateMemGuardsRoleAwareNonWorkerHosts(t *testing.T) {
	at := int64(1797323085000)
	// Healthy production topology: 32 GiB worker with 1 active slot (need 3072 MiB),
	// 4 GiB control-plane hub at 46% free, and 1 GiB brain VM at 55% free -> ZERO alerts.
	healthy := map[string]*book.Sample{
		"cloud-worker": {Machine: "cloud-worker", Role: "worker", Free: 28272, Total: 32088, At: at, Online: true},
		"cloud-hub":    {Machine: "cloud-hub", Role: "hub", Free: 1817, Total: 3908, At: at, Online: true},
		"cloud-brain":  {Machine: "cloud-brain", Role: "brain", Free: 528, Total: 953, At: at, Online: true},
	}
	if got := EvaluateMemGuards(healthy, 1, 1536, 28272, at); len(got) != 0 {
		t.Fatalf("expected 0 alerts for healthy worker + hub + brain, got %+v", got)
	}

	// Genuine pressure on hub (warn at 650/3908 MiB) and brain (crit at 90/953 MiB) MUST still fire.
	pressured := map[string]*book.Sample{
		"cloud-worker": {Machine: "cloud-worker", Role: "worker", Free: 28000, Total: 32088, At: at, Online: true},
		"cloud-hub":    {Machine: "cloud-hub", Role: "hub", Free: 650, Total: 3908, At: at, Online: true},
		"cloud-brain":  {Machine: "cloud-brain", Role: "brain", Free: 90, Total: 953, At: at, Online: true},
	}
	got := EvaluateMemGuards(pressured, 2, 1536, 28000, at)
	if len(got) != 2 {
		t.Fatalf("expected 2 alerts (brain crit, hub warn), got %+v", got)
	}
	if got[0].Machine != "cloud-brain" || got[0].Severity != "crit" || got[0].SlotMiB != 0 {
		t.Fatalf("expected cloud-brain crit with SlotMiB=0, got %+v", got[0])
	}
	if got[1].Machine != "cloud-hub" || got[1].Severity != "warn" || got[1].SlotMiB != 0 {
		t.Fatalf("expected cloud-hub warn with SlotMiB=0, got %+v", got[1])
	}
}

func TestEvaluateMemGuardsFallbackAndOverflowSafety(t *testing.T) {
	at := int64(1797323085000)
	// Unlabeled local fallback samples on small control-plane hosts MUST NOT false-positive.
	fallbackSmall := map[string]*book.Sample{
		"local-brain": {Machine: "local-brain", Free: 528, Total: 953, At: at, Online: true},
		"local-hub":   {Machine: "local-hub", Free: 1817, Total: 3908, At: at, Online: true},
	}
	if got := EvaluateMemGuards(fallbackSmall, 2, 1536, 0, at); len(got) != 0 {
		t.Fatalf("expected 0 alerts for healthy unlabeled small hosts, got %+v", got)
	}
	if LocalHostRole(953) != "control" || LocalHostRole(3908) != "control" || LocalHostRole(32088) != "worker" {
		t.Fatalf("unexpected LocalHostRole classification")
	}

	// Extreme values MUST NOT overflow or panic.
	extreme := map[string]*book.Sample{
		"huge-worker":  {Machine: "huge-worker", Role: "worker", Free: math.MaxInt64 / 2, Total: math.MaxInt64, At: at, Online: true},
		"tight-worker": {Machine: "tight-worker", Role: "worker", Free: 500, Total: math.MaxInt64, At: at, Online: true},
	}
	got := EvaluateMemGuards(extreme, math.MaxInt, math.MaxInt, 0, at)
	if len(got) != 1 || got[0].Machine != "tight-worker" || got[0].Severity != "crit" || got[0].NeedMiB <= 0 {
		t.Fatalf("unexpected extreme-value mem guards: %+v", got)
	}
}

func writeTestKeyFile(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func assertMeterKeysErrorNoLeak(t *testing.T, err error, secrets ...string) {
	t.Helper()
	if err == nil {
		t.Fatal("expected METER_KEYS error, got nil")
	}
	msg := err.Error()
	if !strings.Contains(msg, "METER_KEYS") {
		t.Fatalf("expected METER_KEYS error code, got %q", msg)
	}
	for _, secret := range secrets {
		if secret != "" && strings.Contains(msg, secret) {
			t.Fatalf("error message leaked secret %q: %q", secret, msg)
		}
	}
}

func TestLoadKeysFileDFCompatAndConflicts(t *testing.T) {
	dir := t.TempDir()
	secA := rand.Text() + rand.Text()
	secB := rand.Text() + rand.Text()
	secC := rand.Text() + rand.Text()
	secD := rand.Text() + rand.Text()

	t.Run("canonical_only", func(t *testing.T) {
		p := writeTestKeyFile(t, dir, "canonical.env", "DF_MACHINE_KEYS='{\"box-a\":\""+secA+"\"}'\n")
		got, err := LoadKeysFile(p)
		if err != nil {
			t.Fatalf("LoadKeysFile canonical_only: %v", err)
		}
		if len(got) != 1 || got["box-a"] != secA {
			t.Fatalf("unexpected keys: %+v", got)
		}
	})

	t.Run("legacy_only", func(t *testing.T) {
		p := writeTestKeyFile(t, dir, "legacy.env", "DF3_MACHINE_KEYS='{\"box-a\":\""+secA+"\"}'\n")
		got, err := LoadKeysFile(p)
		if err != nil {
			t.Fatalf("LoadKeysFile legacy_only: %v", err)
		}
		if len(got) != 1 || got["box-a"] != secA {
			t.Fatalf("unexpected keys: %+v", got)
		}
	})

	t.Run("equal_pair", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\n" +
			"DF3_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\n"
		p := writeTestKeyFile(t, dir, "equal.env", body)
		got, err := LoadKeysFile(p)
		if err != nil {
			t.Fatalf("LoadKeysFile equal_pair: %v", err)
		}
		if len(got) != 1 || got["box-a"] != secA {
			t.Fatalf("unexpected keys: %+v", got)
		}
	})

	t.Run("disjoint_and_shared_merge", func(t *testing.T) {
		body := "export DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\",\"box-shared\":\"" + secC + "\"}'\n" +
			"DF3_MACHINE_KEYS='{\"box-b\":\"" + secB + "\",\"box-shared\":\"" + secC + "\"}'\n"
		p := writeTestKeyFile(t, dir, "disjoint.env", body)
		got, err := LoadKeysFile(p)
		if err != nil {
			t.Fatalf("LoadKeysFile disjoint_and_shared_merge: %v", err)
		}
		if len(got) != 3 || got["box-a"] != secA || got["box-b"] != secB || got["box-shared"] != secC {
			t.Fatalf("unexpected merged keys: %+v", got)
		}
	})

	t.Run("empty_canonical_falls_back_to_legacy", func(t *testing.T) {
		body := "DF_MACHINE_KEYS=\nDF3_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\n"
		p := writeTestKeyFile(t, dir, "empty-canonical.env", body)
		got, err := LoadKeysFile(p)
		if err != nil {
			t.Fatalf("LoadKeysFile empty_canonical: %v", err)
		}
		if len(got) != 1 || got["box-a"] != secA {
			t.Fatalf("unexpected keys: %+v", got)
		}
	})

	t.Run("equal_single_key_entries_not_added_as_machines", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\n" +
			"DF_MACHINE_KEY=" + secB + "\n" +
			"DF3_MACHINE_KEY=" + secB + "\n"
		p := writeTestKeyFile(t, dir, "combined-equal.env", body)
		got, err := LoadKeysFile(p)
		if err != nil {
			t.Fatalf("LoadKeysFile combined-equal: %v", err)
		}
		if len(got) != 1 || got["box-a"] != secA {
			t.Fatalf("unexpected keys: %+v", got)
		}
	})

	t.Run("divergent_per_machine_conflict", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\",\"box-shared\":\"" + secB + "\"}'\n" +
			"DF3_MACHINE_KEYS='{\"box-c\":\"" + secC + "\",\"box-shared\":\"" + secD + "\"}'\n"
		p := writeTestKeyFile(t, dir, "divergent-map.env", body)
		_, err := LoadKeysFile(p)
		assertMeterKeysErrorNoLeak(t, err, secA, secB, secC, secD)
	})

	t.Run("divergent_env_and_json_same_machine", func(t *testing.T) {
		body := "box-a=" + secA + "\nDF_MACHINE_KEYS='{\"box-a\":\"" + secB + "\"}'\n"
		p := writeTestKeyFile(t, dir, "divergent-env-json.env", body)
		_, err := LoadKeysFile(p)
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("divergent_duplicate_machine_line", func(t *testing.T) {
		body := "box-a=" + secA + "\nbox-a=" + secB + "\n"
		p := writeTestKeyFile(t, dir, "divergent-dup-line.env", body)
		_, err := LoadKeysFile(p)
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("divergent_duplicate_raw_json_key", func(t *testing.T) {
		body := `{"box-a":"` + secA + `","box-a":"` + secB + `"}`
		p := writeTestKeyFile(t, dir, "divergent-dup.json", body)
		_, err := LoadKeysFile(p)
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("divergent_single_key_entries", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\n" +
			"DF_MACHINE_KEY=" + secB + "\n" +
			"DF3_MACHINE_KEY=" + secC + "\n"
		p := writeTestKeyFile(t, dir, "divergent-single.env", body)
		_, err := LoadKeysFile(p)
		assertMeterKeysErrorNoLeak(t, err, secA, secB, secC)
	})

	t.Run("invalid_canonical_json_fails_closed", func(t *testing.T) {
		body := "DF_MACHINE_KEYS={broken-" + secA + "\nDF3_MACHINE_KEYS='{\"box-a\":\"" + secB + "\"}'\n"
		p := writeTestKeyFile(t, dir, "invalid-canonical.env", body)
		_, err := LoadKeysFile(p)
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})
}

func TestLoadMachineKeyDFCompatAndConflicts(t *testing.T) {
	dir := t.TempDir()
	secA := rand.Text() + rand.Text()
	secB := rand.Text() + rand.Text()
	secC := rand.Text() + rand.Text()

	t.Run("single_canonical_only", func(t *testing.T) {
		p := writeTestKeyFile(t, dir, "single-canonical.env", "export DF_MACHINE_KEY=\""+secA+"\"\n")
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey single_canonical_only: got=%q err=%v", got, err)
		}
	})

	t.Run("single_legacy_only", func(t *testing.T) {
		p := writeTestKeyFile(t, dir, "single-legacy.env", "DF3_MACHINE_KEY="+secA+"\n")
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey single_legacy_only: got=%q err=%v", got, err)
		}
	})

	t.Run("single_equal_pair", func(t *testing.T) {
		body := "DF_MACHINE_KEY=" + secA + "\nDF3_MACHINE_KEY=\"" + secA + "\"\n"
		p := writeTestKeyFile(t, dir, "single-equal.env", body)
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey single_equal_pair: got=%q err=%v", got, err)
		}
	})

	t.Run("single_empty_canonical_falls_back_to_legacy", func(t *testing.T) {
		body := "DF_MACHINE_KEY=\nDF3_MACHINE_KEY=" + secA + "\n"
		p := writeTestKeyFile(t, dir, "single-empty-canonical.env", body)
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey single_empty_canonical: got=%q err=%v", got, err)
		}
	})

	t.Run("single_divergent_pair", func(t *testing.T) {
		body := "DF_MACHINE_KEY=" + secA + "\nDF3_MACHINE_KEY=" + secB + "\n"
		p := writeTestKeyFile(t, dir, "single-divergent.env", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("single_short_divergent_with_valid_legacy", func(t *testing.T) {
		shortVal := rand.Text()[:12]
		body := "DF_MACHINE_KEY=" + shortVal + "\nDF3_MACHINE_KEY=" + secA + "\n"
		p := writeTestKeyFile(t, dir, "single-short-divergent.env", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, shortVal, secA)
	})

	t.Run("map_canonical_only", func(t *testing.T) {
		p := writeTestKeyFile(t, dir, "map-canonical.env", "DF_MACHINE_KEYS='{\"box-a\":\""+secA+"\"}'\n")
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey map_canonical_only: got=%q err=%v", got, err)
		}
	})

	t.Run("map_legacy_only", func(t *testing.T) {
		p := writeTestKeyFile(t, dir, "map-legacy.env", "DF3_MACHINE_KEYS='{\"box-a\":\""+secA+"\"}'\n")
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey map_legacy_only: got=%q err=%v", got, err)
		}
	})

	t.Run("map_equal_pair", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\nDF3_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\n"
		p := writeTestKeyFile(t, dir, "map-equal.env", body)
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey map_equal_pair: got=%q err=%v", got, err)
		}
	})

	t.Run("map_disjoint_merge", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\nDF3_MACHINE_KEYS='{\"box-b\":\"" + secB + "\"}'\n"
		p := writeTestKeyFile(t, dir, "map-disjoint.env", body)
		gotA, err := LoadMachineKey(p, "box-a")
		if err != nil || gotA != secA {
			t.Fatalf("LoadMachineKey map_disjoint box-a: got=%q err=%v", gotA, err)
		}
		gotB, err := LoadMachineKey(p, "box-b")
		if err != nil || gotB != secB {
			t.Fatalf("LoadMachineKey map_disjoint box-b: got=%q err=%v", gotB, err)
		}
	})

	t.Run("map_divergent_selected_machine", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\nDF3_MACHINE_KEYS='{\"box-a\":\"" + secB + "\"}'\n"
		p := writeTestKeyFile(t, dir, "map-divergent.env", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("map_divergent_other_machine_fails_closed", func(t *testing.T) {
		body := "DF_MACHINE_KEYS='{\"box-a\":\"" + secA + "\",\"box-b\":\"" + secB + "\"}'\n" +
			"DF3_MACHINE_KEYS='{\"box-b\":\"" + secC + "\"}'\n"
		p := writeTestKeyFile(t, dir, "map-divergent-other.env", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, secA, secB, secC)
	})

	t.Run("single_and_map_equal", func(t *testing.T) {
		body := "DF_MACHINE_KEY=" + secA + "\nDF3_MACHINE_KEYS='{\"box-a\":\"" + secA + "\"}'\n"
		p := writeTestKeyFile(t, dir, "single-map-equal.env", body)
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey single_and_map_equal: got=%q err=%v", got, err)
		}
	})

	t.Run("single_and_map_divergent", func(t *testing.T) {
		body := "DF_MACHINE_KEY=" + secA + "\nDF3_MACHINE_KEYS='{\"box-a\":\"" + secB + "\"}'\n"
		p := writeTestKeyFile(t, dir, "single-map-divergent.env", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("single_and_direct_divergent", func(t *testing.T) {
		body := "DF_MACHINE_KEY=" + secA + "\nbox-a=" + secB + "\n"
		p := writeTestKeyFile(t, dir, "single-direct-divergent.env", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("raw_json_duplicate_key_conflict", func(t *testing.T) {
		body := `{"box-a":"` + secA + `","box-a":"` + secB + `"}`
		p := writeTestKeyFile(t, dir, "raw-dup.json", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})

	t.Run("ignores_unrelated_env_vars", func(t *testing.T) {
		body := "DF_OWNER_KEY=" + secB + "\nDF_MACHINE_KEY=" + secA + "\n"
		p := writeTestKeyFile(t, dir, "unrelated.env", body)
		got, err := LoadMachineKey(p, "box-a")
		if err != nil || got != secA {
			t.Fatalf("LoadMachineKey ignores_unrelated_env_vars: got=%q err=%v", got, err)
		}
	})

	t.Run("invalid_json_in_map_fails_closed", func(t *testing.T) {
		body := "DF_MACHINE_KEYS=broken-" + secB + "\nDF3_MACHINE_KEY=" + secA + "\n"
		p := writeTestKeyFile(t, dir, "invalid-map.env", body)
		_, err := LoadMachineKey(p, "box-a")
		assertMeterKeysErrorNoLeak(t, err, secA, secB)
	})
}
