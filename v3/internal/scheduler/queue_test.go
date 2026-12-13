package scheduler

import (
	"df3/internal/book"
	"testing"
)

func TestRankAndFence(t *testing.T) {
	x := &book.Tx{At: 100}
	l := Limits{Slots: 4, FreeMiB: 16, SlotMiB: 1}
	for i, id := range []string{"a", "b", "c", "d", "e"} {
		p := "a"
		if i == 3 {
			p = "b"
		}
		x.Put(book.Project{ID: p, Rank: map[string]int{"a": 2, "b": 1}[p], Slots: 3})
		v := book.Task{ID: id, Branch: "shared", Project: p, Status: "queued", Priority: 1}
		if i < 2 {
			v.Priority = 5
		}
		if i == 1 || i == 2 {
			v.Deps = []string{string(id[0] - 1)}
		}
		if i == 4 {
			v.Parent = "a"
			v.Role = "recovery"
			v.Priority = 5
		}
		x.Put(v)
	}
	rows := Rank(x.State, l)
	if rows[0].ID != "d" || rows[1].Boost != "b" || rows[1].Priority != 1 || rows[4].Recovery {
		t.Fatal(rows)
	}
	x.Put(book.Proof{ID: "p", SHA: "s", Task: "a", Failed: "deploy", Base: "b", Rollback: "b"})
	x.Put(book.Decision{ID: "D", Task: "e", SHA: "s", Actor: "recovery", Failure: "p"})
	if Proven(x.State, x.Tasks["e"]) {
		t.Fatal("unproven preemption")
	}
	candidate := x.Tasks["e"]
	candidate.Role = "worker"
	x.Put(candidate)
	v, e := Tick(x, l, "a")
	if e != nil || x.Queues["100"].Expected != "d" {
		t.Fatal(e)
	}
	if _, e = Tick(x, l, "e"); e == nil {
		t.Fatal("double writer")
	}
	x.At = v.Until
	if Renew(x, v, true) == nil {
		t.Fatal("stale")
	}
}
