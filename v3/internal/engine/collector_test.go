package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"df3/internal/specreview"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

var (
	devinSweSeat  = runtime.Seat{Provider: "devin", Family: "devin", Model: "swe-2.1"}
	devinOpusSeat = runtime.Seat{Provider: "devin", Family: "anthropic", Model: "claude-opus-5.5"}
	agyNeonSeat   = runtime.Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	agyOpusSeat   = runtime.Seat{Provider: "agy", Family: "anthropic", Model: "claude-opus-5.5"}
	codexAstra    = runtime.Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}
	piAstraSeat   = runtime.Seat{Provider: "pi", Family: "openai", Model: "gpt-6.3-astra"}
	piZenDeepSeek = runtime.Seat{Provider: "pi", Family: "deepseek", Model: "deepseek-v4.1-flash-free"}
)

func openCollectorTestBook(t *testing.T, dir string) *book.Book {
	t.Helper()
	b, err := book.Open(filepath.Join(dir, "private", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.Close)
	return b
}

func writeFakeBinary(t *testing.T, dir, name, script string, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(script), mode); err != nil {
		t.Fatal(err)
	}
	return p
}

func writeDevinCreds(t *testing.T, home, body string, mode os.FileMode) string {
	t.Helper()
	credsDir := filepath.Join(home, ".local", "share", "devin")
	if err := os.MkdirAll(credsDir, 0700); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(credsDir, "credentials.toml")
	if err := os.WriteFile(p, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestDevinFallbackSweOnlyAndNoOpusInheritance(t *testing.T) {
	t.Run("credentials_file_regular_0600", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		homeDir := filepath.Join(root, "home")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		// Exit 1 on auth status to prove 0600 credentials.toml alone suffices when devin binary exists.
		writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
		writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0600)
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		seats := []runtime.Seat{devinSweSeat, devinOpusSeat}
		c := Collector{Book: b, Seats: seats}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}

		s, err := b.View(0)
		if err != nil {
			t.Fatal(err)
		}
		if got := s.Signals["probe:devin"].Ref; got != "observed" {
			t.Fatalf("probe:devin = %q, want observed", got)
		}
		if got := s.Signals["subscription:"+key(devinSweSeat)].Ref; got != "100" {
			t.Fatalf("subscription swe-2.1 = %q, want 100", got)
		}
		if _, exists := s.Signals["subscription:"+key(devinOpusSeat)]; exists {
			t.Fatalf("paid opus seat unexpectedly received subscription signal: %+v", s.Signals["subscription:"+key(devinOpusSeat)])
		}

		eng := Engine{B: b, Policy: Policy{Seats: seats}}
		q := eng.quota()
		if q[key(devinSweSeat)] != 100 {
			t.Fatalf("quota swe-2.1 = %d, want 100 (map=%v)", q[key(devinSweSeat)], q)
		}
		if _, exists := q[key(devinOpusSeat)]; exists {
			t.Fatalf("paid opus seat unexpectedly received quota: %v", q)
		}
	})

	t.Run("credentials_symlink_to_0600_isolated_cli_home", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		hostDir := filepath.Join(root, "host")
		homeDir := filepath.Join(root, "cli-home")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(hostDir, 0700); err != nil {
			t.Fatal(err)
		}
		writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
		target := filepath.Join(hostDir, "credentials.toml")
		if err := os.WriteFile(target, []byte("profile = \"isolated\"\n"), 0600); err != nil {
			t.Fatal(err)
		}
		credsDir := filepath.Join(homeDir, ".local", "share", "devin")
		if err := os.MkdirAll(credsDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(credsDir, "credentials.toml")); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		c := Collector{Book: b, Seats: []runtime.Seat{devinSweSeat, devinOpusSeat}}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		s, err := b.View(0)
		if err != nil {
			t.Fatal(err)
		}
		if s.Signals["probe:devin"].Ref != "observed" || s.Signals["subscription:"+key(devinSweSeat)].Ref != "100" {
			t.Fatalf("symlinked 0600 credentials failed: probe=%q swe=%q", s.Signals["probe:devin"].Ref, s.Signals["subscription:"+key(devinSweSeat)].Ref)
		}
		if _, exists := s.Signals["subscription:"+key(devinOpusSeat)]; exists {
			t.Fatalf("paid opus seat unexpectedly granted via symlink fallback")
		}
	})

	t.Run("auth_status_exits_zero_without_credentials_file", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		homeDir := filepath.Join(root, "home")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(homeDir, 0700); err != nil {
			t.Fatal(err)
		}
		writeFakeBinary(t, binDir, "devin", "#!/bin/sh\n[ \"$1\" = \"auth\" ] && [ \"$2\" = \"status\" ]\n", 0700)
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		c := Collector{Book: b, Seats: []runtime.Seat{devinSweSeat, devinOpusSeat}}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		s, err := b.View(0)
		if err != nil {
			t.Fatal(err)
		}
		if s.Signals["probe:devin"].Ref != "observed" || s.Signals["subscription:"+key(devinSweSeat)].Ref != "100" {
			t.Fatalf("auth status fallback failed: probe=%q swe=%q", s.Signals["probe:devin"].Ref, s.Signals["subscription:"+key(devinSweSeat)].Ref)
		}
		if _, exists := s.Signals["subscription:"+key(devinOpusSeat)]; exists {
			t.Fatalf("paid opus seat unexpectedly granted via auth status fallback")
		}
	})

	t.Run("opus_only_seat_not_auto_granted", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		homeDir := filepath.Join(root, "home")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 0\n", 0700)
		writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0600)
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		c := Collector{Book: b, Seats: []runtime.Seat{devinOpusSeat}}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		s, err := b.View(0)
		if err != nil {
			t.Fatal(err)
		}
		if got := s.Signals["probe:devin"].Ref; got != "QUOTA_UNAVAILABLE" {
			t.Fatalf("probe:devin = %q, want QUOTA_UNAVAILABLE", got)
		}
		if _, exists := s.Signals["subscription:"+key(devinOpusSeat)]; exists {
			t.Fatalf("paid opus seat unexpectedly auto-granted")
		}
	})
}

