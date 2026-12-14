package engine

import (
	"context"
	"df3/internal/book"
	"df3/internal/release"
	"df3/internal/runtime"
	"df3/internal/scheduler"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"testing"
)

type profileHarness struct {
	sync.Mutex
	jobs             []runtime.Job
	editFile         string
	editMode         os.FileMode
	timeoutFirstAgy  bool
	timedOutOnce     bool
	criticRejects    int
	rejectRemaining  int
	trace            []string
}

func (h *profileHarness) Step(_ context.Context, stage, sha string) (string, error) {
	h.Lock()
	defer h.Unlock()
	h.trace = append(h.trace, stage)
	return sha, nil
}

func (h *profileHarness) Call(ctx context.Context, j runtime.Job) (runtime.Result, error) {
	h.Lock()
	h.jobs = append(h.jobs, j)
	shouldTimeout := h.timeoutFirstAgy && !h.timedOutOnce && j.Role == "worker" && j.Seat.Provider == "agy" && j.AgyMode == runtime.AgyModeInteractivePersist
	if shouldTimeout {
		h.timedOutOnce = true
	}
	editFile := h.editFile
	editMode := h.editMode
	if editMode == 0 {
		editMode = 0644
	}
	reject := false
	if j.Role == "critic" && h.rejectRemaining > 0 {
		h.rejectRemaining--
		h.criticRejects++
		reject = true
	}
	h.Unlock()

	r := runtime.Result{ID: j.ID, SHA: j.SHA, Verdict: "DONE"}
	switch j.Role {
	case "teamlead":
		workerSeat := runtime.Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
		r.Steps = []runtime.Step{{Title: "Implement change", Priority: 2, Model: workerSeat, Field: "brownfield", Stack: "go"}}
	case "worker":
		if shouldTimeout {
			r.Verdict = "TIMEOUT"
			r.Reason = "CLI_TIMEOUT · simulated interactive context rot"
			return r, nil
		}
		target := filepath.Join(j.Tree, editFile)
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return r, err
		}
		if err := os.WriteFile(target, []byte("updated "+j.ID+"\n"), editMode); err != nil {
			return r, err
		}
		if err := os.Chmod(target, editMode); err != nil {
			return r, err
		}
		if _, err := runtime.Git(j.Tree, "add", editFile); err != nil {
			return r, err
		}
		if _, err := runtime.Git(j.Tree, "commit", "-m", "change "+editFile); err != nil {
			return r, err
		}
		sha, err := runtime.Git(j.Tree, "rev-parse", "HEAD")
		if err != nil {
			return r, err
		}
		r.SHA = sha
	case "check":
		cmd := exec.CommandContext(ctx, "/bin/bash", "-e", "-o", "pipefail", "-c", j.Args[1])
		cmd.Dir = j.Tree
		out, err := cmd.CombinedOutput()
		r.Output = string(out)
		r.Exit = cmd.ProcessState.ExitCode()
		if err != nil && r.Exit < 1 {
			return r, err
		}
	case "critic":
		if !j.ReadOnly {
			return r, book.ErrDenied
		}
		if reject {
			r.Verdict = "REQUEST_CHANGES"
			r.Finding = "P1 fix edge case"
		} else {
			r.Verdict = "APPROVE"
		}
	case "arbiter":
		r.Verdict = "APPROVE"
	}
	return r, nil
}

