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

func TestStdoutKeepsBatchAlive(t *testing.T) {
	dir := t.TempDir()
	j := Job{ID: "active", Seat: pool[0], Role: "check", Tree: dir, SHA: strings.Repeat("a", 40)}
	runner := filepath.Join(dir, "runner")
	reply, _ := json.Marshal(Result{ID: j.ID, SHA: j.SHA, Verdict: "DONE"})
	script := "#!/bin/sh\nfor i in 1 2 3 4 5 6 7; do printf ' '; sleep .2; done\necho '" + string(reply) + "'\n"
	if err := os.WriteFile(runner, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	g := Gateway{Runner: runner, Dir: dir, Idle: 800 * time.Millisecond, Wall: 5 * time.Second, ExternalIsolation: true}
	if r, err := g.Call(t.Context(), j); err != nil || r.Verdict != "DONE" {
		t.Fatal(r.Verdict, err)
	}
}

func TestModelProse(t *testing.T) {
	if SensitiveDiff("+"+"1700000000000\n") || !SensitiveDiff("++"+strings.Repeat("1", 11)+"\n") {
		t.Fatal("diff marker changed phone detection")
	}
	for _, model := range []string{"gpt-4", "gpt-4o", "gemini-2.5-pro", "claude-code"} {
		if err := scanLines(strings.NewReader("+Compare "+model), true); err != nil || ModelsAllowed(model) {
			t.Error(model, err)
		}
	}
	for _, parts := range [][]string{{"gemini", "4", "argon"}, {"gpt", "6.2", "astra"}, {"gpt", "6.2", "sol"}, {"claude", "sonnet", "4"}} {
		line := "+Example " + strings.ToUpper(strings.Join(parts, "-")) + "-latest"
		if err := scanLines(strings.NewReader(line), true); err == nil || !strings.HasPrefix(err.Error(), "HYGIENE_MODEL") {
			t.Error("missed retired family", err)
		}
	}
}

func TestDirtyWorkerLimit(t *testing.T) {
	_, j := cliJob(t, pool[0], "worker")
	if err := os.WriteFile(filepath.Join(j.Tree, "unit.cjs"), []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	v := Submission{Command: "verdict", Verdict: "LIMIT", Run: j.ID, Dir: j.Tree}
	r, err := j.validate(v)
	if err != nil || r.SHA != j.SHA || r.Verdict != "LIMIT" {
		t.Fatal("limit rejected", err)
	}
	if _, err = j.checkReceipt(r); err != nil {
		t.Fatal("terminal recheck", err)
	}
	if _, err = j.CheckHead(j.SHA); err == nil {
		t.Fatal("dirty submission")
	}
	j.Role, j.ReadOnly = "critic", true
	if _, err = j.validate(v); err == nil {
		t.Fatal("dirty read-only verdict")
	}
}

func TestBatchReviewJobSanitized(t *testing.T) {
	dir := t.TempDir()
	capturedPath := filepath.Join(dir, "captured.json")
	runner := filepath.Join(dir, "runner.sh")
	script := "#!/bin/sh\ncat > '" + capturedPath + "'\n" +
		`printf '{"ID":"rev1","SHA":"` + strings.Repeat("a", 40) + `","Verdict":"APPROVE"}\n'` + "\n"
	if err := os.WriteFile(runner, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"critic", "arbiter"} {
		_ = os.Remove(capturedPath)
		j := Job{
			ID:                 "rev1",
			Role:               role,
			Tree:               dir,
			SHA:                strings.Repeat("a", 40),
			ReadOnly:           true,
			Seat:               pool[0],
			Pool:               pool,
			Feedback:           "SENSITIVE_PRIOR_FEEDBACK_LEAK",
			AgyMode:            AgyModeInteractivePersist,
			VerifyCmd:          "go test ./...",
			Deliverables:       []string{"reports/out.md"},
			WaveTimeoutSeconds: 1800,
			MaxWaves:           6,
			WallBudgetSeconds:  7200,
			MaxContinuations:   4,
		}
		// 1. Verify commandData (sandbox batch driver stdin) strips all worker/blind-sensitive fields.
		cmdPayload := commandData(j)
		for _, forbidden := range []string{"SENSITIVE_PRIOR_FEEDBACK_LEAK", pool[0].Model, pool[1].Model, AgyModeInteractivePersist, "reports/out.md"} {
			if strings.Contains(string(cmdPayload), forbidden) {
				t.Fatalf("role=%s commandData leaked %q: %s", role, forbidden, cmdPayload)
			}
		}
		// 2. Verify ExternalIsolation batch adapter stdin strips all worker/blind-sensitive fields.
		g := Gateway{Runner: runner, Dir: t.TempDir(), Idle: 2 * time.Second, Wall: 5 * time.Second, ExternalIsolation: true}
		res, err := g.Call(t.Context(), j)
		if err != nil || res.Verdict != "APPROVE" {
			t.Fatalf("role=%s batch call failed: res=%+v err=%v", role, res, err)
		}
		raw, err := os.ReadFile(capturedPath)
		if err != nil {
			t.Fatal(err)
		}
		var got Job
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatal(err)
		}
		if got.Feedback != "" || len(got.Pool) != 0 || got.Seat != (Seat{}) || got.AgyMode != "" || got.VerifyCmd != "" || len(got.Deliverables) != 0 || got.MaxWaves != 0 || got.WallBudgetSeconds != 0 {
			t.Fatalf("role=%s ExternalIsolation batch leaked fields: %+v", role, got)
		}
		for _, forbidden := range []string{"SENSITIVE_PRIOR_FEEDBACK_LEAK", pool[0].Model, pool[1].Model, AgyModeInteractivePersist, "reports/out.md"} {
			if strings.Contains(string(raw), forbidden) {
				t.Fatalf("role=%s ExternalIsolation stdin leaked %q: %s", role, forbidden, raw)
			}
		}
	}
}
