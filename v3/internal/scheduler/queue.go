package scheduler

import (
	"cmp"
	"crypto/rand"
	"df3/internal/book"
	"df3/internal/release"
	"fmt"
	"slices"
)

type Limits struct {
	Slots, FreeMiB, SlotMiB int
	Killed                  bool
	Quota                   map[string]int
	QuotaReady              func(book.Task) bool             `json:"-" yaml:"-"`
	Stage3Ready             func(book.State, book.Task) bool `json:"-" yaml:"-"`
}

func Proven(s book.State, t book.Task) bool {
	if t.Role != "recovery" || t.Parent == "" {
		return false
	}
	parent := s.Tasks[t.Parent]
	if parent.Status != "failed" || parent.Project != t.Project || parent.Request != t.Request || parent.Role != "release" || t.Request == "" {
		return false
	}
	for _, d := range s.Decisions {
		p := s.Proofs[d.Failure]
		if p.ID == d.Failure && p.At > 0 && p.At <= d.At && d.At <= t.Created && p.SHA == parent.SHA && p.Merge == p.SHA && p.Push == p.SHA && p.CI == p.SHA && release.Green(s, p) && release.SHA.MatchString(p.Base) && d.Actor == "recovery" && d.Task == t.ID && p.Task == t.Parent && p.SHA == d.SHA && p.SHA != "" && (p.Failed == "deploy" || p.Failed == "smoke") && p.Rollback == p.Base && p.Base != "" {
			return true
		}
	}
	return false
}
func Rank(s book.State, l Limits) []book.Candidate {
	priority := map[string]int{}
	boost := map[string]string{}
	ids := []string{}
	for id, t := range s.Tasks {
		if !slices.Contains([]string{"done", "stopped", "failed"}, t.Status) {
			priority[id] = t.Priority
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	for range len(ids) {
		changed := false
		for _, id := range ids {
			for _, dep := range s.Tasks[id].Deps {
				if priority[dep] > priority[id] {
					priority[dep] = priority[id]
					boost[dep] = id
					changed = true
				}
			}
		}
		if !changed {
			break
		}
	}
	used := map[string]int{}
	locked := map[[2]string]bool{}
	n := 0
	for _, v := range s.Leases {
		if v.Token != "" {
			used[v.Project]++
			locked[[2]string{v.Project, v.Branch}] = true
			n++
		}
	}
	var rows []book.Candidate
	for _, id := range ids {
		t := s.Tasks[id]
		if !slices.Contains([]string{"queued", "waiting_deps", "rework"}, t.Status) {
			continue
		}
		r := book.Candidate{ID: id, Priority: priority[id], Boost: boost[id], Recovery: Proven(s, t)}
		for _, d := range t.Deps {
			if s.Tasks[d].Status != "done" {
				r.Needs = append(r.Needs, d)
			}
		}
		switch {
		case len(r.Needs) > 0:
			r.Blocked = "deps"
		case t.Source != "":
			r.Blocked = "shadow"
		case t.Role == "recovery" && !r.Recovery:
			r.Blocked = "proof"
		case l.Stage3Ready != nil && !l.Stage3Ready(s, t):
			r.Blocked = "spec_review"
		case l.Killed:
			r.Blocked = "stop"
		case l.SlotMiB <= 0 || l.FreeMiB < (n+1)*l.SlotMiB:
			r.Blocked = "ram"
		case n >= l.Slots || used[t.Project] >= s.Projects[t.Project].Slots:
			r.Blocked = "slots"
		case t.Branch == "" || locked[[2]string{t.Project, t.Branch}] || s.Leases[id].Token != "":
			r.Blocked = "writer"
		case l.QuotaReady != nil && !l.QuotaReady(t):
			r.Blocked = "quota"
		}
		rows = append(rows, r)
	}
	slices.SortFunc(rows, func(a, b book.Candidate) int {
		if a.Recovery != b.Recovery {
			if a.Recovery {
				return -1
			}
			return 1
		}
		u, v := s.Tasks[a.ID], s.Tasks[b.ID]
		return cmp.Or(cmp.Compare(a.Priority, b.Priority), cmp.Compare(s.Projects[u.Project].Rank, s.Projects[v.Project].Rank), cmp.Compare(u.Created, v.Created), cmp.Compare(a.ID, b.ID))
	})
	rank := 0
	for i := range rows {
		if len(rows[i].Needs) == 0 {
			rank++
			rows[i].Rank = rank
		}
	}
	return rows
}
func Tick(x *book.Tx, l Limits, actual string) (book.Lease, error) {
	q := book.Queue{ID: fmt.Sprint(x.At), Rows: Rank(x.State, l), At: x.At, Slots: l.Slots, Free: l.FreeMiB, SlotMiB: l.SlotMiB, Killed: l.Killed, Quota: l.Quota}
	valid := false
	for _, r := range q.Rows {
		if r.Blocked == "" {
			if q.Expected == "" {
				q.Expected = r.ID
			}
			if actual == r.ID {
				valid = true
			}
		}
	}
	if actual != "" && !valid {
		return book.Lease{}, book.ErrDenied
	}
	q.Chosen = cmp.Or(actual, q.Expected)
	x.Put(q)
	if q.Chosen == "" {
		return book.Lease{}, nil
	}
	t := x.Tasks[q.Chosen]
	lease := book.Lease{ID: t.ID, Token: rand.Text(), Branch: t.Branch, Project: t.Project, Until: x.At + 30000}
	t.Status = "running"
	x.Put(t)
	x.Put(lease)
	return lease, nil
}
func Renew(x *book.Tx, l book.Lease, finish bool) error {
	v := x.Leases[l.ID]
	if v.Token == "" || v.Token != l.Token || v.Until <= x.At {
		return book.ErrDenied
	}
	v.Until = x.At + 30000
	if finish {
		v.Token = ""
		v.Until = 0
	}
	x.Put(v)
	return nil
}