func TestDevinFallbackNegativeFailClosed(t *testing.T) {
	cases := []struct {
		name  string
		setup func(t *testing.T, binDir, homeDir string)
	}{
		{
			name: "missing_binary",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0600)
			},
		},
		{
			name: "non_executable_binary",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 0\n", 0600)
				writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0600)
			},
		},
		{
			name: "missing_creds_and_unauthenticated",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
			},
		},
		{
			name: "empty_creds",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
				writeDevinCreds(t, homeDir, "", 0600)
			},
		},
		{
			name: "world_readable_creds",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
				writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0644)
			},
		},
		{
			name: "group_readable_creds",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
				writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0640)
			},
		},
		{
			name: "directory_creds",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
				if err := os.MkdirAll(filepath.Join(homeDir, ".local", "share", "devin", "credentials.toml"), 0700); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "symlink_to_world_readable_creds",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
				target := filepath.Join(homeDir, "bad-creds.toml")
				if err := os.WriteFile(target, []byte("profile = \"bad\"\n"), 0644); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(target, 0644); err != nil {
					t.Fatal(err)
				}
				credsDir := filepath.Join(homeDir, ".local", "share", "devin")
				if err := os.MkdirAll(credsDir, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target, filepath.Join(credsDir, "credentials.toml")); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "dangling_symlink_creds",
			setup: func(t *testing.T, binDir, homeDir string) {
				writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
				credsDir := filepath.Join(homeDir, ".local", "share", "devin")
				if err := os.MkdirAll(credsDir, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(homeDir, "missing.toml"), filepath.Join(credsDir, "credentials.toml")); err != nil {
					t.Fatal(err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			binDir := filepath.Join(root, "bin")
			homeDir := filepath.Join(root, "home")
			if err := os.MkdirAll(binDir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(homeDir, 0700); err != nil {
				t.Fatal(err)
			}
			tc.setup(t, binDir, homeDir)
			t.Setenv("PATH", binDir)
			t.Setenv("HOME", homeDir)

			b := openCollectorTestBook(t, root)
			c := Collector{Book: b, Seats: []runtime.Seat{devinSweSeat, devinOpusSeat}}
			if err := c.Refresh(t.Context()); err != nil {
				t.Fatal(err)
			}
			s, err := b.View(0)
			if err != nil {
				t.Fatal(err)
			}
			if got := s.Signals["probe:devin"].Ref; got != "QUOTA_UNAVAILABLE" {
				t.Fatalf("probe:devin = %q, want QUOTA_UNAVAILABLE", got)
			}
			if _, ok := s.Signals["subscription:"+key(devinSweSeat)]; ok {
				t.Fatalf("swe-2.1 unexpectedly received subscription signal")
			}
			if _, ok := s.Signals["subscription:"+key(devinOpusSeat)]; ok {
				t.Fatalf("opus unexpectedly received subscription signal")
			}
		})
	}
}

func TestDevinExplicitPerSeatUsageAndNoTopLevelBroadcast(t *testing.T) {
	t.Run("devin_usage_json_per_seat_including_opus", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		homeDir := filepath.Join(root, "home")
		stateDir := filepath.Join(homeDir, ".local", "state", "darkfactory")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(stateDir, 0700); err != nil {
			t.Fatal(err)
		}
		payload := fmt.Sprintf(`{"at":%d,"remaining":{"devin/swe-2.1":72,"devin/claude-opus-5.5":35}}`, time.Now().UnixMilli())
		if err := os.WriteFile(filepath.Join(stateDir, "devin-usage.json"), []byte(payload), 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		seats := []runtime.Seat{devinSweSeat, devinOpusSeat}
		c := Collector{Book: b, Seats: seats}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		eng := Engine{B: b, Policy: Policy{Seats: seats}}
		q := eng.quota()
		if q[key(devinSweSeat)] != 72 || q[key(devinOpusSeat)] != 35 {
			t.Fatalf("got quota %v, want swe=72 opus=35", q)
		}
	})

	t.Run("devin_usage_json_top_level_percent_never_broadcast_to_opus", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		homeDir := filepath.Join(root, "home")
		stateDir := filepath.Join(homeDir, ".local", "state", "darkfactory")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(stateDir, 0700); err != nil {
			t.Fatal(err)
		}
		payload := fmt.Sprintf(`{"at":%d,"percent":90}`, time.Now().UnixMilli())
		if err := os.WriteFile(filepath.Join(stateDir, "devin-usage.json"), []byte(payload), 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		seats := []runtime.Seat{devinSweSeat, devinOpusSeat}
		c := Collector{Book: b, Seats: seats}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		eng := Engine{B: b, Policy: Policy{Seats: seats}}
		q := eng.quota()
		if q[key(devinSweSeat)] != 90 {
			t.Fatalf("swe-2.1 = %d, want 90", q[key(devinSweSeat)])
		}
		if _, exists := q[key(devinOpusSeat)]; exists {
			t.Fatalf("top-level percent leaked to paid opus seat: %v", q)
		}
	})

	t.Run("devin_usage_cli_per_seat_and_headers", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		homeDir := filepath.Join(root, "home")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(homeDir, 0700); err != nil {
			t.Fatal(err)
		}
		now := time.Now().UnixMilli()
		script := fmt.Sprintf("#!/bin/sh\nprintf '{\"at\":%d,\"remaining\":{\"devin/swe-2.1\":84},\"headers\":{\"devin/claude-opus-5.5\":{\"x-remaining-7d-percent\":\"63\"}}}'\n", now)
		writeFakeBinary(t, binDir, "devin-usage", script, 0700)
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		seats := []runtime.Seat{devinSweSeat, devinOpusSeat}
		c := Collector{Book: b, Seats: seats}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		eng := Engine{B: b, Policy: Policy{Seats: seats}}
		q := eng.quota()
		if q[key(devinSweSeat)] != 84 || q[key(devinOpusSeat)] != 63 {
			t.Fatalf("got quota %v, want swe=84 opus=63", q)
		}
	})

	t.Run("operator_subscription_signal_preserved_for_opus", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		homeDir := filepath.Join(root, "home")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
		writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0600)
		t.Setenv("PATH", binDir)
		t.Setenv("HOME", homeDir)

		b := openCollectorTestBook(t, root)
		if err := b.Change(0, "operator_budget", func(x *book.Tx) error {
			x.Put(book.Signal{ID: "subscription:" + key(devinOpusSeat), Kind: "subscription", At: x.At, Ref: "40"})
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		seats := []runtime.Seat{devinSweSeat, devinOpusSeat}
		c := Collector{Book: b, Seats: seats}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		eng := Engine{B: b, Policy: Policy{Seats: seats}}
		q := eng.quota()
		if q[key(devinSweSeat)] != 100 || q[key(devinOpusSeat)] != 40 {
			t.Fatalf("got quota %v, want swe=100 opus=40", q)
		}
	})
}

