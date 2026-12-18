package main

import (
	"context"
	"crypto/subtle"
	"df3/internal/book"
	"df3/internal/fault"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	maxOwnerKeyFileBytes = 64 * 1024
	minOwnerKeyBytes     = 32
)

type decideRevokeResult struct {
	ID         string `json:"ID"`
	Revoked    bool   `json:"Revoked"`
	Reason     string `json:"Reason"`
	AuthSource string `json:"AuthSource"`
}

func runDecide(_ context.Context, args []string, out io.Writer) error {
	// Fail closed immediately inside any worker/critic run environment.
	if strings.TrimSpace(os.Getenv("DF_RUN_ID")) != "" ||
		strings.TrimSpace(os.Getenv("DF3_RUN_ID")) != "" ||
		strings.TrimSpace(os.Getenv("DF_RUN_RECEIPT")) != "" ||
		strings.TrimSpace(os.Getenv("DF3_RUN_RECEIPT")) != "" {
		return fault.New("OWNER_AUTH_FORBIDDEN_IN_RUN", "dfc decide cannot execute inside a worker or critic run environment")
	}
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Fprintln(out, `dfc decide --write --book DB --owner-key-file PATH [--expected-env-file PATH] --project ID --kind spec_finding|urgent_fast_track [--case-id CASE] --ref REF --outcome approved|rejected|selected_option [--choice TEXT] --reason TEXT [--ttl 24h] [--json]
dfc decide --write --book DB --owner-key-file PATH [--expected-env-file PATH] --revoke D_ID --reason TEXT [--json]`)
		return nil
	}

	f := flag.NewFlagSet("decide", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	write := f.Bool("write", false, "explicit write authority")
	bookPath := f.String("book", "", "private book.db path")
	ownerKeyFile := f.String("owner-key-file", "", "0600 regular non-symlink file containing owner key")
	expectedEnvFile := f.String("expected-env-file", "", "optional override for 0600 regular non-symlink serve.env")
	project := f.String("project", "", "enrolled project ID")
	kind := f.String("kind", "", "decision kind (spec_finding|urgent_fast_track)")
	caseID := f.String("case-id", "", "spec review case ID")
	ref := f.String("ref", "", "finding ID or plan ID reference")
	outcome := f.String("outcome", "", "decision outcome (approved|rejected|selected_option)")
	choice := f.String("choice", "", "selected option text")
	reason := f.String("reason", "", "owner rationale")
	ttlStr := f.String("ttl", "", "decision TTL duration (e.g. 24h)")
	revokeID := f.String("revoke", "", "decision ID to revoke (e.g. D1)")
	asJSON := f.Bool("json", false, "emit JSON output")

	if err := f.Parse(args); err != nil || f.NArg() != 0 {
		return fault.New("DECIDE_FLAGS", "Unknown option or unexpected positional argument for dfc decide")
	}
	if !*write {
		return fault.New("DECIDE_WRITE", "Pass --write to record or revoke an owner decision")
	}
	if strings.TrimSpace(*bookPath) == "" {
		return fault.New("DECIDE_BOOK", "Supply --book pointing to the private Book database")
	}
	if strings.TrimSpace(*ownerKeyFile) == "" {
		return fault.New("OWNER_AUTH", "Supply --owner-key-file pointing to a regular 0600 owner key file")
	}

	envPath := strings.TrimSpace(*expectedEnvFile)
	if envPath == "" {
		envPath = filepath.Join(filepath.Dir(*bookPath), "serve.env")
	}
	if err := verifyOwnerKeyFiles(*ownerKeyFile, envPath); err != nil {
		return err
	}

	revoke := strings.TrimSpace(*revokeID)
	if revoke != "" {
		if *project != "" || *kind != "" || *caseID != "" || *ref != "" || *outcome != "" || *choice != "" || *ttlStr != "" {
			return fault.New("DECIDE_FLAGS", "Do not combine --revoke with record flags (--project, --kind, --case-id, --ref, --outcome, --choice, --ttl)")
		}
		if strings.TrimSpace(*reason) == "" {
			return fault.New("DECIDE_REASON", "Supply a non-empty --reason when revoking an owner decision")
		}
		b, err := book.Open(*bookPath)
		if err != nil {
			return fault.Wrap("BOOK_OPEN", "Use a local 0700 directory and a regular 0600 database file", err)
		}
		defer b.Close()
		if err := b.Change(0, "owner", func(x *book.Tx) error {
			return x.RevokeOwnerDecision(revoke, *reason)
		}); err != nil {
			return fault.Wrap("DECIDE_REVOKE", "Decision not found, not owned by owner, already revoked, or invalid reason", err)
		}
		if *asJSON {
			return json.NewEncoder(out).Encode(decideRevokeResult{
				ID:         revoke,
				Revoked:    true,
				Reason:     *reason,
				AuthSource: "cli_owner_key",
			})
		}
		_, err = fmt.Fprintf(out, "revoked=%s auth=cli_owner_key\n", revoke)
		return err
	}

	ttlMs, err := parseDecisionTTL(*kind, *ttlStr)
	if err != nil {
		return err
	}

	b, err := book.Open(*bookPath)
	if err != nil {
		return fault.Wrap("BOOK_OPEN", "Use a local 0700 directory and a regular 0600 database file", err)
	}
	defer b.Close()

	var recorded book.Decision
	if err := b.Change(0, "owner", func(x *book.Tx) error {
		d := book.Decision{
			Kind:       *kind,
			Project:    *project,
			CaseID:     *caseID,
			Ref:        *ref,
			Outcome:    *outcome,
			ChoiceText: *choice,
			Reason:     *reason,
			AuthSource: "cli_owner_key",
		}
		if ttlMs > 0 {
			d.ExpiresAt = x.At + ttlMs
		}
		rec, rErr := x.RecordOwnerDecision(d)
		if rErr != nil {
			return rErr
		}
		recorded = rec
		return nil
	}); err != nil {
		return fault.Wrap("DECIDE_RECORD", "Check enrolled --project, valid --kind/--outcome, required --case-id/--ref/--reason/--choice, TTL bounds and active duplicates", err)
	}

	if *asJSON {
		return json.NewEncoder(out).Encode(recorded)
	}
	_, err = fmt.Fprintf(out, "decision=%s kind=%s project=%s outcome=%s auth=%s\n", recorded.ID, recorded.Kind, recorded.Project, recorded.Outcome, recorded.AuthSource)
	return err
}

