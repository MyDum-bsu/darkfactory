package main

import (
	"bytes"
	"context"
	"df3/internal/runtime"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func initHygieneRepo(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Git(realDir, "init", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	writeHygieneFile(t, realDir, "README.md", "clean initial commit\n")
	sha := commitHygieneAll(t, realDir, "initial commit")
	return realDir, sha
}

func writeHygieneFile(t *testing.T, repo, rel, content string) {
	t.Helper()
	full := filepath.Join(repo, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func commitHygieneAll(t *testing.T, repo, msg string) string {
	t.Helper()
	if _, err := runtime.Git(repo, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Git(repo, "commit", "-m", msg); err != nil {
		t.Fatal(err)
	}
	sha, err := runtime.Git(repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	return sha
}

func TestRetiredModelSemantics(t *testing.T) {
	prose := "agent-catalog/library/inbox/gpt-6.3-astra-prompting-best-practices.md"
	if runtime.RetiredModel(prose) {
		t.Fatalf("RetiredModel should not trip on historical prose %q", prose)
	}
	if runtime.ModelsAllowed(prose) {
		t.Fatalf("ModelsAllowed should reject non-pool model tokens like %q (reserving it for model-selection configs)", prose)
	}
	for _, ok := range []string{"gpt-4", "gpt-4o", "gemini-2.5-pro", "claude-code"} {
		if runtime.RetiredModel("Compare " + ok) {
			t.Fatalf("RetiredModel tripped on allowed historical prose %q", ok)
		}
	}
	for _, parts := range [][]string{
		{"gemini", "4", "argon"},
		{"gpt", "6.2", "astra"},
		{"gpt", "6.2", "sol"},
		{"claude", "sonnet"},
	} {
		hyphen := strings.Join(parts, "-")
		under := strings.ToUpper(strings.Join(parts, "_"))
		if !runtime.RetiredModel("use " + hyphen + " now") {
			t.Fatalf("RetiredModel missed hyphenated retired family %q", hyphen)
		}
		if !runtime.RetiredModel("use " + under + "_latest") {
			t.Fatalf("RetiredModel missed uppercase underscore retired family %q", under)
		}
	}
}

func TestHygieneCheckWave1SpecsClean(t *testing.T) {
	specFiles := []string{
		filepath.Join("..", "..", "..", "docs", "specs", "wave1-df-sdlc-catalog.md"),
		filepath.Join("..", "..", "..", "docs", "specs", "wave1-tickets.md"),
	}

	repo, baseSHA := initHygieneRepo(t)
	for _, src := range specFiles {
		raw, err := os.ReadFile(src)
		if err != nil {
			t.Fatalf("read repo-local spec %s: %v", src, err)
		}
		writeHygieneFile(t, repo, filepath.Join("docs", "specs", filepath.Base(src)), string(raw))
	}
	headSHA := commitHygieneAll(t, repo, "add wave1 specs")

	var out bytes.Buffer
	err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--range", baseSHA + ".." + headSHA,
		"--worktree-delta",
		"--json",
	}, &out)
	if err != nil {
		t.Fatalf("Wave 1 specs should return 0 hits, got err=%v output=%s", err, out.String())
	}
	var rep hygieneReport
	if decErr := json.Unmarshal(out.Bytes(), &rep); decErr != nil {
		t.Fatalf("invalid JSON report: %v\n%s", decErr, out.String())
	}
	if !rep.OK || rep.Hits != 0 || len(rep.Findings) != 0 {
		t.Fatalf("expected clean report, got %+v", rep)
	}

	emptyAllow := filepath.Join(t.TempDir(), "empty.allow")
	if err := os.WriteFile(emptyAllow, []byte("# empty baseline\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--full-tree",
		"--allow-baseline-file", emptyAllow,
		"--json",
	}, &out); err != nil {
		t.Fatalf("full-tree on Wave 1 specs should return 0 hits, got err=%v output=%s", err, out.String())
	}
}

func TestHygieneCheckRangeNegativeFixtures(t *testing.T) {
	cases := []struct {
		name     string
		file     string
		content  string
		commit   string
		wantHit  bool
		wantKind string
		wantPath string
		wantLine int
	}{
		{
			name:     "sensitive_secret",
			file:     "cfg.txt",
			content:  "line1\ntoken=" + strings.Join([]string{"sk", "testsecret1234567890"}, "-") + "\n",
			commit:   "add secret fixture",
			wantHit:  true,
			wantKind: "sensitive",
			wantPath: "cfg.txt",
			wantLine: 2,
		},
		{
			name:     "sensitive_pii",
			file:     "contact.txt",
			content:  "owner=" + strings.Join([]string{"alice", "example.org"}, "@") + "\n",
			commit:   "add pii fixture",
			wantHit:  true,
			wantKind: "sensitive",
			wantPath: "contact.txt",
			wantLine: 1,
		},
		{
			name:     "retired_model",
			file:     "notes.md",
			content:  "ok\nprefer " + strings.Join([]string{"gpt", "6.2", "astra"}, "-") + " here\n",
			commit:   "add retired model fixture",
			wantHit:  true,
			wantKind: "retired_model",
			wantPath: "notes.md",
			wantLine: 2,
		},
		{
			name:     "cgnat_lower_bound",
			file:     "net.txt",
			content:  "peer=" + strings.Join([]string{"100", "64", "1", "9"}, ".") + "\n",
			commit:   "add cgnat lower",
			wantHit:  true,
			wantKind: "cgnat",
			wantPath: "net.txt",
			wantLine: 1,
		},
		{
			name:     "cgnat_upper_bound",
			file:     "net2.txt",
			content:  "peer=" + strings.Join([]string{"100", "127", "255", "1"}, ".") + "\n",
			commit:   "add cgnat upper",
			wantHit:  true,
			wantKind: "cgnat",
			wantPath: "net2.txt",
			wantLine: 1,
		},
		{
			name:    "non_cgnat_clean",
			file:    "public_net.txt",
			content: "a=" + strings.Join([]string{"100", "63", "1", "9"}, ".") + "\nb=" + strings.Join([]string{"100", "128", "0", "1"}, ".") + "\n",
			commit:  "add non-cgnat addresses",
			wantHit: false,
		},
		{
			name:     "magicdns_two_label",
			file:     "hosts.txt",
			content:  "url=https://" + strings.Join([]string{"worker", "tail999", "ts", "net"}, ".") + "/status\n",
			commit:   "add magicdns fixture",
			wantHit:  true,
			wantKind: "magicdns",
			wantPath: "hosts.txt",
			wantLine: 1,
		},
		{
			name:    "magicdns_one_label_clean",
			file:    "hosts_ok.txt",
			content: "doc=" + strings.Join([]string{"onlyone", "ts", "net"}, ".") + "\n",
			commit:  "add one-label ts.net doc",
			wantHit: false,
		},
		{
			name:     "bundle_file",
			file:     "artifacts/export.bundle",
			content:  "placeholder\n",
			commit:   "add bundle file",
			wantHit:  true,
			wantKind: "bundle",
			wantPath: "artifacts/export.bundle",
			wantLine: 0,
		},
		{
			name:     "commit_message_leak",
			file:     "clean.txt",
			content:  "totally clean\n",
			commit:   "leak " + strings.Join([]string{"sk", "commitmsg1234567890"}, "-"),
			wantHit:  true,
			wantKind: "sensitive",
			wantPath: "commit:",
			wantLine: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo, baseSHA := initHygieneRepo(t)
			writeHygieneFile(t, repo, tc.file, tc.content)
			headSHA := commitHygieneAll(t, repo, tc.commit)

			var out bytes.Buffer
			err := runHygieneCheck(context.Background(), []string{
				"--repo", repo,
				"--range", baseSHA + ".." + headSHA,
				"--json",
			}, &out)
			if !tc.wantHit {
				if err != nil {
					t.Fatalf("expected 0 hits, got err=%v output=%s", err, out.String())
				}
				return
			}
			if err == nil {
				t.Fatalf("expected failure for %s, got nil (output=%s)", tc.name, out.String())
			}
			var rep hygieneReport
			if decErr := json.Unmarshal(out.Bytes(), &rep); decErr != nil {
				t.Fatalf("invalid JSON: %v\n%s", decErr, out.String())
			}
			if rep.OK || rep.Hits == 0 {
				t.Fatalf("expected non-empty findings, got %+v", rep)
			}
			matched := false
			for _, f := range rep.Findings {
				pathOK := f.Path == tc.wantPath || (strings.HasSuffix(tc.wantPath, ":") && strings.HasPrefix(f.Path, tc.wantPath))
				if pathOK && f.Line == tc.wantLine && f.Kind == tc.wantKind {
					matched = true
					break
				}
			}
			if !matched {
				t.Fatalf("expected finding (%s:%d:%s), got %+v", tc.wantPath, tc.wantLine, tc.wantKind, rep.Findings)
			}
		})
	}
}

func TestHygieneCheckWorktreeDelta(t *testing.T) {
	repo, _ := initHygieneRepo(t)

	// Pre-existing committed baseline leak must NOT fail --worktree-delta.
	baselineLeak := "old=" + strings.Join([]string{"100", "100", "10", "20"}, ".") + "\n"
	writeHygieneFile(t, repo, "baseline.txt", baselineLeak)
	commitHygieneAll(t, repo, "pre-existing baseline")

	var out bytes.Buffer
	if err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--worktree-delta",
	}, &out); err != nil {
		t.Fatalf("clean worktree-delta should ignore pre-existing baseline, got err=%v out=%s", err, out.String())
	}

	// Unstaged edit introducing MagicDNS FQDN.
	writeHygieneFile(t, repo, "baseline.txt", baselineLeak+"host="+strings.Join([]string{"dev", "tailnet1", "ts", "net"}, ".")+"\n")
	// Staged edit introducing retired model.
	writeHygieneFile(t, repo, "staged.txt", "model="+strings.Join([]string{"gemini", "4", "argon"}, "-")+"\n")
	if _, err := runtime.Git(repo, "add", "staged.txt"); err != nil {
		t.Fatal(err)
	}
	// Untracked file with secret + untracked .bundle file.
	writeHygieneFile(t, repo, "untracked.txt", "key="+strings.Join([]string{"sk", "untracked1234567890"}, "-")+"\n")
	writeHygieneFile(t, repo, "scratch.bundle", "bundle\n")

	out.Reset()
	err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--worktree-delta",
		"--json",
	}, &out)
	if err == nil {
		t.Fatalf("expected worktree-delta to fail on dirty/untracked leaks")
	}
	var rep hygieneReport
	if decErr := json.Unmarshal(out.Bytes(), &rep); decErr != nil {
		t.Fatalf("invalid JSON: %v\n%s", decErr, out.String())
	}
	want := map[hygieneFinding]bool{
		{Path: "baseline.txt", Line: 2, Kind: "magicdns"}:      true,
		{Path: "staged.txt", Line: 1, Kind: "retired_model"}:   true,
		{Path: "untracked.txt", Line: 1, Kind: "sensitive"}:    true,
		{Path: "scratch.bundle", Line: 0, Kind: "bundle"}:      true,
	}
	for _, f := range rep.Findings {
		delete(want, f)
	}
	if len(want) != 0 {
		t.Fatalf("missing expected worktree-delta findings %+v in %+v", want, rep.Findings)
	}
}