func setupProfileEnv(t *testing.T, publish bool) (string, string, *book.Book) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("HOME", root)
	repo := filepath.Join(root, "repo")
	if err := os.Mkdir(repo, 0700); err != nil {
		t.Fatal(err)
	}
	git := func(args ...string) string {
		v, err := runtime.Git(repo, args...)
		if err != nil {
			t.Fatal(args, err)
		}
		return v
	}
	git("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Demo\n"), 0600); err != nil {
		t.Fatal(err)
	}
	git("add", ".")
	git("commit", "-m", "base")
	base := git("rev-parse", "HEAD")

	b, err := book.Open(filepath.Join(root, "store", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	if err := b.Change(0, "seed", func(x *book.Tx) error {
		x.Put(book.Project{ID: "demo", Name: "Demo", Space: "sp-demo-01", Rank: 1, Slots: 2, Push: publish})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return root, base, b
}

func makeProfileEngine(root, base string, b *book.Book, h *profileHarness, publish bool) Engine {
	return Engine{
		B: b,
		Policy: Policy{
			Branch:       "main",
			Project:      "demo",
			Space:        "sp-demo-01",
			Repo:         filepath.Join(root, "repo"),
			Home:         root,
			Root:         root,
			Machine:      "cloud-worker",
			LastVerified: base,
			TrustCodex:   true,
			Publish:      publish,
			AgyMode:      runtime.AgyModeInteractivePersist,
			AgyFallback:  true,
			L1Cmd:        "true",
			Scope:        []string{"README.md", "docs/", "src/"},
			ScopeMode:    "warn",
			Seats: []runtime.Seat{
				{Provider: "agy", Family: "google", Model: "gemini-4-neon"},
				{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"},
				{Provider: "devin", Family: "devin", Model: "swe-2.1"},
			},
			Limits: scheduler.Limits{
				Slots: 2, SlotMiB: 1, FreeMiB: 4,
				Quota: map[string]int{
					"agy/gemini-4-neon":   90,
					"codex/gpt-6.3-astra": 85,
					"devin/swe-2.1":       80,
				},
			},
		},
		Adapter:   h,
		Transport: h,
	}
}

func TestProfileQuickSkipsPlanAndOptionalL2ForDocs(t *testing.T) {
	root, base, b := setupProfileEnv(t, false)
	if err := b.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Fix README typo", "README updated", "", book.ProfileQuick, 3)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h := &profileHarness{editFile: "README.md"}
	e := makeProfileEngine(root, base, b, h, false)
	if err := e.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	s, _ := b.View(0)
	if s.Requests["R1"].Status != "done" || len(s.Tasks) != 1 || s.Tasks["T01"].Role != "worker" || s.Tasks["T01"].Profile != book.ProfileQuick {
		t.Fatalf("quick docs should run single-pass worker without plan: req=%+v tasks=%+v", s.Requests["R1"], s.Tasks)
	}
	if !s.Proofs["P1"].L2Skipped || s.Proofs["P1"].L2 != "" || !release.Green(s, s.Proofs["P1"]) {
		t.Fatalf("expected quick docs proof with L2Skipped: %+v", s.Proofs["P1"])
	}
	for _, j := range h.jobs {
		if j.Role == "teamlead" || j.Role == "critic" {
			t.Fatalf("unexpected role %q for quick docs fix", j.Role)
		}
		if j.Role == "worker" && (j.Space != "sp-demo-01" || j.Seat.Provider != "agy" || j.Effort != "medium") {
			t.Fatalf("unexpected quick worker job: %+v", j)
		}
	}

	// Quick touching code MUST still run blind cross-family L2!
	root2, base2, b2 := setupProfileEnv(t, false)
	if err := b2.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Fix Go bug", "Tests pass", "", book.ProfileQuick, 3)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h2 := &profileHarness{editFile: "src/app.go"}
	e2 := makeProfileEngine(root2, base2, b2, h2, false)
	if err := e2.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	s2, _ := b2.View(0)
	if s2.Requests["R1"].Status != "done" || s2.Proofs["P1"].L2Skipped || s2.Proofs["P1"].L2 == "" {
		t.Fatalf("quick code change must require blind L2: %+v", s2.Proofs["P1"])
	}

	// Executable README.md (100755) MUST NOT skip blind L2!
	root3, base3, b3 := setupProfileEnv(t, false)
	if err := b3.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Make README executable", "Reviewed", "", book.ProfileQuick, 3)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h3 := &profileHarness{editFile: "README.md", editMode: 0755}
	e3 := makeProfileEngine(root3, base3, b3, h3, false)
	if err := e3.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	s3, _ := b3.View(0)
	if s3.Requests["R1"].Status != "done" || s3.Proofs["P1"].L2Skipped || s3.Proofs["P1"].L2 == "" {
		t.Fatalf("quick executable README.md (100755) must require blind L2: %+v", s3.Proofs["P1"])
	}

	// CI config .gitlab-ci.yml MUST NOT skip blind L2!
	root4, base4, b4 := setupProfileEnv(t, false)
	if err := b4.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Edit GitLab CI", "Reviewed", "", book.ProfileQuick, 3)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h4 := &profileHarness{editFile: ".gitlab-ci.yml"}
	e4 := makeProfileEngine(root4, base4, b4, h4, false)
	e4.Scope = append(e4.Scope, ".gitlab-ci.yml")
	if err := e4.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	s4, _ := b4.View(0)
	if s4.Requests["R1"].Status != "done" || s4.Proofs["P1"].L2Skipped || s4.Proofs["P1"].L2 == "" {
		t.Fatalf("quick .gitlab-ci.yml must require blind L2: %+v", s4.Proofs["P1"])
	}

	// Agent instruction files (100644 AGENTS.md) and dependency inputs (100644 requirements/dev.txt) MUST NOT skip blind L2!
	for _, path := range []string{"AGENTS.md", "requirements/dev.txt"} {
		rDir, rBase, rBook := setupProfileEnv(t, false)
		if err := rBook.Change(0, "intake", func(x *book.Tx) error {
			_, err := x.IntakeWithProfile("demo", "Edit "+path, "Reviewed", "", book.ProfileQuick, 3)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		rh := &profileHarness{editFile: path, editMode: 0644}
		re := makeProfileEngine(rDir, rBase, rBook, rh, false)
		re.Scope = append(re.Scope, path)
		if err := re.Tick(t.Context()); err != nil {
			t.Fatal(path, err)
		}
		rs, _ := rBook.View(0)
		if rs.Requests["R1"].Status != "done" || rs.Proofs["P1"].L2Skipped || rs.Proofs["P1"].L2 == "" {
			t.Fatalf("quick 100644 %s must require blind L2 (never skipped): %+v", path, rs.Proofs["P1"])
		}
	}
}

func TestProfileFeatureAndHeadlessFallback(t *testing.T) {
	root, base, b := setupProfileEnv(t, false)
	if err := b.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Build feature", "Feature works", "", book.ProfileFeature, 2)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h := &profileHarness{editFile: "src/feature.go", timeoutFirstAgy: true}
	e := makeProfileEngine(root, base, b, h, false)
	for range 3 {
		if err := e.Tick(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	s, _ := b.View(0)
	if s.Requests["R1"].Status != "done" || s.Tasks["T02"].Max != 2 {
		t.Fatalf("feature request failed: req=%+v tasks=%+v", s.Requests["R1"], s.Tasks)
	}
	var workerModes []string
	var criticJob runtime.Job
	for _, j := range h.jobs {
		if j.Role == "worker" {
			workerModes = append(workerModes, j.AgyMode)
			if j.VerifyCmd != "true" || j.Space != "sp-demo-01" {
				t.Fatalf("missing verifyCmd/space on worker job: %+v", j)
			}
		}
		if j.Role == "critic" {
			criticJob = j
		}
	}
	if !slices.Equal(workerModes, []string{runtime.AgyModeInteractivePersist, runtime.AgyModeHeadlessPersist}) {
		t.Fatalf("expected interactive_persist -> headless_persist fallback, got %v", workerModes)
	}
	if criticJob.Seat.Provider != "codex" || criticJob.Seat.Model != "gpt-6.3-astra" || criticJob.Effort != "medium" {
		t.Fatalf("expected blind cross-family codex/gpt-6.3-astra medium critic, got %+v", criticJob)
	}
	if criticJob.Feedback != "" || len(criticJob.Pool) != 0 || criticJob.AgyMode != "" || criticJob.VerifyCmd != "" {
		t.Fatalf("engine leaked worker fields to critic job: %+v", criticJob)
	}
}

func TestCriticJobRedactedAfterReworkFeedback(t *testing.T) {
	root, base, b := setupProfileEnv(t, false)
	if err := b.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Build with rework", "Passes review", "", book.ProfileFeature, 2)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h := &profileHarness{editFile: "src/rework.go", rejectRemaining: 1}
	e := makeProfileEngine(root, base, b, h, false)
	for range 4 {
		if err := e.Tick(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	var workerWithFeedback bool
	var criticCount int
	for _, j := range h.jobs {
		if j.Role == "worker" && j.Feedback != "" {
			workerWithFeedback = true
		}
		if j.Role == "critic" {
			criticCount++
			if j.Feedback != "" || len(j.Pool) != 0 || j.AgyMode != "" || j.VerifyCmd != "" {
				t.Fatalf("critic attempt %d received leaked worker fields: %+v", criticCount, j)
			}
		}
	}
	if !workerWithFeedback || criticCount < 2 {
		t.Fatalf("expected rework feedback on worker (%v) and >=2 critic runs (%d)", workerWithFeedback, criticCount)
	}
}

func TestProfileHardenedMandatoryOwnerConfirmAndStrictScope(t *testing.T) {
	root, base, b := setupProfileEnv(t, true)
	if err := b.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Hardened security fix", "Verified release", "", book.ProfileHardened, 1)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h := &profileHarness{editFile: "src/secure.go"}
	e := makeProfileEngine(root, base, b, h, true)
	// Tick 1: teamlead plan; Tick 2: worker (T02); Tick 3: release task (T03) stops at release_confirm!
	for range 3 {
		if err := e.Tick(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	s, _ := b.View(0)
	if len(h.trace) != 0 {
		t.Fatalf("hardened release executed push/deploy BEFORE owner confirmation: trace=%v", h.trace)
	}
	q := s.Questions["Q1"]
	if q.Kind != "release_confirm" || q.Status != "open" || q.Auto != nil || q.Task != "T03" {
		t.Fatalf("expected open release_confirm question on T03, got %+v", s.Questions)
	}
	if s.Tasks["T02"].Max != 3 || s.Tasks["T02"].Effort != "persistent" {
		t.Fatalf("hardened task policy mismatch: %+v", s.Tasks["T02"])
	}
	for _, j := range h.jobs {
		if j.Role == "worker" && j.ScopeMode != "strict" {
			t.Fatalf("hardened profile must enforce strict scope mode, got %q", j.ScopeMode)
		}
		if j.Role == "critic" && j.Effort != "high" {
			t.Fatalf("hardened critic must use high effort, got %q", j.Effort)
		}
	}

	// Owner confirms push & deploy bound to exact SHA.
	if err := b.Change(0, "owner_confirm", func(x *book.Tx) error {
		return x.Answer(q.ID, q.SHA, 0, "Confirmed push and deploy", false)
	}); err != nil {
		t.Fatal(err)
	}
	if err := e.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	s, _ = b.View(0)
	if !slices.Equal(h.trace, []string{"push", "ci", "deploy", "smoke"}) {
		t.Fatalf("expected full release after confirmation, got %v", h.trace)
	}
	if s.Requests["R1"].Status != "done" || !release.Verified(s, s.Proofs["P1"]) {
		t.Fatalf("hardened release not verified in book: req=%+v proof=%+v", s.Requests["R1"], s.Proofs["P1"])
	}
}

func TestProfileResearchBudgetsAndAudit(t *testing.T) {
	root, base, b := setupProfileEnv(t, false)
	if err := b.Change(0, "intake", func(x *book.Tx) error {
		_, err := x.IntakeWithProfile("demo", "Long-horizon benchmark study", "Reproducible report", "", book.ProfileResearch, 3)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h := &profileHarness{editFile: "docs/report.md"}
	e := makeProfileEngine(root, base, b, h, false)
	for range 2 {
		if err := e.Tick(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	s, _ := b.View(0)
	if s.Requests["R1"].Status != "done" {
		t.Fatalf("research request did not finish: %+v", s.Requests["R1"])
	}
	var sawWorker, sawCritic bool
	for _, j := range h.jobs {
		if j.Role == "worker" {
			sawWorker = true
			if j.Profile != book.ProfileResearch || j.Effort != "persistent" || j.MaxWaves != 16 || j.WallBudgetSeconds != 28800 {
				t.Fatalf("unexpected research worker job: %+v", j)
			}
		}
		if j.Role == "critic" {
			sawCritic = true
			if j.Profile != book.ProfileResearch || j.Effort != "high" || j.Seat.Family == "google" {
				t.Fatalf("unexpected research critic job: %+v", j)
			}
		}
	}
	if !sawWorker || !sawCritic {
		t.Fatalf("missing worker (%v) or critic (%v)", sawWorker, sawCritic)
	}
}
