package runtime

import (
	"bytes"
	"crypto/rand"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/verify"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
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

func TestHerdrFinishKeepOffBeforeKill(t *testing.T) {
	setupFakeHC := func(t *testing.T, term terminal, failKeep bool, finishOnKeep bool) (string, string) {
		t.Helper()
		binDir := t.TempDir()
		logPath := filepath.Join(binDir, "hc.log")
		statePath := filepath.Join(binDir, "state")
		liveJSON, err := json.Marshal(term)
		if err != nil {
			t.Fatal(err)
		}
		finTerm := term
		finTerm.State = "finished"
		finJSON, err := json.Marshal(finTerm)
		if err != nil {
			t.Fatal(err)
		}
		livePath := filepath.Join(binDir, "live.json")
		finPath := filepath.Join(binDir, "fin.json")
		if err := os.WriteFile(livePath, liveJSON, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(finPath, finJSON, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(statePath, []byte("live"), 0600); err != nil {
			t.Fatal(err)
		}
		keepAction := `printf '{"ok":true}\n'`
		if finishOnKeep {
			keepAction = `printf 'finished' > "` + statePath + `"; printf '{"ok":true}\n'`
		}
		if failKeep {
			keepAction = `printf '{"error":{"kind":"keep_failed"}}\n'; exit 1`
		}
		script := `#!/bin/sh
printf '%s\n' "$*" >> "` + logPath + `"
case "$1" in
get)
	if [ "$(cat "` + statePath + `")" = "finished" ]; then
		cat "` + finPath + `"
	else
		cat "` + livePath + `"
	fi
	;;
keep)
	` + keepAction + `
	;;
kill)
	printf 'finished' > "` + statePath + `"
	cat "` + finPath + `"
	;;
*)
	exit 2
	;;
esac
`
		hcPath := filepath.Join(binDir, "hc")
		if err := os.WriteFile(hcPath, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
		return logPath, hcPath
	}

	cases := []struct {
		name string
		seat Seat
		role string
		mode string
	}{
		{"agy_worker", Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}, "worker", AgyModeInteractivePersist},
		{"devin_critic", Seat{Provider: "devin", Family: "devin", Model: "swe-2.1"}, "critic", ""},
		{"pi_codex_critic", Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}, "critic", CodexModePi},
		{"native_codex_worker", Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}, "worker", ""},
		{"pi_worker", Seat{Provider: "pi", Family: "openai", Model: "gpt-6.3-astra"}, "worker", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g, j := cliJob(t, tc.seat, tc.role)
			l, err := newLaunch(j, *g.Interactive)
			if err != nil {
				t.Fatal(err)
			}
			l.Mode = tc.mode
			tk := ticket{Job: j, Terminal: l, Space: g.Space, Nonce: rand.Text()}
			labels := tk.labels()
			if labels["herdr.space"] != g.Space || labels["space"] != g.Space {
				t.Fatalf("expected both herdr.space and space=%q, got %+v", g.Space, labels)
			}
			if keep, _ := tk.command(map[string]string{})["keep"].(bool); !keep {
				t.Fatalf("expected keep=true for %s", tc.name)
			}
			b := binding{Address: "t9", PID: 4242}
			term := terminal{Address: b.Address, Name: j.ID, Cwd: l.Dir, State: "live", PID: b.PID, Argv: l.Argv, Labels: labels}
			logPath, _ := setupFakeHC(t, term, false, false)

			if err := tk.finish(b); err != nil {
				t.Fatalf("finish failed for %s: %v", tc.name, err)
			}
			rawLog, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(string(rawLog)), "\n")
			keepIdx, killIdx := -1, -1
			for i, line := range lines {
				if strings.HasPrefix(line, "keep --off --json -- "+b.Address) && keepIdx == -1 {
					keepIdx = i
				}
				if strings.HasPrefix(line, "kill --json -- "+b.Address) && killIdx == -1 {
					killIdx = i
				}
			}
			if keepIdx < 0 || killIdx < 0 || keepIdx >= killIdx {
				t.Fatalf("expected keep --off before kill, got log:\n%s", rawLog)
			}
		})
	}

	t.Run("keep_off_failure_aborts_before_kill", func(t *testing.T) {
		g, j := cliJob(t, Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}, "worker")
		l, err := newLaunch(j, *g.Interactive)
		if err != nil {
			t.Fatal(err)
		}
		tk := ticket{Job: j, Terminal: l, Space: g.Space, Nonce: rand.Text()}
		b := binding{Address: "t10", PID: 5252}
		term := terminal{Address: b.Address, Name: j.ID, Cwd: l.Dir, State: "live", PID: b.PID, Argv: l.Argv, Labels: tk.labels()}
		logPath, _ := setupFakeHC(t, term, true, false)

		if err := tk.finish(b); err == nil {
			t.Fatal("expected finish to fail when keep --off fails on live terminal")
		}
		rawLog, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(rawLog), "kill --json") {
			t.Fatalf("kill must not be called when keep --off fails on live terminal, log:\n%s", rawLog)
		}
	})

	t.Run("terminal_finishes_during_keep_off", func(t *testing.T) {
		g, j := cliJob(t, Seat{Provider: "devin", Family: "devin", Model: "swe-2.1"}, "critic")
		l, err := newLaunch(j, *g.Interactive)
		if err != nil {
			t.Fatal(err)
		}
		tk := ticket{Job: j, Terminal: l, Space: g.Space, Nonce: rand.Text()}
		b := binding{Address: "t11", PID: 6262}
		term := terminal{Address: b.Address, Name: j.ID, Cwd: l.Dir, State: "live", PID: b.PID, Argv: l.Argv, Labels: tk.labels()}
		logPath, _ := setupFakeHC(t, term, false, true)

		if err := tk.finish(b); err != nil {
			t.Fatalf("expected nil when terminal finishes during keep --off, got %v", err)
		}
		rawLog, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(rawLog), "keep --off --json -- "+b.Address) || strings.Contains(string(rawLog), "kill --json") {
			t.Fatalf("expected keep --off without kill when already finished, log:\n%s", rawLog)
		}
	})
}