func TestHygieneCheckFullTreeAllowBaseline(t *testing.T) {
	repo, _ := initHygieneRepo(t)
	writeHygieneFile(t, repo, "legacy.txt",
		"clean\n"+
			"ip="+strings.Join([]string{"100", "77", "1", "2"}, ".")+"\n"+
			"secret="+strings.Join([]string{"sk", "legacysecret12345678"}, "-")+"\n")
	commitHygieneAll(t, repo, "baseline tracked file")

	// --full-tree without --allow-baseline-file must fail closed.
	var out bytes.Buffer
	if err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--full-tree",
	}, &out); err == nil {
		t.Fatal("expected --full-tree without --allow-baseline-file to fail")
	}

	// Empty allowlist fails on baseline hits.
	emptyAllow := filepath.Join(t.TempDir(), "empty.allow")
	if err := os.WriteFile(emptyAllow, []byte("# no exceptions\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--full-tree",
		"--allow-baseline-file", emptyAllow,
	}, &out); err == nil {
		t.Fatal("expected --full-tree with empty allowlist to fail")
	}
	if !strings.Contains(out.String(), "legacy.txt:2:cgnat") || !strings.Contains(out.String(), "legacy.txt:3:sensitive") {
		t.Fatalf("expected path:line:kind output, got:\n%s", out.String())
	}

	// Baseline allowlist suppresses known hits cleanly.
	allowFile := filepath.Join(t.TempDir(), "baseline.allow")
	if err := os.WriteFile(allowFile, []byte("# pre-existing baseline\nlegacy.txt:2:cgnat\nlegacy.txt:3:sensitive\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--full-tree",
		"--allow-baseline-file", allowFile,
		"--json",
	}, &out); err != nil {
		t.Fatalf("expected allowlisted full-tree to pass, got err=%v out=%s", err, out.String())
	}
	var rep hygieneReport
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatal(err)
	}
	if !rep.OK || rep.Hits != 0 || rep.Allowlisted != 2 {
		t.Fatalf("expected 0 hits and 2 allowlisted, got %+v", rep)
	}

	// New non-allowlisted tracked hit still fails.
	writeHygieneFile(t, repo, "new.txt", "host="+strings.Join([]string{"api", "corp9", "ts", "net"}, ".")+"\n")
	commitHygieneAll(t, repo, "new leak")
	out.Reset()
	if err := runHygieneCheck(context.Background(), []string{
		"--repo", repo,
		"--full-tree",
		"--allow-baseline-file", allowFile,
		"--json",
	}, &out); err == nil {
		t.Fatal("expected new non-allowlisted tracked hit to fail")
	}
	var rep2 hygieneReport
	if err := json.Unmarshal(out.Bytes(), &rep2); err != nil {
		t.Fatal(err)
	}
	if rep2.OK || rep2.Hits != 1 || rep2.Allowlisted != 2 || len(rep2.Findings) != 1 || rep2.Findings[0] != (hygieneFinding{Path: "new.txt", Line: 1, Kind: "magicdns"}) {
		t.Fatalf("unexpected report after new leak: %+v", rep2)
	}
}

