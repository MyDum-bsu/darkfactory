package runtime

import (
	"df3/internal/strict"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGoScratch(t *testing.T) {
	for _, j := range []Job{{Role: "worker", Args: []string{"go"}}, {Role: "check"}, {Role: "check", Args: []string{"node"}}, {Role: "check", Args: []string{"playwright"}}} {
		if checkScratch(j) != nil {
			t.Fatal("executable tmpfs granted")
		}
	}
	if got := strings.Join(checkScratch(Job{Role: "check", Args: []string{"go", "test"}}), " "); got != "--tmpfs /run/df3-go:rw,nosuid,nodev,exec,size=2048m -e GOTMPDIR=/run/df3-go" {
		t.Fatal(got)
	}
}
func TestDriverBoundaries(t *testing.T) {
	for _, raw := range []string{`{"Verdict":"DONE","verdict":"APPROVE"}`, `{"Verdict":"DONE"} {}`, `{"Steps":[{"Model":{"Family":"google","FAMILY":"openai"}}]}`, `{"choices":[{"message":{"content":"a","content":"b"}}]}`} {
		var r Result
		if strict.Decode([]byte(raw), &r) == nil {
			t.Fatal("ambiguous driver data")
		}
	}
	dir := t.TempDir()
	t.Chdir(dir)
	if e := os.Symlink(t.TempDir(), filepath.Join(dir, "link")); e != nil {
		t.Fatal(e)
	}
	if _, e := source(Job{Scope: []string{"link/module"}}); e == nil {
		t.Fatal("symlink parent")
	}
}
func TestCommittedScope(t *testing.T) {
	d, base := repo(t)
	if e := os.WriteFile(filepath.Join(d, "module"), []byte("data"), 0600); e != nil {
		t.Fatal(e)
	}
	git := func(a ...string) string {
		v, e := Git(d, a...)
		if e != nil {
			t.Fatal(e)
		}
		return v
	}
	git("add", "module")
	git("commit", "-m", "module")
	sha := git("rev-parse", "HEAD")
	if WithinScope(d, base, sha, []string{"other"}) || !WithinScope(d, base, sha, []string{"module"}) {
		t.Fatal("fence")
	}
	git("mv", "module", "renamed")
	git("commit", "-m", "rename")
	if !Hygiene(d, sha, git("rev-parse", "HEAD")) || WithinScope(d, sha, git("rev-parse", "HEAD"), []string{"module"}) {
		t.Fatal("a rename must cover both sides of the fence")
	}
	if ModelsAllowed(strings.Join([]string{"claude", "sonnet", "unapproved"}, "-")) {
		t.Fatal("retired")
	}
}

func TestSandboxToolsMountArgs(t *testing.T) {
	d, sha := repo(t)
	toolsDir := t.TempDir()
	for _, sub := range []string{"bin", "go/bin", "node/bin", "gomodcache", "python"} {
		if err := os.MkdirAll(filepath.Join(toolsDir, sub), 0700); err != nil {
			t.Fatal(err)
		}
	}
	tk := ticket{
		Tools: toolsDir,
		Job: Job{
			ID:       "chk1",
			Role:     "check",
			Tree:     d,
			SHA:      sha,
			ReadOnly: true,
			Seat:     pool[0],
			Args:     []string{"command", "go version && node --version && pytest --version"},
		},
	}
	cmd, err := sandbox(t.Context(), tk)
	if err != nil {
		t.Fatalf("sandbox with tools failed: %v", err)
	}
	joined := strings.Join(cmd.Args, " ")
	for _, want := range []string{
		"--ro-bind " + toolsDir + " /tools",
		"/tools/bin:/tools/go/bin:/tools/node/bin:/usr/local/bin:/usr/bin:/bin",
		"--setenv GOROOT /tools/go",
		"--setenv GOMODCACHE /tools/gomodcache",
		"--setenv PYTHONPATH /tools/python",
		"--setenv GOTMPDIR /tmp/go-tmp",
		"--setenv GOCACHE /tmp/go-cache",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("bwrap args missing %q:\n%s", want, joined)
		}
	}
	// Missing tools dir must fail closed.
	tk.Tools = filepath.Join(toolsDir, "missing")
	if _, err := sandbox(t.Context(), tk); err == nil {
		t.Fatal("sandbox accepted nonexistent tools dir")
	}
}