func TestIntersectScopeAndEmptyFailClosed(t *testing.T) {
	// Both empty -> unrestricted nil.
	if got, err := IntersectScope(nil, nil); err != nil || got != nil {
		t.Fatalf("expected nil, nil for empty inputs, got %v, %v", got, err)
	}
	// Single non-empty side returns a clone of that side.
	if got, err := IntersectScope([]string{"src/a.go"}, nil); err != nil || !slices.Equal(got, []string{"src/a.go"}) {
		t.Fatalf("expected task scope passthrough, got %v, %v", got, err)
	}
	if got, err := IntersectScope(nil, []string{"src/"}); err != nil || !slices.Equal(got, []string{"src/"}) {
		t.Fatalf("expected project scope passthrough, got %v, %v", got, err)
	}
	// Overlapping file/dir combinations keep the tighter intersection.
	cases := []struct {
		name string
		a, b []string
		want []string
	}{
		{"file_in_dir", []string{"src/a.go", "docs/b.md"}, []string{"src/"}, []string{"src/a.go"}},
		{"dir_contains_file", []string{"src/"}, []string{"src/a.go", "docs/b.md"}, []string{"src/a.go"}},
		{"sub_dir_in_dir", []string{"v3/internal/runtime/"}, []string{"v3/"}, []string{"v3/internal/runtime/"}},
		{"dir_contains_sub_dir", []string{"v3/"}, []string{"v3/internal/runtime/"}, []string{"v3/internal/runtime/"}},
		{"exact_match", []string{"a.go", "b.go"}, []string{"b.go", "c.go"}, []string{"b.go"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := IntersectScope(tc.a, tc.b)
			if err != nil || !slices.Equal(got, tc.want) {
				t.Fatalf("IntersectScope(%v, %v) = %v, %v; want %v, nil", tc.a, tc.b, got, err, tc.want)
			}
		})
	}
	// Disjoint non-empty scopes MUST fail closed with SCOPE_EMPTY (never unrestricted nil).
	disjoint := [][2][]string{
		{{"docs/a.md"}, {"src/"}},
		{{"src/"}, {"src2/"}},
		{{"src"}, {"src/"}},
		{{"a.go"}, {"b.go"}},
	}
	for _, pair := range disjoint {
		got, err := IntersectScope(pair[0], pair[1])
		if err == nil || !strings.HasPrefix(fault.Text(err, ""), "SCOPE_EMPTY · ") || got != nil {
			t.Fatalf("IntersectScope(%v, %v) must fail closed with SCOPE_EMPTY, got %v, %v", pair[0], pair[1], got, err)
		}
	}
}