func TestHygieneCheckWrapperScript(t *testing.T) {
	script := filepath.Join("..", "..", "ops", "cutover", "hygiene-check.sh")
	st, err := os.Stat(script)
	if err != nil {
		t.Fatalf("stat wrapper script: %v", err)
	}
	if st.Mode()&0o111 == 0 {
		t.Fatalf("wrapper script must be executable, mode=%o", st.Mode())
	}
	repoRoot := filepath.Join("..", "..", "..")
	if inside, err := runtime.Git(repoRoot, "rev-parse", "--is-inside-work-tree"); err == nil && strings.TrimSpace(inside) == "true" {
		out, err := runtime.Git(repoRoot, "ls-files", "-s", "--", "v3/ops/cutover/hygiene-check.sh")
		if err != nil {
			t.Fatalf("git ls-files wrapper script: %v", err)
		}
		if fields := strings.Fields(out); len(fields) == 0 || fields[0] != "100755" {
			t.Fatalf("wrapper script git mode must be 100755, got %q", out)
		}
	}
	if out, err := exec.Command("bash", "-n", script).CombinedOutput(); err != nil {
		t.Fatalf("bash -n failed: %v\n%s", err, string(out))
	}

	tmp := t.TempDir()
	marker := filepath.Join(tmp, "calls.log")
	fakeDFC := filepath.Join(tmp, "dfc")
	fakeDoctor := filepath.Join(tmp, "hc-space-doctor")
	if err := os.WriteFile(fakeDFC, []byte("#!/usr/bin/env bash\necho \"dfc:$*\" >> \""+marker+"\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fakeDoctor, []byte("#!/usr/bin/env bash\necho \"doctor:ok\" >> \""+marker+"\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(script, "--repo", tmp, "--worktree-delta", "--with-doctor")
	cmd.Env = append(os.Environ(), "DFC_BIN="+fakeDFC, "HC_SPACE_DOCTOR_BIN="+fakeDoctor)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("wrapper failed: %v\n%s", err, string(out))
	}
	logBytes, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	got := strings.TrimSpace(string(logBytes))
	want := "dfc:hygiene-check --repo " + tmp + " --worktree-delta\ndoctor:ok"
	if got != want {
		t.Fatalf("wrapper invocation mismatch:\ngot:\n%s\nwant:\n%s", got, want)
	}
}
