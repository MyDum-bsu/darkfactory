package engine

import (
	"context"
	"df3/internal/book"
	"df3/internal/release"
	"df3/internal/runtime"
	"df3/internal/scheduler"
	"df3/internal/verify"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type lab struct {
	sync.Mutex
	entered                       chan struct{}
	arrivals                      int
	trace                         []string
	deploy, attempt, active, peak int
	always                        bool
}

func (l *lab) Step(_ context.Context, stage, sha string) (string, error) {
	l.trace = append(l.trace, stage)
	if stage == "deploy" {
		l.deploy++
		if l.deploy == 1 || l.always {
			return "", book.ErrDenied
		}
	}
	return sha, nil
}
func (l *lab) Call(ctx context.Context, j runtime.Job) (runtime.Result, error) {
	r := runtime.Result{ID: j.ID, SHA: j.SHA, Verdict: "DONE"}
	id := filepath.Base(j.Tree)
	switch j.Role {
	case "teamlead":
		step := runtime.Step{Title: "Module", Priority: 3, Model: j.Seat, Field: "brownfield", Stack: "go"}
		r.Steps = []runtime.Step{step, step}
	case "worker":
		l.Lock()
		l.active++
		l.peak = max(l.peak, l.active)
		if id == "T02" {
			l.attempt++
		}
		n := l.attempt
		firstPair := id == "T03" || id == "T02" && n == 1
		if firstPair {
			l.arrivals++
			if l.arrivals == 2 {
				close(l.entered)
			}
		}
		l.Unlock()
		defer func() { l.Lock(); l.active--; l.Unlock() }()
		if firstPair {
			select {
			case <-l.entered:
			case <-ctx.Done():
				return r, ctx.Err()
			case <-time.After(8 * time.Second):
				return r, fmt.Errorf("worker rendezvous timed out")
			}
		}
		text := fmt.Sprint(n)
		if id == "T02" && n == 1 {
			text = "bad"
		}
		if err := os.WriteFile(filepath.Join(j.Tree, id), []byte(text), 0600); err != nil {
			return r, err
		}
		if _, err := runtime.Git(j.Tree, "add", id); err != nil {
			return r, err
		}
		if _, err := runtime.Git(j.Tree, "commit", "-m", "unit"); err != nil {
			return r, err
		}
		r.SHA, _ = runtime.Git(j.Tree, "rev-parse", "HEAD")
	case "check":
		cmd := exec.CommandContext(ctx, j.Args[0], j.Args[1:]...)
		cmd.Dir = j.Tree
		b, err := cmd.Output()
		r.Exit = cmd.ProcessState.ExitCode()
		r.Output = string(b)
		if err != nil && r.Exit < 1 {
			return r, err
		}
	case "critic":
		if !j.ReadOnly {
			return r, book.ErrDenied
		}
		r.Verdict = "APPROVE"
		if id == "T02" && l.attempt == 2 {
			r.Verdict = "REQUEST_CHANGES"
			r.Finding = "P1 boundary"
		}
		if id == "T03" {
			r.Verdict = "DEADLOCK"
		}
	case "arbiter":
		r.Verdict = "APPROVE"
	}
	return r, nil
}
func TestWorktreeRegistrationRequiresCurrentLease(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	if err := os.Mkdir(repo, 0700); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-b", "main"}, {"commit", "--allow-empty", "-m", "base"}} {
		if _, err := runtime.Git(repo, args...); err != nil {
			t.Fatal(err)
		}
	}
	b, err := book.Open(filepath.Join(root, "data", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	task := book.Task{ID: "T01", Branch: "df3/T01", Project: "lab"}
	current := book.Lease{ID: task.ID, Branch: task.Branch, Project: task.Project, Token: "current", Until: time.Now().Add(time.Minute).UnixMilli()}
	if err = b.Change(0, "dispatch", func(x *book.Tx) error { x.Put(task); x.Put(current); return nil }); err != nil {
		t.Fatal(err)
	}
	a := attempt{Engine: &Engine{B: b, Policy: Policy{Repo: repo}}, ctx: t.Context(), t: task, l: current}
	a.l.Token = "expired"
	tree := filepath.Join(root, task.ID)
	if err = a.registerTree(tree, "main"); err != book.ErrDenied {
		t.Fatal("stale registration", err)
	}
	if _, err = os.Stat(tree); !os.IsNotExist(err) {
		t.Fatal("stale checkout")
	}
	a.l = current
	if err = a.registerTree(tree, "main"); err != nil {
		t.Fatal(err)
	}
}

func TestPipeline(t *testing.T) {
	for _, always := range []bool{false, true} {
		t.Run(fmt.Sprint(always), func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("HOME", root)
			repo := filepath.Join(root, "repo")
			os.Mkdir(repo, 0700)
			git := func(args ...string) string {
				v, e := runtime.Git(repo, args...)
				if e != nil {
					t.Fatal(args, e)
				}
				return v
			}
			branch := "main"
			if always {
				branch = "master"
			}
			git("init", "-b", branch)
			os.WriteFile(filepath.Join(repo, "test.cjs"), []byte(`require('node:test')('boundary',()=>{const f=require('node:fs');if(f.existsSync('T02')&&f.readFileSync('T02','utf8')==='bad')throw Error('bad')})`), 0600)
			git("add", ".")
			git("commit", "-m", "base")
			base := git("rev-parse", "HEAD")
			b, err := book.Open(filepath.Join(root, "store", "book.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer b.Close()
			err = b.Change(0, "intake", func(x *book.Tx) error {
				x.Put(book.Project{ID: "lab", Slots: 2, Push: true})
				_, e := x.Intake("lab", "two modules", "green", "", 2)
				return e
			})
			if err != nil {
				t.Fatal(err)
			}
			lab := &lab{always: always, entered: make(chan struct{})}
			e := Engine{B: b, Policy: Policy{Branch: branch, Project: "lab", Repo: repo, Home: root, Root: root, Machine: "lab", LastVerified: base, TrustCodex: true, Publish: true, Seats: []runtime.Seat{{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}, {Provider: "agy", Family: "google", Model: "gemini-4-neon"}, {Provider: "devin", Family: "devin", Model: "swe-2.1"}}, Files: []verify.File{{Kind: "node", Path: "test.cjs"}}, Limits: scheduler.Limits{Slots: 2, SlotMiB: 1, FreeMiB: 4, Quota: map[string]int{"codex/gpt-6.3-astra": 50, "agy/gemini-4-neon": 60, "devin/swe-2.1": 70}}}, Adapter: lab, Transport: lab}
			for range 8 {
				if err = e.Tick(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			s, err := b.View(0)
			if err != nil {
				t.Fatal(err)
			}
			if lab.peak != 2 || s.Tasks["T02"].Rework != 2 || len(s.Proofs) != 2 || !scheduler.Proven(s, s.Tasks["T05"]) {
				t.Fatalf("trace %v peak %v questions %v tasks %v runs %v", lab.trace, lab.peak, s.Questions, s.Tasks, s.Runs)
			}
			merge := git("log", "--merges", "-1", "--format=%s", s.Tasks["T04"].SHA)
			if merge != "Integrate dependency T03" {
				t.Fatalf("unstable integration subject %q", merge)
			}
			if s.Proofs["P2"].Branch != branch || git("branch", "--show-current") != branch {
				t.Fatal("branch drift")
			}
			if always {
				if len(s.Questions) != 1 || len(s.Tasks) != 5 || s.Questions["Q1"].Auto != nil {
					t.Fatal("recovery not bounded")
				}
				return
			}
			p := s.Proofs["P2"]
			if !release.Verified(s, p) || p.SHA != git("rev-parse", "HEAD") || strings.Join(lab.trace, ",") != "push,ci,deploy,rollback,push,ci,deploy,smoke" {
				t.Fatal(lab.trace, p)
			}
			for _, ptr := range []*string{&p.Hygiene, &p.L1, &p.L2, &p.Smoke, &p.SHA} {
				old := *ptr
				*ptr = ""
				if release.Verified(s, p) {
					t.Fatal("missing evidence")
				}
				*ptr = old
			}
		})
	}
}

type dirtyRunner struct{ verdict, reason string }

func (d dirtyRunner) Call(_ context.Context, j runtime.Job) (runtime.Result, error) {
	err := os.WriteFile(filepath.Join(j.Tree, "partial"), []byte("unfinished"), 0600)
	return runtime.Result{ID: j.ID, SHA: j.SHA, Verdict: d.verdict, Reason: d.reason}, err
}

func TestDirtyWorkerDiagnostics(t *testing.T) {
	dir := t.TempDir()
	var sha string
	for _, args := range [][]string{{"init", "-b", "main"}, {"commit", "--allow-empty", "-m", "base"}, {"rev-parse", "HEAD"}} {
		var err error
		sha, err = runtime.Git(dir, args...)
		if err != nil {
			t.Fatal(err)
		}
	}
	b, err := book.Open(filepath.Join(t.TempDir(), "data", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	task := book.Task{ID: "T01", Project: "lab", SHA: sha, Worktree: dir, Role: "worker"}
	l := book.Lease{ID: task.ID, Project: task.Project, Token: task.ID, Until: time.Now().Add(time.Minute).UnixMilli()}
	if err := b.Change(0, "dispatch", func(x *book.Tx) error { x.Put(task); x.Put(l); return nil }); err != nil {
		t.Fatal(err)
	}
	e := &Engine{B: b, Policy: Policy{Seats: []runtime.Seat{agentB, agentA}, Limits: scheduler.Limits{Quota: map[string]int{key(agentA): 50, key(agentB): 50}}}}
	for _, tc := range []struct{ verdict, status, reason string }{
		{"TIMEOUT", "timeout", "CLI_TIMEOUT"}, {"ERROR", "fail", "CLI_EXIT"}, {"DONE", "fail", "RUN_BINDING"}, {"LIMIT", "rate_limited", "QUOTA_LIMIT"},
	} {
		reason := tc.reason
		if tc.verdict == "DONE" || tc.verdict == "LIMIT" {
			reason = ""
		}
		e.Adapter = dirtyRunner{tc.verdict, reason}
		a := attempt{Engine: e, t: task, l: l, ctx: t.Context()}
		r, _, _, err := a.call("worker", nil)
		if err == nil || r.Status != tc.status || !strings.HasPrefix(r.Error, tc.reason) {
			t.Errorf("%s returned %s %q, err %v", tc.verdict, r.Status, r.Error, err)
		}
	}
}
