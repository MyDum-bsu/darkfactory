package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

var (
	devinSweSeat  = runtime.Seat{Provider: "devin", Family: "devin", Model: "swe-2.1"}
	devinOpusSeat = runtime.Seat{Provider: "devin", Family: "anthropic", Model: "claude-opus-5.5"}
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
