package engine

import (
	"context"
	"df3/internal/book"
	"df3/internal/runtime"
	"df3/internal/scheduler"
	"df3/internal/verify"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type blocked chan string

func (c blocked) Call(ctx context.Context, j runtime.Job) (runtime.Result, error) {
	select {
	case c <- j.ID:
	case <-ctx.Done():
	}
	<-ctx.Done()
	return runtime.Result{}, ctx.Err()
}
func TestDaemonAdmission(t *testing.T) {
	d := t.TempDir()
	t.Setenv("HOME", d)
	repo := filepath.Join(d, "repo")
	os.Mkdir(repo, 0700)
	for _, args := range [][]string{{"init", "-b", "main"}, {"commit", "--allow-empty", "-m", "base"}} {
		if _, e := runtime.Git(repo, args...); e != nil {
			t.Fatal(e)
		}
	}
	b, e := book.Open(filepath.Join(d, "data", "b.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	c := make(blocked, 2)
	eng := Engine{B: b, Adapter: c, Policy: Policy{Project: "p", Repo: repo, Root: d, Home: d, Machine: "m", Defaults: true, Files: []verify.File{{Kind: "node", Path: "a.cjs"}}, Seats: []runtime.Seat{{Provider: "agy", Family: "google", Model: "gemini-4-neon"}}, Limits: scheduler.Limits{Slots: 2, SlotMiB: 1, Quota: map[string]int{"agy/gemini-4-neon": 60}}}}
	add := func(x *book.Tx) error {
		x.Put(book.Project{ID: "p", Slots: 2})
		_, e := x.Intake("p", "sample", "done", "", 2)
		return e
	}
	if e = b.Change(1, "intake", add); e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- eng.Run(ctx, d) }()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(6 * time.Second):
			t.Fatal("shutdown")
		}
	}()
	for i := range 2 {
		select {
		case <-c:
		case <-time.After(6 * time.Second):
			t.Fatal("admission")
		}
		if i == 0 {
			if e = b.Change(0, "intake", add); e != nil {
				t.Fatal(e)
			}
		}
	}
	s, _ := b.View(0)
	if len(s.Leases) != 2 || s.Signals["pulse:p"].At == 0 {
		t.Fatal("pulse")
	}
}
func TestOrphanAndBudget(t *testing.T) {
	d := t.TempDir()
	b, e := book.Open(filepath.Join(d, "private", "b.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	eng := Engine{B: b, Policy: Policy{Project: "lab", CapMicro: 3}}
	if e = b.Change(1, "orphan", func(x *book.Tx) error {
		task := book.Task{ID: "T", Project: "lab", SHA: strings.Repeat("a", 40), Status: "running", Request: "R"}
		x.Put(task)
		x.Put(book.Run{ID: "run", Task: "T", Reserved: 2, Status: "running"})
		x.Put(book.Lease{ID: "T", Project: "lab", Token: "occupied", Until: 2, Run: "run"})
		if eng.reserve(x, task, runtime.Job{MaxCostMicro: 2}) == nil {
			t.Fatal("over cap")
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	for range 2 {
		if e = eng.Reconcile(d); e != nil {
			t.Fatal(e)
		}
	}
	s, _ := b.View(0)
	if len(s.Questions) != 1 || s.Questions["Q1"].Auto != nil || s.Runs["run"].Status != "stopped" || s.Leases["T"].Token != "" {
		t.Fatal("orphan")
	}
}