func parseDecisionTTL(kind, rawTTL string) (int64, error) {
	rawTTL = strings.TrimSpace(rawTTL)
	if rawTTL == "" {
		if kind == "urgent_fast_track" {
			return book.DefaultUrgentDecisionTTL, nil
		}
		return 0, nil
	}
	dur, err := time.ParseDuration(rawTTL)
	if err != nil || dur <= 0 || dur.Milliseconds() <= 0 {
		return 0, fault.New("DECIDE_TTL", "Supply a positive Go duration for --ttl (for example 24h)")
	}
	ttlMs := dur.Milliseconds()
	if kind == "urgent_fast_track" && ttlMs > book.MaxUrgentDecisionTTL {
		return 0, fault.New("DECIDE_TTL", "TTL for urgent_fast_track cannot exceed 72h")
	}
	return ttlMs, nil
}

func readStrict0600File(path, code, label string) ([]byte, error) {
	if strings.TrimSpace(path) == "" {
		return nil, fault.New(code, label+" path is required")
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fault.New(code, label+" missing, symlinked, or unreadable")
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm() != 0600 || fi.Size() < 1 || fi.Size() > maxOwnerKeyFileBytes {
		return nil, fault.New(code, label+" must be a regular 0600 file between 1 and 65536 bytes")
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxOwnerKeyFileBytes+1))
	if err != nil || int64(len(raw)) != fi.Size() || !utf8.Valid(raw) {
		return nil, fault.New(code, label+" changed during read or is not valid UTF-8")
	}
	return raw, nil
}