func TestDevinLimitCooldownRespected(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	homeDir := filepath.Join(root, "home")
	if err := os.MkdirAll(binDir, 0700); err != nil {
		t.Fatal(err)
	}
	writeFakeBinary(t, binDir, "devin", "#!/bin/sh\nexit 1\n", 0700)
	writeDevinCreds(t, homeDir, "profile = \"local\"\n", 0600)
	t.Setenv("PATH", binDir)
	t.Setenv("HOME", homeDir)

	b := openCollectorTestBook(t, root)
	now := time.Now().UnixMilli()
	if err := b.Change(now, "rate_limited", func(x *book.Tx) error {
		x.Put(book.Signal{ID: "quota:" + key(devinSweSeat), Kind: "quota", Ref: "0", At: x.At})
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	seats := []runtime.Seat{devinSweSeat, devinOpusSeat}
	c := Collector{Book: b, Seats: seats}
	if err := c.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}

	eng := Engine{B: b, Policy: Policy{Seats: seats}}
	q := eng.quota()
	if q[key(devinSweSeat)] != 0 {
		t.Fatalf("active LIMIT cooldown ignored: swe-2.1 = %d, want 0", q[key(devinSweSeat)])
	}
	if _, exists := q[key(devinOpusSeat)]; exists {
		t.Fatalf("paid opus seat unexpectedly granted during swe-2.1 cooldown: %v", q)
	}

	// Once cooldown expires (>5m old), swe-2.1 returns to observed 100.
	if err := b.Change(0, "cooldown_expired", func(x *book.Tx) error {
		x.Put(book.Signal{ID: "quota:" + key(devinSweSeat), Kind: "quota", Ref: "0", At: now - 305000})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	q = eng.quota()
	if q[key(devinSweSeat)] != 100 {
		t.Fatalf("after cooldown expiry: swe-2.1 = %d, want 100", q[key(devinSweSeat)])
	}
}

func TestAgyGroupQuotaIsolationAndNoBareFallback(t *testing.T) {
	divergentJSON := `{"command":{"data":{"groups":[
		{"name":"Gemini Models","buckets":[{"remaining_fraction":0.86},{"remaining_fraction":0.19}]},
		{"name":"Claude and GPT models","buckets":[{"remaining_fraction":0.68},{"remaining_fraction":0.91}]}
	]}}}`

	t.Run("divergent_groups_explicit_file_and_cli", func(t *testing.T) {
		root := t.TempDir()
		agyFile := filepath.Join(root, "agy.json")
		if err := os.WriteFile(agyFile, []byte(divergentJSON), 0600); err != nil {
			t.Fatal(err)
		}
		b := openCollectorTestBook(t, root)
		seats := []runtime.Seat{agyNeonSeat, agyOpusSeat}
		c := Collector{Book: b, Seats: seats, Probes: map[string]Probe{"agy": {File: agyFile}}}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		eng := Engine{B: b, Policy: Policy{Seats: seats}}
		q := eng.quota()
		if q[key(agyNeonSeat)] != 19 || q[key(agyOpusSeat)] != 68 {
			t.Fatalf("got AGY quotas %v, want neon=19 opus=68", q)
		}

		// Also verify default `agy usage --json` CLI path.
		binDir := filepath.Join(root, "bin")
		if err := os.MkdirAll(binDir, 0700); err != nil {
			t.Fatal(err)
		}
		writeFakeBinary(t, binDir, "agy", "#!/bin/sh\nif [ \"$1\" = \"usage\" ] && [ \"$2\" = \"--json\" ]; then /bin/cat "+agyFile+"; else exit 1; fi\n", 0700)
		t.Setenv("PATH", binDir)
		b2 := openCollectorTestBook(t, filepath.Join(root, "cli"))
		cCLI := Collector{Book: b2, Seats: seats}
		if err := cCLI.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		eng2 := Engine{B: b2, Policy: Policy{Seats: seats}}
		q2 := eng2.quota()
		if q2[key(agyNeonSeat)] != 19 || q2[key(agyOpusSeat)] != 68 {
			t.Fatalf("CLI AGY quotas %v, want neon=19 opus=68", q2)
		}
	})

	t.Run("never_fallback_bare_percent_or_cross_family_broadcast", func(t *testing.T) {
		root := t.TempDir()
		seats := []runtime.Seat{agyNeonSeat, agyOpusSeat}
		for _, tc := range []struct {
			name string
			body string
			want map[string]int
		}{
			{"bare_integer", "42", map[string]int{}},
			{"top_level_percent", fmt.Sprintf(`{"at":%d,"percent":85}`, time.Now().UnixMilli()), map[string]int{}},
			{"only_gemini_group", `{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"remaining_fraction":0.50}]}]}}}`, map[string]int{key(agyNeonSeat): 50}},
			{"only_claude_group", `{"command":{"data":{"groups":[{"name":"Claude and GPT models","buckets":[{"remaining_fraction":0.70}]}]}}}`, map[string]int{key(agyOpusSeat): 70}},
			{"invalid_claude_bucket_isolates_google", `{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"remaining_fraction":0.40}]},{"name":"Claude and GPT models","buckets":[{"remaining_fraction":null}]}]}}}`, map[string]int{key(agyNeonSeat): 40}},
			{"out_of_range_google_bucket_isolates_claude", `{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"remaining_fraction":1.2}]},{"name":"Claude and GPT models","buckets":[{"remaining_fraction":0.60}]}]}}}`, map[string]int{key(agyOpusSeat): 60}},
			{"negative_bucket_invalidates_group", `{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"remaining_fraction":-0.1}]},{"name":"Claude and GPT models","buckets":[{"remaining_fraction":0.60}]}]}}}`, map[string]int{key(agyOpusSeat): 60}},
			{"explicit_remaining_per_seat", `{"Remaining":{"agy/claude-opus-5.5":55}}`, map[string]int{key(agyOpusSeat): 55}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				f := filepath.Join(root, tc.name+".json")
				if err := os.WriteFile(f, []byte(tc.body), 0600); err != nil {
					t.Fatal(err)
				}
				c := Collector{Seats: seats, Probes: map[string]Probe{"agy": {File: f}}}
				got := c.collect(t.Context(), "agy")
				if len(got) != len(tc.want) {
					t.Fatalf("collect(%s) = %v, want %v", tc.name, got, tc.want)
				}
				for k, v := range tc.want {
					if got[k] != v {
						t.Fatalf("collect(%s)[%s] = %d, want %d", tc.name, k, got[k], v)
					}
				}
			})
		}
	})
}

func TestAgyScopedRefreshInvalidationBlocksEngineAndSpecReview(t *testing.T) {
	bothGroups := `{"command":{"data":{"groups":[
		{"name":"Gemini Models","buckets":[{"remaining_fraction":0.19}]},
		{"name":"Claude and GPT models","buckets":[{"remaining_fraction":0.68}]}
	]}}}`
	onlyGemini := `{"command":{"data":{"groups":[
		{"name":"Gemini Models","buckets":[{"remaining_fraction":0.25}]}
	]}}}`
	prodRoleProviders := map[string][]string{
		"teamlead":    {"agy/gemini-4-neon"},
		"worker":      {"codex", "agy/gemini-4-neon"},
		"critic":      {"codex", "agy/gemini-4-neon"},
		"spec_review": {"codex", "agy/gemini-4-neon"},
		"arbiter":     {"agy/claude-opus-5.5", "codex", "agy/gemini-4-neon"},
	}

	setup := func(t *testing.T) (string, *book.Book, Collector, *Engine, string, string) {
		t.Helper()
		root := t.TempDir()
		b := openCollectorTestBook(t, root)
		agyFile := filepath.Join(root, "agy.json")
		codexFile := filepath.Join(root, "codex.json")
		if err := os.WriteFile(agyFile, []byte(bothGroups), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(codexFile, []byte(`{"Remaining":{"codex/gpt-6.3-astra":82}}`), 0600); err != nil {
			t.Fatal(err)
		}
		seats := []runtime.Seat{agyNeonSeat, codexAstra, agyOpusSeat}
		c := Collector{
			Book:  b,
			Seats: seats,
			Probes: map[string]Probe{
				"agy":   {File: agyFile},
				"codex": {File: codexFile},
			},
		}
		eng := &Engine{B: b, Policy: Policy{Seats: seats, RoleProviders: prodRoleProviders}}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		return root, b, c, eng, agyFile, codexFile
	}

	t.Run("missing_claude_group_invalidates_only_opus", func(t *testing.T) {
		_, b, c, eng, agyFile, _ := setup(t)
		// Before invalidation, both engine D-137 and specreview D-137 route to Opus.
		auditTask := book.Task{Profile: book.ProfileFeature, SecurityAudit: true, Stage3Required: true}
		if seat, err := eng.routeReviewForTask("critic", auditTask, "", eng.quota(), agyNeonSeat.Family); err != nil || seat != agyOpusSeat {
			t.Fatalf("pre-invalidation engine D-137 = %+v err=%v, want Opus", seat, err)
		}
		stPre, _ := b.View(0)
		srQPre := specreview.ResolveBookQuota(stPre, eng.Seats, nil, time.Now().UnixMilli())
		if seat, err := specreview.SelectSeat(eng.Seats, prodRoleProviders, srQPre, []string{"google"}, true); err != nil || seat != agyOpusSeat {
			t.Fatalf("pre-invalidation specreview D-137 = %+v err=%v, want Opus", seat, err)
		}

		// Refresh with missing "Claude and GPT models" group.
		if err := os.WriteFile(agyFile, []byte(onlyGemini), 0600); err != nil {
			t.Fatal(err)
		}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}

		st, err := b.View(0)
		if err != nil {
			t.Fatal(err)
		}
		if sig := st.Signals["subscription:"+key(agyOpusSeat)]; sig.Kind != "subscription" || sig.Ref != "0" || sig.At == 0 {
			t.Fatalf("expected invalidated subscription:agy/claude-opus-5.5 Ref=0, got %+v", sig)
		}
		if sig := st.Signals["subscription:"+key(agyNeonSeat)]; sig.Ref != "25" {
			t.Fatalf("expected updated subscription:agy/gemini-4-neon Ref=25, got %+v", sig)
		}
		// Engine routing blocks immediately.
		q := eng.quota()
		if q[key(agyNeonSeat)] != 25 || q[key(agyOpusSeat)] != 0 {
			t.Fatalf("post-invalidation engine quota = %v, want neon=25 opus=0", q)
		}
		if _, err := eng.routeReviewForTask("critic", auditTask, "", q, agyNeonSeat.Family); err != errQuota {
			t.Fatalf("engine D-137 must immediately fail with errQuota, got %v", err)
		}
		// Stage 3 specreview routing blocks immediately.
		srQ := specreview.ResolveBookQuota(st, eng.Seats, nil, time.Now().UnixMilli())
		if srQ[key(agyOpusSeat)] != 0 || srQ[key(agyNeonSeat)] != 25 {
			t.Fatalf("post-invalidation specreview quota = %v, want neon=25 opus=0", srQ)
		}
		if _, err := specreview.SelectSeat(eng.Seats, prodRoleProviders, srQ, []string{"google"}, true); err == nil {
			t.Fatalf("specreview D-137 must immediately fail closed after Opus invalidation")
		}
	})

	t.Run("malformed_agy_json_invalidates_all_agy_seats", func(t *testing.T) {
		_, b, c, eng, agyFile, _ := setup(t)
		if err := os.WriteFile(agyFile, []byte(`{malformed`), 0600); err != nil {
			t.Fatal(err)
		}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		st, _ := b.View(0)
		if st.Signals["probe:agy"].Ref != "QUOTA_UNAVAILABLE" {
			t.Fatalf("probe:agy = %q, want QUOTA_UNAVAILABLE", st.Signals["probe:agy"].Ref)
		}
		if st.Signals["subscription:"+key(agyNeonSeat)].Ref != "0" || st.Signals["subscription:"+key(agyOpusSeat)].Ref != "0" {
			t.Fatalf("expected both AGY subscriptions Ref=0, got neon=%q opus=%q", st.Signals["subscription:"+key(agyNeonSeat)].Ref, st.Signals["subscription:"+key(agyOpusSeat)].Ref)
		}
		q := eng.quota()
		if q[key(agyNeonSeat)] != 0 || q[key(agyOpusSeat)] != 0 || q[key(codexAstra)] != 82 {
			t.Fatalf("unexpected quota after malformed AGY: %v", q)
		}
		srQ := specreview.ResolveBookQuota(st, eng.Seats, nil, time.Now().UnixMilli())
		if _, err := specreview.SelectSeat(eng.Seats, prodRoleProviders, srQ, []string{"openai"}, false); err == nil {
			t.Fatalf("expected specreview to fail closed when both AGY seats invalidated")
		}
	})

	t.Run("stale_agy_file_invalidates_agy_while_preserving_codex_grace", func(t *testing.T) {
		_, b, c, eng, agyFile, codexFile := setup(t)
		stale := time.Now().Add(-8 * time.Minute)
		if err := os.Chtimes(agyFile, stale, stale); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(codexFile, stale, stale); err != nil {
			t.Fatal(err)
		}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		st, _ := b.View(0)
		if st.Signals["subscription:"+key(agyNeonSeat)].Ref != "0" || st.Signals["subscription:"+key(agyOpusSeat)].Ref != "0" {
			t.Fatalf("stale AGY file must invalidate AGY seats to Ref=0")
		}
		if st.Signals["subscription:"+key(codexAstra)].Ref != "82" {
			t.Fatalf("stale codex file must preserve grace signal 82, got %q", st.Signals["subscription:"+key(codexAstra)].Ref)
		}
		q := eng.quota()
		if q[key(agyNeonSeat)] != 0 || q[key(agyOpusSeat)] != 0 || q[key(codexAstra)] != 82 {
			t.Fatalf("unexpected quota after stale files: %v", q)
		}
	})

	t.Run("preserves_quota_zero_cooldown_receipt", func(t *testing.T) {
		_, b, c, eng, agyFile, _ := setup(t)
		now := time.Now().UnixMilli()
		if err := b.Change(now, "rate_limited", func(x *book.Tx) error {
			x.Put(book.Signal{ID: "quota:" + key(agyNeonSeat), Kind: "quota", At: x.At, Ref: "0"})
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		// Malformed refresh invalidates subscription:<id>, must NOT overwrite/delete quota:<id>.
		if err := os.WriteFile(agyFile, []byte(`{bad`), 0600); err != nil {
			t.Fatal(err)
		}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		// Recovery refresh sets subscription back to 19, yet active 5m quota:<id>=0 receipt MUST still win.
		if err := os.WriteFile(agyFile, []byte(bothGroups), 0600); err != nil {
			t.Fatal(err)
		}
		if err := c.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		st, _ := b.View(0)
		if st.Signals["quota:"+key(agyNeonSeat)].Ref != "0" {
			t.Fatalf("quota:<id> receipt was altered: %+v", st.Signals["quota:"+key(agyNeonSeat)])
		}
		q := eng.quota()
		if q[key(agyNeonSeat)] != 0 || q[key(agyOpusSeat)] != 68 {
			t.Fatalf("expected neon cooldown=0 and opus=68, got %v", q)
		}
		srQ := specreview.ResolveBookQuota(st, eng.Seats, nil, time.Now().UnixMilli())
		if srQ[key(agyNeonSeat)] != 0 || srQ[key(agyOpusSeat)] != 68 {
			t.Fatalf("expected specreview neon cooldown=0 and opus=68, got %v", srQ)
		}
	})
}

func TestPiDeepSeekFreeNeverInheritsGenericPiQuota(t *testing.T) {
	root := t.TempDir()
	seats := []runtime.Seat{piAstraSeat, piZenDeepSeek}

	// 1. Generic provider-level percent must populate pi/gpt-6.3-astra but NEVER pi/deepseek-v4.1-flash-free.
	genericFile := filepath.Join(root, "pi-generic.json")
	if err := os.WriteFile(genericFile, []byte(fmt.Sprintf(`{"at":%d,"percent":80}`, time.Now().UnixMilli())), 0600); err != nil {
		t.Fatal(err)
	}
	c := Collector{Seats: seats, Probes: map[string]Probe{"pi": {File: genericFile}}}
	got := c.collect(t.Context(), "pi")
	if got[key(piAstraSeat)] != 80 {
		t.Fatalf("expected pi/gpt-6.3-astra=80, got %v", got)
	}
	if _, exists := got[key(piZenDeepSeek)]; exists {
		t.Fatalf("pi/deepseek-v4.1-flash-free must NEVER inherit generic pi percent: %v", got)
	}

	// 2. Bare integer must also NOT populate pi/deepseek-v4.1-flash-free.
	bareFile := filepath.Join(root, "pi-bare.txt")
	if err := os.WriteFile(bareFile, []byte("75"), 0600); err != nil {
		t.Fatal(err)
	}
	cBare := Collector{Seats: seats, Probes: map[string]Probe{"pi": {File: bareFile}}}
	gotBare := cBare.collect(t.Context(), "pi")
	if gotBare[key(piAstraSeat)] != 75 {
		t.Fatalf("expected pi/gpt-6.3-astra=75, got %v", gotBare)
	}
	if _, exists := gotBare[key(piZenDeepSeek)]; exists {
		t.Fatalf("pi/deepseek-v4.1-flash-free must NEVER inherit bare pi percent: %v", gotBare)
	}

	// 3. Explicit per-seat Remaining and Headers ARE honored for pi/deepseek-v4.1-flash-free.
	remFile := filepath.Join(root, "pi-remaining.json")
	if err := os.WriteFile(remFile, []byte(fmt.Sprintf(`{"at":%d,"remaining":{"pi/deepseek-v4.1-flash-free":55}}`, time.Now().UnixMilli())), 0600); err != nil {
		t.Fatal(err)
	}
	cRem := Collector{Seats: seats, Probes: map[string]Probe{"pi": {File: remFile}}}
	if gotRem := cRem.collect(t.Context(), "pi"); gotRem[key(piZenDeepSeek)] != 55 {
		t.Fatalf("expected explicit remaining=55 for pi/deepseek-v4.1-flash-free, got %v", gotRem)
	}

	hdrFile := filepath.Join(root, "pi-headers.json")
	if err := os.WriteFile(hdrFile, []byte(fmt.Sprintf(`{"at":%d,"headers":{"pi/deepseek-v4.1-flash-free":{"x-remaining-7d-percent":"61"}}}`, time.Now().UnixMilli())), 0600); err != nil {
		t.Fatal(err)
	}
	cHdr := Collector{Seats: seats, Probes: map[string]Probe{"pi": {File: hdrFile}}}
	if gotHdr := cHdr.collect(t.Context(), "pi"); gotHdr[key(piZenDeepSeek)] != 61 {
		t.Fatalf("expected explicit header=61 for pi/deepseek-v4.1-flash-free, got %v", gotHdr)
	}
}