func TestGatewayScopeParityInteractiveAndBatch(t *testing.T) {
	// 1. Batch ExternalIsolation: effectiveScope assigned to BOTH Job.Scope and ticket.Scope.
	t.Run("batch_external_isolation_parity", func(t *testing.T) {
		dir := t.TempDir()
		capturedPath := filepath.Join(dir, "captured.json")
		runner := filepath.Join(dir, "runner.sh")
		sha := strings.Repeat("b", 40)
		script := "#!/bin/sh\ncat > '" + capturedPath + "'\n" +
			`printf '{"ID":"batch1","SHA":"` + sha + `","Verdict":"DONE"}\n'` + "\n"
		if err := os.WriteFile(runner, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		spool := t.TempDir()
		g := Gateway{
			Runner:            runner,
			Dir:               spool,
			Scope:             []string{"src/", "docs/"},
			Idle:              2 * time.Second,
			Wall:              5 * time.Second,
			ExternalIsolation: true,
		}
		j := Job{
			ID:        "batch1",
			Role:      "worker",
			Tree:      dir,
			SHA:       sha,
			Seat:      pool[0],
			Scope:     []string{"src/allowed.go", "other/nope.go"},
			ScopeMode: "strict",
		}
		res, err := g.Call(t.Context(), j)
		if err != nil || res.Verdict != "DONE" {
			t.Fatalf("batch Call failed: res=%+v err=%v", res, err)
		}
		// Verify ticket saved to spool has BOTH tk.Job.Scope and tk.Scope == ["src/allowed.go"].
		rawTicket, err := os.ReadFile(filepath.Join(spool, j.ID))
		if err != nil {
			t.Fatal(err)
		}
		var tk ticket
		if err := json.Unmarshal(rawTicket, &tk); err != nil {
			t.Fatal(err)
		}
		wantScope := []string{"src/allowed.go"}
		if !slices.Equal(tk.Scope, wantScope) || !slices.Equal(tk.Job.Scope, wantScope) {
			t.Fatalf("ticket scope mismatch: tk.Scope=%v tk.Job.Scope=%v want=%v", tk.Scope, tk.Job.Scope, wantScope)
		}
		// Verify stdin Job passed to runner received the same effectiveScope.
		rawJob, err := os.ReadFile(capturedPath)
		if err != nil {
			t.Fatal(err)
		}
		var gotJob Job
		if err := json.Unmarshal(rawJob, &gotJob); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(gotJob.Scope, wantScope) {
			t.Fatalf("runner stdin Job.Scope=%v want=%v", gotJob.Scope, wantScope)
		}
	})

	// 2. Empty intersection fails closed in BOTH batch and interactive gateways without creating a ticket.
	t.Run("empty_intersection_fail_closed_batch_and_interactive", func(t *testing.T) {
		sha := strings.Repeat("c", 40)
		// Batch gateway
		spoolBatch := t.TempDir()
		gb := Gateway{
			Runner: "/usr/bin/false",
			Dir:    spoolBatch,
			Scope:  []string{"src/"},
			Idle:   2 * time.Second,
			Wall:   5 * time.Second,
		}
		jb := Job{ID: "empty1", Role: "worker", Tree: spoolBatch, SHA: sha, Seat: pool[0], Scope: []string{"docs/only.md"}}
		if _, err := gb.Call(t.Context(), jb); err == nil || !strings.HasPrefix(fault.Text(err, ""), "SCOPE_EMPTY · ") {
			t.Fatalf("expected SCOPE_EMPTY for batch empty intersection, got %v", err)
		}
		if _, err := os.Stat(filepath.Join(spoolBatch, jb.ID)); !os.IsNotExist(err) {
			t.Fatalf("ticket must not be created on SCOPE_EMPTY")
		}
		// Interactive gateway
		gInt, jInt := cliJob(t, pool[0], "worker")
		gInt.Scope = []string{"src/"}
		jInt.Scope = []string{"docs/only.md"}
		if _, err := gInt.Call(t.Context(), jInt); err == nil || !strings.HasPrefix(fault.Text(err, ""), "SCOPE_EMPTY · ") {
			t.Fatalf("expected SCOPE_EMPTY for interactive empty intersection, got %v", err)
		}
		if _, err := os.Stat(filepath.Join(gInt.Dir, jInt.ID)); !os.IsNotExist(err) {
			t.Fatalf("interactive ticket must not be created on SCOPE_EMPTY")
		}
	})

	// 3. Interactive mailbox parity: context exposes effectiveScope; submit enforces strict effectiveScope,
	//    and sandbox batch patch apply enforces the exact same effectiveScope.
	t.Run("interactive_mailbox_and_batch_patch_parity", func(t *testing.T) {
		g, j := cliJob(t, pool[0], "worker")
		g.Scope = []string{"src/", "docs/"}
		j.Scope = []string{"src/allowed.go"}
		j.ScopeMode = "strict"
		j.BaseAfterDeps = j.SHA

		eff, err := IntersectScope(j.Scope, g.Scope)
		if err != nil || !slices.Equal(eff, []string{"src/allowed.go"}) {
			t.Fatalf("unexpected effectiveScope: %v %v", eff, err)
		}
		j.Scope = eff
		tk := ticket{Job: j, Scope: eff, Nonce: rand.Text()}
		m, err := openMailbox(t.Context(), g.Interactive.Root, filepath.Join(g.Dir, j.ID), tk)
		if err != nil {
			t.Fatal(err)
		}
		defer m.stop()

		origDir, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chdir(j.Tree); err != nil {
			t.Fatal(err)
		}
		defer os.Chdir(origDir)
		t.Setenv("DF3_RUN_ID", j.ID)
		t.Setenv("DF3_RUN_RECEIPT", m.Addr().String())
		t.Setenv("DF3_RUN_PROOF", m.key)

		// df3 context returns effectiveScope
		var ctxBuf bytes.Buffer
		if err := Send(t.Context(), Submission{Command: "context", Run: j.ID}, &ctxBuf); err != nil {
			t.Fatalf("context failed: %v", err)
		}
		var ctxJob Job
		if err := json.Unmarshal(ctxBuf.Bytes(), &ctxJob); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(ctxJob.Scope, eff) {
			t.Fatalf("interactive context Scope=%v want=%v", ctxJob.Scope, eff)
		}

		// Batch patch apply rejects docs/outside.md (in g.Scope, outside effectiveScope)
		outsidePatch := "diff --git a/docs/outside.md b/docs/outside.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/outside.md\n@@ -0,0 +1 @@\n+nope\n"
		if _, err := apply(j, tk.Scope, outsidePatch); err == nil {
			t.Fatal("batch apply must reject path outside effectiveScope even when inside g.Scope")
		}

		// Interactive submit also rejects docs/outside.md with SCOPE_STRICT
		if err := os.MkdirAll(filepath.Join(j.Tree, "docs"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(j.Tree, "docs", "outside.md"), []byte("nope\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Git(j.Tree, "add", "docs/outside.md"); err != nil {
			t.Fatal(err)
		}
		if _, err := Git(j.Tree, "commit", "-m", "outside"); err != nil {
			t.Fatal(err)
		}
		badSHA, err := Git(j.Tree, "rev-parse", "HEAD")
		if err != nil {
			t.Fatal(err)
		}
		var subBuf bytes.Buffer
		err = Send(t.Context(), Submission{Command: "submit", Run: j.ID, SHA: badSHA, Evidence: "tried outside"}, &subBuf)
		if err == nil || !strings.Contains(err.Error(), "SCOPE_STRICT") {
			t.Fatalf("interactive submit must reject outside effectiveScope with SCOPE_STRICT, got %v", err)
		}

		// Reset to base and commit inside effectiveScope -> accepted by interactive submit
		if _, err := Git(j.Tree, "reset", "--hard", j.SHA); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(j.Tree, "src"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(j.Tree, "src", "allowed.go"), []byte("package src\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Git(j.Tree, "add", "src/allowed.go"); err != nil {
			t.Fatal(err)
		}
		if _, err := Git(j.Tree, "commit", "-m", "inside"); err != nil {
			t.Fatal(err)
		}
		goodSHA, err := Git(j.Tree, "rev-parse", "HEAD")
		if err != nil {
			t.Fatal(err)
		}
		subBuf.Reset()
		if err := Send(t.Context(), Submission{Command: "submit", Run: j.ID, SHA: goodSHA, Evidence: "inside scope"}, &subBuf); err != nil {
			t.Fatalf("interactive submit inside effectiveScope failed: %v", err)
		}
	})
}

func TestFastTrackSubmitBoundaries(t *testing.T) {
	makeLines := func(prefix string, n int) []byte {
		var b strings.Builder
		for i := range n {
			fmt.Fprintf(&b, "%s line %d\n", prefix, i+1)
		}
		return []byte(b.String())
	}
	initFT := func(t *testing.T, urgent bool) (Job, string) {
		t.Helper()
		_, j := cliJob(t, pool[0], "worker")
		j.Scope = nil
		j.ScopeMode = "strict"
		j.BaseAfterDeps = j.SHA
		j.FastTrack = true
		j.UrgentIncident = urgent
		return j, j.SHA
	}
	commitAll := func(t *testing.T, dir, msg string) string {
		t.Helper()
		if _, err := Git(dir, "add", "-A"); err != nil {
			t.Fatal(err)
		}
		if _, err := Git(dir, "commit", "-m", msg); err != nil {
			t.Fatal(err)
		}
		sha, err := Git(dir, "rev-parse", "HEAD")
		if err != nil {
			t.Fatal(err)
		}
		return sha
	}
	submit := func(j Job, sha string) error {
		_, err := j.validate(Submission{
			Command:  "submit",
			Run:      j.ID,
			Dir:      j.Tree,
			SHA:      sha,
			Evidence: "fast-track test",
		})
		return err
	}

	// 1. Exactly 1 file and 20 added+deleted lines -> PASS.
	t.Run("pass_1_file_20_lines", func(t *testing.T) {
		j, _ := initFT(t, false)
		if err := os.WriteFile(filepath.Join(j.Tree, "ft.txt"), makeLines("ok", 20), 0644); err != nil {
			t.Fatal(err)
		}
		sha := commitAll(t, j.Tree, "add 20 lines")
		if err := submit(j, sha); err != nil {
			t.Fatalf("expected 1 file / 20 lines fast-track to pass, got %v", err)
		}
	})

	// 2. 1 file and 21 lines (non-urgent) -> FAST_TRACK_EXCEEDED; urgent -> PASS.
	t.Run("21_lines_normal_vs_urgent", func(t *testing.T) {
		j, _ := initFT(t, false)
		if err := os.WriteFile(filepath.Join(j.Tree, "ft.txt"), makeLines("big", 21), 0644); err != nil {
			t.Fatal(err)
		}
		sha := commitAll(t, j.Tree, "add 21 lines")
		if err := submit(j, sha); err == nil || !strings.HasPrefix(fault.Text(err, ""), "FAST_TRACK_EXCEEDED · ") {
			t.Fatalf("expected FAST_TRACK_EXCEEDED for 21 lines, got %v", err)
		}
		j.UrgentIncident = true
		if err := submit(j, sha); err != nil {
			t.Fatalf("expected urgent fast-track to lift 20-line cap, got %v", err)
		}
	})

	// 3. 2 files (1 line each) -> FAST_TRACK_EXCEEDED even when UrgentIncident is true.
	t.Run("2_files_rejected_even_when_urgent", func(t *testing.T) {
		for _, urgent := range []bool{false, true} {
			j, _ := initFT(t, urgent)
			if err := os.WriteFile(filepath.Join(j.Tree, "a.txt"), []byte("a\n"), 0644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(j.Tree, "b.txt"), []byte("b\n"), 0644); err != nil {
				t.Fatal(err)
			}
			sha := commitAll(t, j.Tree, "two files")
			if err := submit(j, sha); err == nil || !strings.HasPrefix(fault.Text(err, ""), "FAST_TRACK_EXCEEDED · ") {
				t.Fatalf("urgent=%v: expected FAST_TRACK_EXCEEDED for 2 files, got %v", urgent, err)
			}
		}
	})

	// 4. Binary file -> FAST_TRACK_EXCEEDED even when UrgentIncident is true.
	t.Run("binary_rejected_even_when_urgent", func(t *testing.T) {
		for _, urgent := range []bool{false, true} {
			j, _ := initFT(t, urgent)
			if err := os.WriteFile(filepath.Join(j.Tree, "blob.bin"), []byte{0x00, 0x01, 0x02, 0xff, 0x00}, 0644); err != nil {
				t.Fatal(err)
			}
			sha := commitAll(t, j.Tree, "binary")
			if err := submit(j, sha); err == nil || !strings.HasPrefix(fault.Text(err, ""), "FAST_TRACK_EXCEEDED · ") {
				t.Fatalf("urgent=%v: expected FAST_TRACK_EXCEEDED for binary file, got %v", urgent, err)
			}
		}
	})

	// 5. Rename -> FAST_TRACK_EXCEEDED even when UrgentIncident is true.
	t.Run("rename_rejected_even_when_urgent", func(t *testing.T) {
		for _, urgent := range []bool{false, true} {
			j, _ := initFT(t, urgent)
			if _, err := Git(j.Tree, "mv", "unit.cjs", "renamed.cjs"); err != nil {
				t.Fatal(err)
			}
			sha := commitAll(t, j.Tree, "rename")
			if err := submit(j, sha); err == nil || !strings.HasPrefix(fault.Text(err, ""), "FAST_TRACK_EXCEEDED · ") {
				t.Fatalf("urgent=%v: expected FAST_TRACK_EXCEEDED for rename, got %v", urgent, err)
			}
		}
	})

	// 6. Mode-only change -> FAST_TRACK_EXCEEDED even when UrgentIncident is true.
	t.Run("mode_only_rejected_even_when_urgent", func(t *testing.T) {
		for _, urgent := range []bool{false, true} {
			j, _ := initFT(t, urgent)
			if err := os.Chmod(filepath.Join(j.Tree, "unit.cjs"), 0755); err != nil {
				t.Fatal(err)
			}
			sha := commitAll(t, j.Tree, "chmod")
			if err := submit(j, sha); err == nil || !strings.HasPrefix(fault.Text(err, ""), "FAST_TRACK_EXCEEDED · ") {
				t.Fatalf("urgent=%v: expected FAST_TRACK_EXCEEDED for mode-only change, got %v", urgent, err)
			}
		}
	})

	// 7. Cumulative rework check against BaseAfterDeps (12 lines + 10 lines = 22 > 20).
	t.Run("cumulative_rework_exceeds_lines_from_base_after_deps", func(t *testing.T) {
		j, base0 := initFT(t, false)
		if err := os.WriteFile(filepath.Join(j.Tree, "ft.txt"), makeLines("r1", 12), 0644); err != nil {
			t.Fatal(err)
		}
		sha1 := commitAll(t, j.Tree, "attempt 1")
		if err := submit(j, sha1); err != nil {
			t.Fatalf("attempt 1 (12 lines) should pass, got %v", err)
		}
		// Rework attempt: j.SHA advances to sha1, but j.BaseAfterDeps stays base0.
		j.SHA = sha1
		j.BaseAfterDeps = base0
		existing, err := os.ReadFile(filepath.Join(j.Tree, "ft.txt"))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(j.Tree, "ft.txt"), append(existing, makeLines("r2", 10)...), 0644); err != nil {
			t.Fatal(err)
		}
		sha2 := commitAll(t, j.Tree, "attempt 2")
		if err := submit(j, sha2); err == nil || !strings.HasPrefix(fault.Text(err, ""), "FAST_TRACK_EXCEEDED · ") {
			t.Fatalf("cumulative rework (22 lines from BaseAfterDeps) must fail with FAST_TRACK_EXCEEDED, got %v", err)
		}
	})
}

func TestSpecCriticEligibility(t *testing.T) {
	for _, s := range pool {
		want := s.Model != "gemini-4-hydrogen"
		if got := s.Eligible("spec_critic"); got != want {
			t.Fatalf("Seat%+v.Eligible(spec_critic) = %v, want %v", s, got, want)
		}
	}
	unenrolled := Seat{Provider: "agy", Family: "google", Model: "gemini-9-unknown"}
	if unenrolled.Eligible("spec_critic") {
		t.Fatal("unenrolled seat must not be eligible for spec_critic")
	}
}

func TestSpecCriticBatchAndContextDelivery(t *testing.T) {
	t.Run("batch_accepts_spec_critic_and_delivers_5A_fields", func(t *testing.T) {
		dir := t.TempDir()
		capturedPath := filepath.Join(dir, "captured.json")
		runner := filepath.Join(dir, "runner.sh")
		sha := strings.Repeat("a", 40)
		script := "#!/bin/sh\ncat > '" + capturedPath + "'\n" +
			`printf '{"ID":"sc1","SHA":"` + sha + `","Verdict":"APPROVE"}\n'` + "\n"
		if err := os.WriteFile(runner, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		j := Job{
			ID:               "sc1",
			Role:             "spec_critic",
			Tree:             dir,
			SHA:              sha,
			ReadOnly:         true,
			Seat:             pool[1], // agy/google/gemini-4-neon
			SpecSnapshotPath: "/state/spec-reviews/SR1/spec.md",
			PlanSnapshotPath: "/state/spec-reviews/SR1/plan.md",
			TaskDoD:          "Verify all 5A fields and tests",
			WorkerEvidence:   "go vet and go test -race passed",
		}
		g := Gateway{Runner: runner, Dir: t.TempDir(), Idle: 2 * time.Second, Wall: 5 * time.Second, ExternalIsolation: true}
		res, err := g.Call(t.Context(), j)
		if err != nil || res.Verdict != "APPROVE" {
			t.Fatalf("spec_critic batch call failed: res=%+v err=%v", res, err)
		}
		if res.TokensKnown || res.CostKnown {
			t.Fatalf("unmetered batch result must leave TokensKnown/CostKnown false: %+v", res)
		}
		raw, err := os.ReadFile(capturedPath)
		if err != nil {
			t.Fatal(err)
		}
		var got Job
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatal(err)
		}
		if got.SpecSnapshotPath != j.SpecSnapshotPath || got.PlanSnapshotPath != j.PlanSnapshotPath ||
			got.TaskDoD != j.TaskDoD || got.WorkerEvidence != j.WorkerEvidence {
			t.Fatalf("batch spec_critic payload lost 5A fields: got=%+v", got)
		}
	})

	t.Run("batch_rejects_unknown_role", func(t *testing.T) {
		dir := t.TempDir()
		j := Job{ID: "badrole", Seat: pool[1], Role: "not_a_role", Tree: dir, ReadOnly: true, SHA: strings.Repeat("b", 40)}
		path := filepath.Join(dir, j.ID)
		v := ticket{Job: j, Runner: "/bin/true", Nonce: rand.Text(), ExternalIsolation: true, Wall: 2 * time.Second, Idle: time.Second}
		b, _ := json.Marshal(v)
		if err := Atomic(path, b); err != nil {
			t.Fatal(err)
		}
		if err := Batch(t.Context(), path); err != book.ErrDenied {
			t.Fatalf("Batch with unknown role = %v, want ErrDenied", err)
		}
	})

	t.Run("interactive_context_and_verdict_for_spec_critic", func(t *testing.T) {
		g, j := cliJob(t, pool[1], "spec_critic")
		j.ReadOnly = true
		j.Diff = "raw diff omitted from context"
		j.SpecSnapshotPath = "/state/spec-reviews/SR42/spec.md"
		j.PlanSnapshotPath = "/state/spec-reviews/SR42/plan.md"
		j.TaskDoD = "Implement spec_critic and verify telemetry"
		j.WorkerEvidence = "cd v3 && go vet ./... && go test -race -count=1 ./..."

		tk := ticket{Job: j, Nonce: rand.Text()}
		mb, err := openMailbox(t.Context(), g.Interactive.Root, filepath.Join(g.Dir, j.ID), tk)
		if err != nil {
			t.Fatal(err)
		}
		defer mb.stop()

		t.Chdir(j.Tree)
		t.Setenv("DF3_RUN_ID", j.ID)
		t.Setenv("DF3_RUN_RECEIPT", mb.Addr().String())
		t.Setenv("DF3_RUN_PROOF", mb.key)

		// 1. dfc context delivers 5A fields cleanly.
		var ctxBuf bytes.Buffer
		if err := Send(t.Context(), Submission{Command: "context", Run: j.ID}, &ctxBuf); err != nil {
			t.Fatalf("spec_critic context failed: %v", err)
		}
		var ctxJob Job
		if err := json.Unmarshal(ctxBuf.Bytes(), &ctxJob); err != nil {
			t.Fatalf("decode context JSON: %v", err)
		}
		if ctxJob.Role != "spec_critic" || ctxJob.Tree != "." || ctxJob.Diff != "" {
			t.Fatalf("unexpected context envelope: role=%q tree=%q diff=%q", ctxJob.Role, ctxJob.Tree, ctxJob.Diff)
		}
		if ctxJob.SpecSnapshotPath != j.SpecSnapshotPath ||
			ctxJob.PlanSnapshotPath != j.PlanSnapshotPath ||
			ctxJob.TaskDoD != j.TaskDoD ||
			ctxJob.WorkerEvidence != j.WorkerEvidence {
			t.Fatalf("5A context fields mismatch: got=%+v", ctxJob)
		}

		// 2. Role mismatch and invalid verdicts are rejected while leaving mailbox open.
		var out bytes.Buffer
		if err := Send(t.Context(), Submission{Command: "submit", Run: j.ID, SHA: j.SHA, Evidence: "nope"}, &out); err == nil || !strings.Contains(err.Error(), "ROLE_MISMATCH") {
			t.Fatalf("spec_critic submit should fail with ROLE_MISMATCH, got %v", err)
		}
		if err := Send(t.Context(), Submission{Command: "verdict", Run: j.ID, Verdict: "DONE"}, &out); err == nil || !strings.Contains(err.Error(), "REVIEW_VALUE") {
			t.Fatalf("spec_critic DONE verdict should fail with REVIEW_VALUE, got %v", err)
		}
		if err := Send(t.Context(), Submission{Command: "verdict", Run: j.ID, Verdict: "REQUEST_CHANGES", Finding: "missing prefix"}, &out); err == nil || !strings.Contains(err.Error(), "REVIEW_FINDING") {
			t.Fatalf("spec_critic REQUEST_CHANGES without P0/P1 should fail with REVIEW_FINDING, got %v", err)
		}

		// 3. Valid REQUEST_CHANGES and APPROVE/DEADLOCK/LIMIT via validate leave TokensKnown/CostKnown false.
		for _, sub := range []Submission{
			{Command: "verdict", Run: j.ID, Dir: j.Tree, Verdict: "APPROVE"},
			{Command: "verdict", Run: j.ID, Dir: j.Tree, Verdict: "DEADLOCK"},
			{Command: "verdict", Run: j.ID, Dir: j.Tree, Verdict: "LIMIT"},
			{Command: "verdict", Run: j.ID, Dir: j.Tree, Verdict: "REQUEST_CHANGES", Finding: "P0 Spec requirement 2.4 missing"},
		} {
			res, err := j.validate(sub)
			if err != nil {
				t.Fatalf("spec_critic validate(%s) failed: %v", sub.Verdict, err)
			}
			if res.Verdict != sub.Verdict || res.TokensKnown || res.CostKnown {
				t.Fatalf("spec_critic validate(%s) unexpected result: %+v", sub.Verdict, res)
			}
		}

		// 4. Final verdict over mailbox is accepted cleanly with unmetered telemetry flags false.
		out.Reset()
		if err := Send(t.Context(), Submission{Command: "verdict", Run: j.ID, Verdict: "APPROVE"}, &out); err != nil {
			t.Fatalf("spec_critic verdict APPROVE failed: %v", err)
		}
		accepted := <-mb.accepted
		if accepted.Verdict != "APPROVE" || accepted.TokensKnown || accepted.CostKnown {
			t.Fatalf("accepted spec_critic result unexpected: %+v", accepted)
		}
	})
}

func TestProviderSpecCriticAndTelemetryKnownFlags(t *testing.T) {
	runDriver := func(t *testing.T, j Job, handler http.HandlerFunc) (Result, error) {
		t.Helper()
		dir := t.TempDir()
		t.Chdir(dir)
		if err := os.WriteFile("module.go", []byte("package m\n"), 0600); err != nil {
			t.Fatal(err)
		}
		socket := filepath.Join(dir, "provider.sock")
		l, err := net.Listen("unix", socket)
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		srv := http.Server{Handler: handler}
		go srv.Serve(l)
		defer srv.Close()

		inBytes, err := json.Marshal(j)
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		err = DriverWithSeat(t.Context(), j.Seat, bytes.NewReader(inBytes), &out, socket)
		if err != nil {
			return Result{}, err
		}
		var r Result
		if err := json.Unmarshal(out.Bytes(), &r); err != nil {
			t.Fatalf("decode driver output: %v (%s)", err, out.String())
		}
		return r, nil
	}

	baseJob := func() Job {
		return Job{
			ID:               "sc-drv",
			SHA:              strings.Repeat("c", 40),
			Role:             "spec_critic",
			Seat:             pool[1], // agy/google/gemini-4-neon
			Scope:            []string{"module.go"},
			ReadOnly:         true,
			SpecSnapshotPath: "/state/spec-reviews/SR9/spec.md",
			PlanSnapshotPath: "/state/spec-reviews/SR9/plan.md",
			TaskDoD:          "Verify spec compliance",
			WorkerEvidence:   "tests green",
		}
	}

	// Verify spec_critic prompt instructions include spec verification contract.
	if prompt := instructions(baseJob()); !strings.Contains(prompt, "SpecSnapshotPath") || !strings.Contains(prompt, "APPROVE") {
		t.Fatalf("spec_critic instructions missing expected contract: %s", prompt)
	}

	// 1. Metered provider with usage and explicit non-zero X-DF3-Cost-Micro -> TokensKnown=true, CostKnown=true.
	t.Run("metered_tokens_and_cost", func(t *testing.T) {
		j := baseJob()
		j.MaxCostMicro = 1000
		res, err := runDriver(t, j, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-DF3-Cost-Micro", "450")
			payload, _ := json.Marshal(Result{ID: j.ID, SHA: j.SHA, Verdict: "APPROVE"})
			fmt.Fprintf(w, `{"model":%q,"choices":[{"message":{"content":%q}}],"usage":{"prompt_tokens":120,"completion_tokens":35}}`, j.Seat.Model, string(payload))
		})
		if err != nil {
			t.Fatalf("metered spec_critic driver failed: %v", err)
		}
		if res.Verdict != "APPROVE" || !res.TokensKnown || res.TokensIn != 120 || res.TokensOut != 35 || !res.CostKnown || res.CostMicro != 450 {
			t.Fatalf("unexpected metered result: %+v", res)
		}
	})

	// 2. Metered free run with X-DF3-Cost-Micro: "0" and MaxCostMicro == 0 -> TokensKnown=true, CostKnown=true, CostMicro=0.
	t.Run("metered_measured_zero_cost", func(t *testing.T) {
		j := baseJob()
		j.MaxCostMicro = 0
		res, err := runDriver(t, j, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-DF3-Cost-Micro", "0")
			payload, _ := json.Marshal(Result{ID: j.ID, SHA: j.SHA, Verdict: "APPROVE"})
			fmt.Fprintf(w, `{"model":%q,"choices":[{"message":{"content":%q}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`, j.Seat.Model, string(payload))
		})
		if err != nil {
			t.Fatalf("measured zero cost driver failed: %v", err)
		}
		if !res.TokensKnown || res.TokensIn != 10 || res.TokensOut != 5 || !res.CostKnown || res.CostMicro != 0 {
			t.Fatalf("expected measured zero cost (CostKnown=true, CostMicro=0), got %+v", res)
		}
	})

	// 3. Metered tokens with no X-DF3-Cost-Micro header and MaxCostMicro == 0 -> TokensKnown=true, CostKnown=false (ignores spoofed CostKnown from LLM).
	t.Run("tokens_known_cost_unknown_and_no_spoof", func(t *testing.T) {
		j := baseJob()
		j.MaxCostMicro = 0
		res, err := runDriver(t, j, func(w http.ResponseWriter, r *http.Request) {
			// Untrusted LLM attempts to spoof CostKnown=true and CostMicro=99.
			payload, _ := json.Marshal(Result{ID: j.ID, SHA: j.SHA, Verdict: "APPROVE", CostKnown: true, CostMicro: 99})
			fmt.Fprintf(w, `{"model":%q,"choices":[{"message":{"content":%q}}],"usage":{"prompt_tokens":42,"completion_tokens":18}}`, j.Seat.Model, string(payload))
		})
		if err != nil {
			t.Fatalf("tokens-known/cost-unknown driver failed: %v", err)
		}
		if !res.TokensKnown || res.TokensIn != 42 || res.TokensOut != 18 || res.CostKnown || res.CostMicro != 0 {
			t.Fatalf("expected TokensKnown=true and CostKnown=false (no spoof), got %+v", res)
		}
	})

	// 4. MaxCostMicro > 0 without X-DF3-Cost-Micro header -> fails closed with ErrDenied.
	t.Run("max_cost_without_header_denied", func(t *testing.T) {
		j := baseJob()
		j.MaxCostMicro = 500
		_, err := runDriver(t, j, func(w http.ResponseWriter, r *http.Request) {
			payload, _ := json.Marshal(Result{ID: j.ID, SHA: j.SHA, Verdict: "APPROVE"})
			fmt.Fprintf(w, `{"model":%q,"choices":[{"message":{"content":%q}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`, j.Seat.Model, string(payload))
		})
		if err != book.ErrDenied {
			t.Fatalf("missing cost header with MaxCostMicro>0 = %v, want ErrDenied", err)
		}
	})

	// 5. HTTP 429 rate-limit -> Verdict=LIMIT with TokensKnown=false, CostKnown=false.
	t.Run("rate_limit_429_unmetered", func(t *testing.T) {
		j := baseJob()
		res, err := runDriver(t, j, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusTooManyRequests)
		})
		if err != nil {
			t.Fatalf("429 driver failed: %v", err)
		}
		if res.Verdict != "LIMIT" || res.TokensKnown || res.CostKnown {
			t.Fatalf("expected LIMIT with TokensKnown=false, CostKnown=false, got %+v", res)
		}
	})

	// 6. Ineligible seat (gemini-4-hydrogen) for spec_critic -> ErrDenied.
	t.Run("ineligible_seat_denied", func(t *testing.T) {
		j := baseJob()
		j.Seat = Seat{Provider: "agy", Family: "google", Model: "gemini-4-hydrogen"}
		_, err := runDriver(t, j, func(w http.ResponseWriter, r *http.Request) {
			t.Error("provider server should not be called for ineligible seat")
		})
		if err != book.ErrDenied {
			t.Fatalf("ineligible seat for spec_critic = %v, want ErrDenied", err)
		}
	})
}
