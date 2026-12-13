package book

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestDefaults(t *testing.T) {
	for _, kind := range []string{"timer", "red_stop", "auth", "permission", "decision"} {
		for _, enroll := range []bool{true, false} {
			x := &Tx{At: 1}
			v := Task{ID: "T", Project: "lab", Priority: 1, SHA: strings.Repeat("a", 40)}
			x.Put(v)
			if e := x.Ask(v, kind, "Снизить приоритет до 4?", enroll); e != nil {
				t.Fatal(e)
			}
			auto := kind == "timer" && enroll
			if (x.Questions["Q1"].Auto != nil) != auto {
				t.Fatal("unexpected timer")
			}
			for _, at := range []int64{300000, 300001} {
				x.At = at
				if e := x.Defaults("other"); e != nil || len(x.Decisions) != 0 {
					t.Fatal("foreign default")
				}
				if e := x.Defaults("lab"); e != nil {
					t.Fatal(e)
				}
			}
			if auto {
				if x.Decisions["D1"].Actor != "default" || x.Tasks["T"].Priority != 4 {
					t.Fatal("timer")
				}
				continue
			}
			if len(x.Decisions) > 0 || x.Answer("Q1", "wrong", 1, "answer", false) == nil || x.Answer("Q1", v.SHA, 0, "answer", true) == nil {
				t.Fatal("invalid decision")
			}
			if x.Answer("Q1", v.SHA, 1, "answer", false) != nil || x.Answer("Q1", v.SHA, 1, "answer", false) == nil || x.Decisions["D1"].SHA != v.SHA {
				t.Fatal("binding")
			}
		}
	}
}
func TestDetached(t *testing.T) {
	b, e := Open(filepath.Join(t.TempDir(), "private", "book.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	if e = b.Change(1, "facts", func(x *Tx) error {
		x.Put(Word{ID: "W", Text: "original"})
		x.Put(Task{ID: "t", Deps: []string{"a"}})
		x.Put(Question{ID: "Q", Options: []Option{{"yes", true}}})
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	s, _ := b.View(0)
	s.Questions["Q"].Options[0].Text = "no"
	s.Tasks["t"].Deps[0] = "b"
	s.History[0].Kind = "bad"
	if b.Change(2, "mutate", func(x *Tx) error { x.Put(Word{ID: "W", Text: "other"}); return nil }) == nil {
		t.Fatal("word rewrite")
	}
	s, _ = b.View(0)
	if s.Tasks["t"].Deps[0] != "a" || s.Questions["Q"].Options[0].Text != "yes" || s.History[0].Kind != "facts" {
		t.Fatal("aliased projection")
	}
}
