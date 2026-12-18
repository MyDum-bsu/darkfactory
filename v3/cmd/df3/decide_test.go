package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"df3/internal/book"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func setupDecideFixture(t *testing.T) (dir, bookPath, envPath, keyPath, ownerKey string) {
	t.Helper()
	t.Setenv("DF_RUN_ID", "")
	t.Setenv("DF3_RUN_ID", "")
	t.Setenv("DF_RUN_RECEIPT", "")
	t.Setenv("DF3_RUN_RECEIPT", "")
	ownerKey = rand.Text() + rand.Text()

	dir = filepath.Join(t.TempDir(), "state")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	bookPath = filepath.Join(dir, "book.db")
	b, err := book.Open(bookPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Change(0, "seed", func(x *book.Tx) error {
		x.Put(book.Project{ID: "darkfactory", Name: "Darkfactory", Rank: 1, Slots: 2})
		return nil
	}); err != nil {
		b.Close()
		t.Fatal(err)
	}
	b.Close()

	envPath = filepath.Join(dir, "serve.env")
	if err := os.WriteFile(envPath, []byte("# controller env\nDF3_OWNER_KEY="+ownerKey+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	keyPath = filepath.Join(dir, "owner.key")
	if err := os.WriteFile(keyPath, []byte(ownerKey+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return dir, bookPath, envPath, keyPath, ownerKey
}

func TestDecideCLISpecFindingAndRevoke(t *testing.T) {
	dir, bookPath, envPath, keyPath, ownerKey := setupDecideFixture(t)

	var out bytes.Buffer
	err := runDecide(context.Background(), []string{
		"--write",
		"--book", bookPath,
		"--owner-key-file", keyPath,
		"--project", "darkfactory",
		"--kind", "spec_finding",
		"--case-id", "case01",
		"--ref", "F-01",
		"--outcome", "selected_option",
		"--choice", "Keep strict bwrap-ro",
		"--reason", "Owner chose option A",
		"--json",
	}, &out)
	if err != nil {
		t.Fatalf("runDecide record failed: %v", err)
	}

	var rec book.Decision
	if err := json.Unmarshal(out.Bytes(), &rec); err != nil {
		t.Fatalf("invalid JSON output %q: %v", out.String(), err)
	}
	if rec.ID != "D1" || rec.Actor != "owner" || rec.AuthSource != "cli_owner_key" || rec.Kind != "spec_finding" || rec.Project != "darkfactory" || rec.CaseID != "case01" || rec.Ref != "F-01" || rec.Outcome != "selected_option" || rec.ChoiceText != "Keep strict bwrap-ro" || rec.ExpiresAt != 0 {
		t.Fatalf("unexpected recorded decision: %+v", rec)
	}

	// Verify persisted state before revocation.
	b, err := book.Open(bookPath)
	if err != nil {
		t.Fatal(err)
	}
	s, err := b.View(0)
	b.Close()
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Decisions["D1"]; got != rec {
		t.Fatalf("persisted decision mismatch: got %+v, want %+v", got, rec)
	}
	if revoked, expired, consumed := s.DecisionStatus("D1", rec.At+1000); revoked || expired || consumed != "" {
		t.Fatalf("expected active decision, got revoked=%v expired=%v consumed=%q", revoked, expired, consumed)
	}

	// Revoke using an explicit --expected-env-file override in another location.
	customEnv := filepath.Join(dir, "custom.env")
	if err := os.WriteFile(customEnv, []byte("export DF3_OWNER_KEY=\""+ownerKey+"\"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	err = runDecide(context.Background(), []string{
		"--write",
		"--book", bookPath,
		"--owner-key-file", keyPath,
		"--expected-env-file", customEnv,
		"--revoke", "D1",
		"--reason", "Superseded by revised spec",
		"--json",
	}, &out)
	if err != nil {
		t.Fatalf("runDecide revoke failed: %v", err)
	}
	var rev decideRevokeResult
	if err := json.Unmarshal(out.Bytes(), &rev); err != nil {
		t.Fatalf("invalid revoke JSON %q: %v", out.String(), err)
	}
	if rev.ID != "D1" || !rev.Revoked || rev.AuthSource != "cli_owner_key" || rev.Reason != "Superseded by revised spec" {
		t.Fatalf("unexpected revoke output: %+v", rev)
	}

	// Verify Signal-based revocation and immutable original Decision.
	b, err = book.Open(bookPath)
	if err != nil {
		t.Fatal(err)
	}
	s, err = b.View(0)
	b.Close()
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Decisions["D1"]; got != rec {
		t.Fatalf("original decision mutated on revoke: got %+v, want %+v", got, rec)
	}
	sig := s.Signals[book.DecisionRevokedSignalID("D1")]
	if sig.Kind != book.SignalDecisionRevoked || sig.Ref != "Superseded by revised spec" {
		t.Fatalf("missing or wrong revocation signal: %+v", sig)
	}
	if revoked, _, _ := s.DecisionStatus("D1", rec.At+1000); !revoked {
		t.Fatal("expected DecisionStatus to report revoked=true")
	}

	// Double revoke must fail closed.
	out.Reset()
	if err := runDecide(context.Background(), []string{
		"--write",
		"--book", bookPath,
		"--owner-key-file", keyPath,
		"--expected-env-file", envPath,
		"--revoke", "D1",
		"--reason", "Duplicate revoke",
	}, &out); err == nil {
		t.Fatal("expected duplicate revoke to fail")
	}
}

func TestDecideCLIWorkerEnvForbidden(t *testing.T) {
	_, bookPath, _, keyPath, _ := setupDecideFixture(t)

	cases := []struct {
		name      string
		dfRunID   string
		df3RunID  string
		dfReceipt string
		df3Recpt  string
	}{
		{"df_run_id_only", "df-run-123", "", "", ""},
		{"df3_run_id_only", "", "df3-run-123", "", ""},
		{"df_receipt_only", "", "", "/tmp/df-receipt.sock", ""},
		{"df3_receipt_only", "", "", "", "/tmp/df3-receipt.sock"},
		{"df_both", "df-run-123", "", "/tmp/df-receipt.sock", ""},
		{"df3_both", "", "df3-run-123", "", "/tmp/df3-receipt.sock"},
		{"mixed_id_receipt", "df-run-123", "", "", "/tmp/df3-receipt.sock"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("DF_RUN_ID", tc.dfRunID)
			t.Setenv("DF3_RUN_ID", tc.df3RunID)
			t.Setenv("DF_RUN_RECEIPT", tc.dfReceipt)
			t.Setenv("DF3_RUN_RECEIPT", tc.df3Recpt)

			var out bytes.Buffer
			err := runDecide(context.Background(), []string{
				"--write",
				"--book", bookPath,
				"--owner-key-file", keyPath,
				"--project", "darkfactory",
				"--kind", "spec_finding",
				"--case-id", "case01",
				"--ref", "F-01",
				"--outcome", "approved",
				"--reason", "Should be blocked",
			}, &out)
			if err == nil || !strings.Contains(err.Error(), "OWNER_AUTH_FORBIDDEN_IN_RUN") {
				t.Fatalf("expected OWNER_AUTH_FORBIDDEN_IN_RUN, got %v", err)
			}
		})
	}

	b, err := book.Open(bookPath)
	if err != nil {
		t.Fatal(err)
	}
	s, err := b.View(0)
	b.Close()
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Decisions) != 0 {
		t.Fatalf("expected 0 decisions written from worker env, got %d", len(s.Decisions))
	}
}

func TestDecideCLIOwnerKeyEnvCompat(t *testing.T) {
	dir, bookPath, _, _, ownerKey := setupDecideFixture(t)
	otherKey := rand.Text() + rand.Text()

	writeFile0600 := func(name, content string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// Positive serve.env and key-file format combinations.
	positiveCases := []struct {
		name       string
		envContent string
		keyContent string
		ref        string
	}{
		{
			name:       "canonical_only_and_df_prefix",
			envContent: "DF_OWNER_KEY=" + ownerKey + "\n",
			keyContent: "DF_OWNER_KEY=" + ownerKey + "\n",
			ref:        "F-CANON",
		},
		{
			name:       "legacy_only_and_df3_export_prefix",
			envContent: "DF3_OWNER_KEY=" + ownerKey + "\n",
			keyContent: "export DF3_OWNER_KEY='" + ownerKey + "'\n",
			ref:        "F-LEGACY",
		},
		{
			name:       "equal_both_and_df_export_quoted",
			envContent: "DF_OWNER_KEY=" + ownerKey + "\nDF3_OWNER_KEY=\"" + ownerKey + "\"\n",
			keyContent: "export DF_OWNER_KEY=\"" + ownerKey + "\"\n",
			ref:        "F-EQUAL",
		},
		{
			name:       "canonical_nonempty_legacy_empty",
			envContent: "DF_OWNER_KEY=" + ownerKey + "\nDF3_OWNER_KEY=\n",
			keyContent: ownerKey + "\n",
			ref:        "F-CANON-EMPTY-LEG",
		},
		{
			name:       "canonical_empty_legacy_nonempty",
			envContent: "DF_OWNER_KEY=\nDF3_OWNER_KEY=" + ownerKey + "\n",
			keyContent: ownerKey + "\n",
			ref:        "F-EMPTY-CANON-LEG",
		},
	}

	for _, tc := range positiveCases {
		t.Run(tc.name, func(t *testing.T) {
			envFile := writeFile0600("serve-"+tc.name+".env", tc.envContent)
			keyFile := writeFile0600("owner-"+tc.name+".key", tc.keyContent)
			var out bytes.Buffer
			err := runDecide(context.Background(), []string{
				"--write",
				"--book", bookPath,
				"--owner-key-file", keyFile,
				"--expected-env-file", envFile,
				"--project", "darkfactory",
				"--kind", "spec_finding",
				"--case-id", "case-compat",
				"--ref", tc.ref,
				"--outcome", "approved",
				"--reason", "Compat test " + tc.name,
				"--json",
			}, &out)
			if err != nil {
				t.Fatalf("expected success for %s, got %v", tc.name, err)
			}
			if strings.Contains(out.String(), ownerKey) {
				t.Fatalf("owner key leaked in stdout for %s", tc.name)
			}
		})
	}

	// Negative conflict / duplicate serve.env cases: must fail closed with OWNER_AUTH and zero secret leak.
	negativeCases := []struct {
		name       string
		envContent string
	}{
		{
			name:       "divergent_df_and_df3",
			envContent: "DF_OWNER_KEY=" + ownerKey + "\nDF3_OWNER_KEY=" + otherKey + "\n",
		},
		{
			name:       "duplicate_df_owner_key",
			envContent: "DF_OWNER_KEY=" + ownerKey + "\nDF_OWNER_KEY=" + ownerKey + "\n",
		},
		{
			name:       "duplicate_df3_owner_key",
			envContent: "DF3_OWNER_KEY=" + ownerKey + "\nDF3_OWNER_KEY=" + ownerKey + "\n",
		},
	}

	validKeyFile := writeFile0600("owner-valid.key", ownerKey+"\n")
	for _, tc := range negativeCases {
		t.Run(tc.name, func(t *testing.T) {
			envFile := writeFile0600("serve-"+tc.name+".env", tc.envContent)
			var out bytes.Buffer
			err := runDecide(context.Background(), []string{
				"--write",
				"--book", bookPath,
				"--owner-key-file", validKeyFile,
				"--expected-env-file", envFile,
				"--project", "darkfactory",
				"--kind", "spec_finding",
				"--case-id", "case-compat",
				"--ref", "F-NEG-" + tc.name,
				"--outcome", "approved",
				"--reason", "Should reject",
			}, &out)
			if err == nil || !strings.Contains(err.Error(), "OWNER_AUTH") {
				t.Fatalf("expected OWNER_AUTH for %s, got %v", tc.name, err)
			}
			if strings.Contains(err.Error(), ownerKey) || strings.Contains(err.Error(), otherKey) || strings.Contains(out.String(), ownerKey) || strings.Contains(out.String(), otherKey) {
				t.Fatalf("secret leaked in error/output for %s", tc.name)
			}
		})
	}
}

func TestDecideCLIOwnerKeyAuthRejections(t *testing.T) {
	dir, bookPath, envPath, keyPath, ownerKey := setupDecideFixture(t)

	symlinkKey := filepath.Join(dir, "owner.symlink.key")
	if err := os.Symlink(keyPath, symlinkKey); err != nil {
		t.Fatal(err)
	}
	wrongPermKey := filepath.Join(dir, "owner.0644.key")
	if err := os.WriteFile(wrongPermKey, []byte(ownerKey+"\n"), 0644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(wrongPermKey, 0644)

	emptyKey := filepath.Join(dir, "owner.empty.key")
	if err := os.WriteFile(emptyKey, []byte(""), 0600); err != nil {
		t.Fatal(err)
	}
	mismatchKey := filepath.Join(dir, "owner.mismatch.key")
	if err := os.WriteFile(mismatchKey, []byte(rand.Text()+rand.Text()), 0600); err != nil {
		t.Fatal(err)
	}

	symlinkEnv := filepath.Join(dir, "serve.symlink.env")
	if err := os.Symlink(envPath, symlinkEnv); err != nil {
		t.Fatal(err)
	}
	wrongPermEnv := filepath.Join(dir, "serve.0644.env")
	if err := os.WriteFile(wrongPermEnv, []byte("DF3_OWNER_KEY="+ownerKey+"\n"), 0644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(wrongPermEnv, 0644)

	missingKeyEnv := filepath.Join(dir, "serve.missing.env")
	if err := os.WriteFile(missingKeyEnv, []byte("OTHER_VAR=123\n"), 0600); err != nil {
		t.Fatal(err)
	}
	shortKeyEnv := filepath.Join(dir, "serve.short.env")
	if err := os.WriteFile(shortKeyEnv, []byte("DF3_OWNER_KEY=tooshort\n"), 0600); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name string
		args []string
	}{
		{
			name: "missing_write_flag",
			args: []string{"--book", bookPath, "--owner-key-file", keyPath, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "missing_owner_key_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", filepath.Join(dir, "nonexistent.key"), "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "symlink_owner_key_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", symlinkKey, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "wrong_perm_owner_key_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", wrongPermKey, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "empty_owner_key_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", emptyKey, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "mismatch_owner_key_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", mismatchKey, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "missing_expected_env_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", keyPath, "--expected-env-file", filepath.Join(dir, "missing.env"), "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "symlink_expected_env_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", keyPath, "--expected-env-file", symlinkEnv, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "wrong_perm_expected_env_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", keyPath, "--expected-env-file", wrongPermEnv, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "missing_key_in_env_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", keyPath, "--expected-env-file", missingKeyEnv, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "short_key_in_env_file",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", keyPath, "--expected-env-file", shortKeyEnv, "--project", "darkfactory", "--kind", "spec_finding", "--case-id", "c1", "--ref", "F1", "--outcome", "approved", "--reason", "ok"},
		},
		{
			name: "revoke_combined_with_record_flags",
			args: []string{"--write", "--book", bookPath, "--owner-key-file", keyPath, "--revoke", "D1", "--project", "darkfactory", "--reason", "bad"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			if err := runDecide(context.Background(), tc.args, &out); err == nil {
				t.Fatalf("expected failure for %s, got nil (out=%q)", tc.name, out.String())
			}
		})
	}

	b, err := book.Open(bookPath)
	if err != nil {
		t.Fatal(err)
	}
	s, err := b.View(0)
	b.Close()
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Decisions) != 0 {
		t.Fatalf("expected 0 decisions after rejected attempts, got %d", len(s.Decisions))
	}
}

func TestDecideCLITTLDefaultMaxAndExpiry(t *testing.T) {
	_, bookPath, _, keyPath, _ := setupDecideFixture(t)

	// 1. Default 24h TTL for urgent_fast_track when --ttl is omitted.
	var out bytes.Buffer
	err := runDecide(context.Background(), []string{
		"--write",
		"--book", bookPath,
		"--owner-key-file", keyPath,
		"--project", "darkfactory",
		"--kind", "urgent_fast_track",
		"--ref", "plan-default",
		"--outcome", "approved",
		"--reason", "Urgent hotfix default TTL",
		"--json",
	}, &out)
	if err != nil {
		t.Fatalf("default TTL urgent_fast_track failed: %v", err)
	}
	var d1 book.Decision
	if err := json.Unmarshal(out.Bytes(), &d1); err != nil {
		t.Fatal(err)
	}
	if d1.ExpiresAt != d1.At+book.DefaultUrgentDecisionTTL {
		t.Fatalf("want default 24h TTL (%d), got %d", d1.At+book.DefaultUrgentDecisionTTL, d1.ExpiresAt)
	}

	// 2. Max 72h TTL for urgent_fast_track succeeds.
	out.Reset()
	err = runDecide(context.Background(), []string{
		"--write",
		"--book", bookPath,
		"--owner-key-file", keyPath,
		"--project", "darkfactory",
		"--kind", "urgent_fast_track",
		"--ref", "plan-max",
		"--outcome", "approved",
		"--reason", "Urgent hotfix max TTL",
		"--ttl", "72h",
		"--json",
	}, &out)
	if err != nil {
		t.Fatalf("max 72h TTL urgent_fast_track failed: %v", err)
	}
	var d2 book.Decision
	if err := json.Unmarshal(out.Bytes(), &d2); err != nil {
		t.Fatal(err)
	}
	if d2.ExpiresAt != d2.At+book.MaxUrgentDecisionTTL {
		t.Fatalf("want max 72h TTL (%d), got %d", d2.At+book.MaxUrgentDecisionTTL, d2.ExpiresAt)
	}

	// 3. TTL exceeding 72h, zero, negative, or malformed fails closed.
	for _, badTTL := range []string{"72h1s", "73h", "0s", "-1h", "notaduration"} {
		out.Reset()
		err = runDecide(context.Background(), []string{
			"--write",
			"--book", bookPath,
			"--owner-key-file", keyPath,
			"--project", "darkfactory",
			"--kind", "urgent_fast_track",
			"--ref", "plan-bad-" + badTTL,
			"--outcome", "approved",
			"--reason", "Bad TTL",
			"--ttl", badTTL,
		}, &out)
		if err == nil {
			t.Fatalf("expected error for --ttl %q, got nil", badTTL)
		}
	}

	// 4. Verify DecisionStatus expiry boundary.
	b, err := book.Open(bookPath)
	if err != nil {
		t.Fatal(err)
	}
	s, err := b.View(0)
	b.Close()
	if err != nil {
		t.Fatal(err)
	}
	if _, expired, _ := s.DecisionStatus(d1.ID, d1.ExpiresAt-1); expired {
		t.Fatal("expected decision not expired 1ms before ExpiresAt")
	}
	if _, expired, _ := s.DecisionStatus(d1.ID, d1.ExpiresAt); !expired {
		t.Fatal("expected decision expired at ExpiresAt")
	}
}
