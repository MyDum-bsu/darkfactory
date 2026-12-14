// Package release only accepts independently verifiable receipts, never prose.
package release

import (
	"context"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/runtime"
	"df3/internal/verify"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
)

type digestFormat struct{}

var SHA digestFormat

func (digestFormat) MatchString(v string) bool {
	return len(v) == 40 && strings.Trim(v, "0123456789abcdef") == "" && strings.Trim(v, "0") != ""
}

func Green(s book.State, p book.Proof) bool {
	t := s.Tasks[p.Task]
	w := s.Runs[p.Worker]
	valid := func(r book.Run, role string) bool {
		return r.ID != "" && r.Task == t.ID && r.Role == role && r.SHA == t.SHA && r.Status == "ok" && r.Exit == 0 && r.End >= r.Start && r.Start > 0 && (role == "check" || (runtime.Seat{Provider: r.Provider, Family: r.Family, Model: r.Model}).Eligible(role))
	}
	if !SHA.MatchString(t.SHA) || p.SHA != t.SHA || p.Hygiene != t.SHA || !valid(w, "worker") || w.Verdict != "DONE" || w.ID != p.Worker {
		return false
	}
	skipL2 := p.L2Skipped && p.L2 == "" && p.Arbiter == "" && book.EffectiveProfile(t.Profile) == book.ProfileQuick && !s.Projects[t.Project].Push
	var c book.Run
	if !skipL2 {
		if p.L2Skipped {
			return false
		}
		c = s.Runs[p.L2]
		if c.ID != p.L2 || !valid(c, "critic") || w.Family == c.Family || p.At != 0 && p.At < c.End {
			return false
		}
	}
	paths := map[string]bool{}
	end := w.End
	for _, id := range strings.Split(p.L1, ",") {
		l, f := s.Runs[id], s.Checks[id]
		if !valid(l, "check") || l.ID != id || l.Verdict != "DONE" || l.Start < end || (!skipL2 && l.End > c.Start) || f.ID != id || f.Run != id || f.SHA != p.SHA || !verify.Passed(f) || f.Skipped < 0 || f.Failure != "" || !filepath.IsLocal(f.Path) || paths[filepath.Clean(f.Path)] {
			return false
		}
		paths[filepath.Clean(f.Path)] = true
		end = l.End
	}
	if len(paths) != p.Files {
		return false
	}
	if skipL2 {
		return p.At == 0 || p.At >= end
	}
	if p.Arbiter != "" {
		a := s.Runs[p.Arbiter]
		return a.ID == p.Arbiter && (p.At == 0 || p.At >= a.End) && valid(a, "arbiter") && a.Family != w.Family && a.Family != c.Family && a.Verdict == "APPROVE" && a.Start >= c.End && c.Verdict == "DEADLOCK"
	}
	return c.Verdict == "APPROVE"
}
func Allowed(project string) bool {
	return regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`).MatchString(project) && project != "personal-intel" && project != "moml-course"
}
func Verified(s book.State, p book.Proof) bool {
	t := s.Tasks[p.Task]
	return !p.L2Skipped && p.L2 != "" && (p.Branch == "" || p.Branch == "main" || p.Branch == "master") && p.At > 0 && p.Rollback == "" && SHA.MatchString(p.Main) && SHA.MatchString(p.Base) && (t.Role == "release" || t.Role == "recovery") && Allowed(t.Project) && s.Projects[t.Project].Push && Green(s, p) && p.Failed == "" && p.Merge == p.SHA && p.Push == p.SHA && p.CI == p.SHA && p.Deploy == p.SHA && p.Smoke == p.SHA
}

type Transport interface {
	Step(context.Context, string, string) (string, error)
}

// The enrolled transport is responsible for CI completion and probe observations.
func Execute(ctx context.Context, s book.State, repo string, p book.Proof, tr Transport, fence func() error) (book.Proof, error) {
	t := s.Tasks[p.Task]
	if (t.Role != "release" && t.Role != "recovery") || !Allowed(t.Project) || !s.Projects[t.Project].Push || !Green(s, p) || !SHA.MatchString(p.Base) || tr == nil || !runtime.Clean(repo, p.Main) || !runtime.Hygiene(t.Worktree, p.Main, p.SHA) {
		return p, fault.New("RELEASE_GATE", "Verify project publication authority, SHA-bound L1 and L2, hygiene, clean base and transport")
	}
	branch, e := runtime.Git(repo, "branch", "--show-current")
	if p.Branch == "" {
		p.Branch = "main"
	}
	if e != nil || (p.Branch != "main" && p.Branch != "master") || branch != p.Branch || fence() != nil || ctx.Err() != nil {
		return p, fault.New("RELEASE_BRANCH", "Check main or master, lease, stop file and active controller")
	}
	if _, e = runtime.Git(repo, "merge", "--ff-only", p.SHA); e != nil || !runtime.Clean(repo, p.SHA) {
		return p, fault.New("RELEASE_MERGE", "Fast-forward failed or checkout differs from the accepted SHA")
	}
	p.Merge = p.SHA
	for _, stage := range []struct {
		name string
		dest *string
	}{{"push", &p.Push}, {"ci", &p.CI}, {"deploy", &p.Deploy}, {"smoke", &p.Smoke}} {
		current, err := runtime.Git(repo, "branch", "--show-current")
		if err != nil || current != p.Branch || ctx.Err() != nil || fence() != nil || !runtime.Clean(repo, p.SHA) {
			return p, fault.New("RELEASE_"+strings.ToUpper(stage.name), "Check branch, lease, stop file and exact accepted SHA before continuing")
		}
		got, e := tr.Step(ctx, stage.name, p.SHA)
		if e != nil || got != p.SHA {
			p.Failed = stage.name
			if (stage.name == "deploy" || stage.name == "smoke") && fence() == nil {
				if got, e = tr.Step(ctx, "rollback", p.Base); e == nil && got == p.Base {
					p.Rollback = got
				}
			}
			return p, nil
		}
		*stage.dest = got
	}
	current, err := runtime.Git(repo, "branch", "--show-current")
	if err != nil || current != p.Branch || ctx.Err() != nil || fence() != nil || !runtime.Clean(repo, p.SHA) {
		return p, fault.New("RELEASE_FINAL", "The final checkout or lease does not match the proof")
	}
	return p, nil
}
func Record(x *book.Tx, p book.Proof) error {
	t := x.Tasks[p.Task]
	p.At = x.At
	p.ID = fmt.Sprintf("P%d", len(x.Proofs)+1)
	if !Green(x.State, p) {
		return fault.New("RELEASE_PROOF", "Verify the exact candidate and the order of worker, tests, critic and arbiter receipts")
	}
	x.Put(p)
	if Verified(x.State, p) {
		t.Status = "done"
		t.Release = "verified_in_book"
		t.Verified = t.SHA
		x.Put(t)
		r := x.Requests[t.Request]
		r.Closed = x.At
		r.Status = "done"
		x.Put(r)
		return nil
	}
	t.Status = "failed"
	t.Release = "unverified"
	x.Put(t)
	if t.Role == "recovery" || p.Base == "" || p.Rollback != p.Base || (p.Failed != "deploy" && p.Failed != "smoke") {
		return x.Ask(t, "red_stop", "RELEASE_"+strings.ToUpper(p.Failed)+" · Выпуск остановлен. Проверьте результат этапа и SHA перед продолжением.", false)
	}
	id := fmt.Sprintf("T%02d", len(x.Tasks)+1)
	x.Put(book.Task{ID: id, Request: t.Request, Project: t.Project, Parent: t.ID, Profile: t.Profile, Role: "recovery", Title: "Восстановление · " + t.Title, Feedback: p.Failed, Branch: "df3/" + id, Effort: t.Effort, Max: t.Max, Created: x.At, Status: "queued", Priority: 1, Release: "unverified", SHA: p.SHA})
	x.Put(book.Decision{ID: fmt.Sprintf("D%d", len(x.Decisions)+1), Task: id, Actor: "recovery", Failure: p.ID, Reason: p.Failed, SHA: p.SHA, At: x.At})
	return nil
}
