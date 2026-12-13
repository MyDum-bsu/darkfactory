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
	if got := strings.Join(checkScratch(Job{Role: "check", Args: []string{"go", "test"}}), " "); got != "--tmpfs /run/df3-go:rw,nosuid,nodev,exec,size=384m -e GOTMPDIR=/run/df3-go" {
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