func loadExpectedOwnerKey(envPath string) (string, error) {
	raw, err := readStrict0600File(envPath, "OWNER_AUTH", "Authoritative serve.env")
	if err != nil {
		return "", err
	}
	foundPrimary := false
	foundLegacy := false
	primaryVal := ""
	legacyVal := ""
	for line := range strings.SplitSeq(string(raw), "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return "", fault.New("OWNER_AUTH", "Malformed env line in authoritative serve.env")
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			v = v[1 : len(v)-1]
		}
		switch k {
		case "DF_OWNER_KEY":
			if foundPrimary {
				return "", fault.New("OWNER_AUTH", "Duplicate DF_OWNER_KEY in authoritative serve.env")
			}
			foundPrimary = true
			primaryVal = v
		case "DF3_OWNER_KEY":
			if foundLegacy {
				return "", fault.New("OWNER_AUTH", "Duplicate DF3_OWNER_KEY in authoritative serve.env")
			}
			foundLegacy = true
			legacyVal = v
		}
	}
	if !foundPrimary && !foundLegacy {
		return "", fault.New("OWNER_AUTH", "Authoritative DF_OWNER_KEY missing or shorter than 32 bytes")
	}
	var expected string
	switch {
	case primaryVal != "" && legacyVal != "":
		if subtle.ConstantTimeCompare([]byte(primaryVal), []byte(legacyVal)) != 1 {
			return "", fault.New("OWNER_AUTH", "Conflicting DF_OWNER_KEY and DF3_OWNER_KEY in authoritative serve.env")
		}
		expected = primaryVal
	case primaryVal != "":
		expected = primaryVal
	default:
		expected = legacyVal
	}
	if len(expected) < minOwnerKeyBytes || strings.ContainsAny(expected, "\r\n\x00") {
		return "", fault.New("OWNER_AUTH", "Authoritative DF_OWNER_KEY missing or shorter than 32 bytes")
	}
	return expected, nil
}

func loadPresentedOwnerKey(keyPath string) (string, error) {
	raw, err := readStrict0600File(keyPath, "OWNER_AUTH", "Owner key file")
	if err != nil {
		return "", err
	}
	text := strings.TrimSuffix(string(raw), "\n")
	text = strings.TrimSuffix(text, "\r")
	if strings.ContainsAny(text, "\r\n\x00") {
		return "", fault.New("OWNER_AUTH", "Owner key file must contain a single line without control characters")
	}
	text = strings.TrimSpace(text)
	if after, ok := strings.CutPrefix(text, "export "); ok {
		text = strings.TrimSpace(after)
	}
	if after, ok := strings.CutPrefix(text, "DF_OWNER_KEY="); ok {
		text = strings.TrimSpace(after)
		if len(text) >= 2 && ((text[0] == '"' && text[len(text)-1] == '"') || (text[0] == '\'' && text[len(text)-1] == '\'')) {
			text = text[1 : len(text)-1]
		}
	} else if after, ok := strings.CutPrefix(text, "DF3_OWNER_KEY="); ok {
		text = strings.TrimSpace(after)
		if len(text) >= 2 && ((text[0] == '"' && text[len(text)-1] == '"') || (text[0] == '\'' && text[len(text)-1] == '\'')) {
			text = text[1 : len(text)-1]
		}
	}
	if len(text) < minOwnerKeyBytes || strings.ContainsAny(text, "\r\n\x00") {
		return "", fault.New("OWNER_AUTH", "Presented owner key is empty or shorter than 32 bytes")
	}
	return text, nil
}

func verifyOwnerKeyFiles(ownerKeyPath, expectedEnvPath string) error {
	expected, err := loadExpectedOwnerKey(expectedEnvPath)
	if err != nil {
		return err
	}
	presented, err := loadPresentedOwnerKey(ownerKeyPath)
	if err != nil {
		return err
	}
	if subtle.ConstantTimeCompare([]byte(presented), []byte(expected)) != 1 {
		return fault.New("OWNER_AUTH", "Presented owner key does not match authoritative DF_OWNER_KEY")
	}
	return nil
}
