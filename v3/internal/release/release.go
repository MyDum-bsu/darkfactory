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
	"slices"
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
	attemptID := p.AttemptID
	if t.Stage3Required && attemptID == "" {
		return false
	}
	if w.AttemptID != attemptID {
		return false
	}
	if t.SpecReviewID != "" {
		sr, ok := s.SpecReviews[t.SpecReviewID]
		if ok && sr.ManifestSHA256 != "" {
			if p.ManifestSHA256 != sr.ManifestSHA256 {
				return false
			}
		} else if t.Stage3Required && !t.FastTrack {
			return false
		}
	} else if t.Stage3Required && !t.FastTrack {
		return false
	}
	if p.ManifestSHA256 != "" && w.ManifestSHA256 != p.ManifestSHA256 {
		return false
	}
	rp := book.ResolveReviewPolicy(t)
	skipL2 := p.L2Skipped && p.L2 == "" && p.Arbiter == "" && p.L2Spec == "" && p.SpecArbiter == "" && !p.SharedCriticFamily && rp.AllowL2Skipped && !s.Projects[t.Project].Push
	var c, sc book.Run
	if !skipL2 {
		if p.L2Skipped {
			return false
		}
		c = s.Runs[p.L2]
		if c.ID != p.L2 || !valid(c, "critic") || c.AttemptID != attemptID || w.Family == c.Family || (p.ManifestSHA256 != "" && c.ManifestSHA256 != p.ManifestSHA256) || (p.At != 0 && p.At < c.End) {
			return false
		}
		if rp.RequireSpecCritic {
			if p.L2Spec == "" || p.L2Spec == p.L2 {
				return false
			}
			sc = s.Runs[p.L2Spec]
			if sc.ID != p.L2Spec || !valid(sc, "spec_critic") || sc.AttemptID != attemptID || w.Family == sc.Family || (p.ManifestSHA256 != "" && sc.ManifestSHA256 != p.ManifestSHA256) || (p.At != 0 && p.At < sc.End) {
				return false
			}
			if p.SharedCriticFamily != (sc.Family == c.Family) {
				return false
			}
		} else if p.L2Spec != "" || p.SpecArbiter != "" || p.SharedCriticFamily {
			return false
		}
	}
	paths := map[string]bool{}
	end := w.End
	for _, id := range strings.Split(p.L1, ",") {
		l, f := s.Runs[id], s.Checks[id]
		if !valid(l, "check") || l.ID != id || l.Verdict != "DONE" || l.AttemptID != attemptID || (p.ManifestSHA256 != "" && l.ManifestSHA256 != p.ManifestSHA256) || l.Start < end || (!skipL2 && l.End > c.Start) || (sc.ID != "" && l.End > sc.Start) || f.ID != id || f.Run != id || f.SHA != p.SHA || !verify.Passed(f) || f.Skipped < 0 || f.Failure != "" || !filepath.IsLocal(f.Path) || paths[filepath.Clean(f.Path)] {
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
		targetOK := a.ArbiterTargetRunID == c.ID || (a.ArbiterTargetRunID == "" && !t.Stage3Required && attemptID == "")
		if a.ID != p.Arbiter || (p.At != 0 && p.At < a.End) || !valid(a, "arbiter") || a.AttemptID != attemptID || (p.ManifestSHA256 != "" && a.ManifestSHA256 != p.ManifestSHA256) || a.Family == w.Family || a.Family == c.Family || a.Verdict != "APPROVE" || a.Start < c.End || c.Verdict != "DEADLOCK" || !targetOK {
			return false
		}
	} else if c.Verdict != "APPROVE" {
		return false
	}
	if sc.ID != "" {
		if p.SpecArbiter != "" {
			if p.SpecArbiter == p.Arbiter {
				return false
			}
			sa := s.Runs[p.SpecArbiter]
			if sa.ID != p.SpecArbiter || (p.At != 0 && p.At < sa.End) || !valid(sa, "arbiter") || sa.AttemptID != attemptID || (p.ManifestSHA256 != "" && sa.ManifestSHA256 != p.ManifestSHA256) || sa.Family == w.Family || sa.Family == sc.Family || sa.Verdict != "APPROVE" || sa.Start < sc.End || sc.Verdict != "DEADLOCK" || sa.ArbiterTargetRunID != sc.ID {
				return false
			}
		} else if sc.Verdict != "APPROVE" {
			return false
		}
	}
	return true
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
	x.Put(book.Task{
		ID:                id,
		Request:           t.Request,
		Project:           t.Project,
		Parent:            t.ID,
		Profile:           t.Profile,
		Role:              "recovery",
		Title:             "Восстановление · " + t.Title,
		Feedback:          p.Failed,
		Branch:            "df3/" + id,
		Effort:            t.Effort,
		Max:               t.Max,
		Created:           x.At,
		Status:            "queued",
		Priority:          1,
		Release:           "unverified",
		SHA:               p.SHA,
		Stage3Required:    t.Stage3Required,
		RequireSpecReview: t.RequireSpecReview,
		SecurityAudit:     t.SecurityAudit,
		FastTrack:         t.FastTrack,
		UrgentIncident:    t.UrgentIncident,
		SpecPath:          t.SpecPath,
		SpecReviewID:      t.SpecReviewID,
		PlanPath:          t.PlanPath,
		AllowedPaths:      slices.Clone(t.AllowedPaths),
	})
	x.Put(book.Decision{ID: fmt.Sprintf("D%d", len(x.Decisions)+1), Task: id, Actor: "recovery", Failure: p.ID, Reason: p.Failed, SHA: p.SHA, At: x.At})
	return nil
}
