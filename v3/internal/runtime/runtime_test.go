package runtime

import (
	"crypto/rand"
	"df3/internal/verify"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func repo(t *testing.T) (string, string) {
	d := t.TempDir()
	t.Setenv("HOME", d)
	if e := os.WriteFile(filepath.Join(d, "unit.cjs"), []byte("require('node:test')('unit',()=>{})"), 0600); e != nil {
		t.Fatal(e)
	}
	var sha string
	for _, a := range [][]string{{"init", "-b", "main"}, {"add", "."}, {"commit", "-m", "base"}, {"rev-parse", "HEAD"}} {
		v, e := Git(d, a...)
		if e != nil {
			t.Fatal(e)
		}
		sha = v
	}
	return d, sha
}
func TestPatchFence(t *testing.T) {
	d, sha := repo(t)
	j := Job{Tree: d, SHA: sha, ID: "try", Role: "worker"}
	p := "diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+sample\n"
	for _, v := range []string{"sample", "secret=" + rand.Text()} {
		scope := []string{"new"}
		if v == "sample" {
			scope = []string{"other/"}
		}
		if _, e := apply(j, scope, strings.ReplaceAll(p, "sample", v)); e == nil || !Clean(d, sha) {
			t.Fatal("scope")
		}
	}
	if got, e := apply(j, []string{"new"}, p); e != nil || got == sha || !Clean(d, got) {
		t.Fatal(e)
	}
}
func TestRouting(t *testing.T) {
	bad := pool[0]
	bad.Model = "retired"
	if bad.Valid() {
		t.Fatal("unapproved")
	}
	if _, e := Route(pool, nil); e == nil {
		t.Fatal("unknown")
	}
	s, e := Route(pool, map[string]int{"codex/gpt-6.3-astra": 3, "agy/gemini-4-neon": 80})
	if e != nil || s.Family != "google" {
		t.Fatal(s, e)
	}
	for i, field := range []string{"brownfield", "bluefield", "greenfield"} {
		if v, e := Effort("go", "", field); e != nil || v != []string{"medium", "high", "persistent"}[i] {
			t.Fatal(field)
		}
	}
	if _, e := PlanEffort(Step{Stack: "python", Field: "greenfield", NewService: true}); e == nil {
		t.Fatal("stack")
	}
	if _, e := PlanEffort(Step{Stack: "python", Exception: "ML_DSP_EXCEPTION: NumPy", Field: "greenfield", NewService: true}); e != nil {
		t.Fatal(e)
	}
}
func TestTrust(t *testing.T) {
	home, tree := t.TempDir(), t.TempDir()
	for range 2 {
		if Trust(home, tree) != nil {
			t.Fatal("trust")
		}
	}
	p := filepath.Join(home, ".codex", "config.toml")
	f, e := os.Stat(p)
	if e != nil || f.Mode().Perm() != 0600 || Trust(home, p) == nil {
		t.Fatal("mode")
	}
}
func TestWatchdog(t *testing.T) {
	dir := t.TempDir()
	j := Job{ID: "slow", Seat: pool[0], Role: "critic", Tree: dir, ReadOnly: true, SHA: strings.Repeat("a", 40)}
	path := filepath.Join(dir, j.ID)
	runner := path + ".sh"
	os.WriteFile(runner, []byte("#!/bin/sh\nsleep 10\n"), 0700)
	v := ticket{Job: j, Runner: runner, Nonce: rand.Text(), ExternalIsolation: true, Wall: 2 * time.Second, Idle: 100 * time.Millisecond}
	b, _ := json.Marshal(v)
	if Atomic(path, b) != nil || Batch(t.Context(), path) != nil {
		t.Fatal("ticket")
	}
	r, e := Receipt(path)
	if e != nil || r.Verdict != "TIMEOUT" || Batch(t.Context(), path) == nil {
		t.Fatal("watchdog")
	}
	v.Nonce = rand.Text()
	b, _ = json.Marshal(v)
	if Atomic(path, b) != nil {
		t.Fatal("write")
	}
	if _, e = Receipt(path); e == nil {
		t.Fatal("stale receipt")
	}
}
func TestMeasured(t *testing.T) {
	d, sha := repo(t)
	var out strings.Builder
	if e := FileCheck([]string{"run", sha, "node", "--test", "--test-reporter=tap", filepath.Join(d, "unit.cjs")}, &out); e != nil {
		t.Fatal(e)
	}
	var r Result
	if json.Unmarshal([]byte(out.String()), &r) != nil || r.Exit != 0 || r.MiB < 1 || !verify.Passed(verify.Parse("node", []byte(r.Output))) {
		t.Fatal("resource receipt")
	}
}
