package diagnostics

import (
	"df3/internal/book"
	"testing"
)

func TestUnion(t *testing.T) {
	s := book.State{Runs: map[string]book.Run{"a": {Start: 1, End: 20}, "b": {Start: 8, End: 16}, "c": {Role: "check", Start: 11, End: 26}, "d": {Rework: true, Start: 19, End: 23}}, Changes: []book.Transition{{ID: "t", At: 24, Status: "queued"}}}
	r := Window(s, 5, 30)
	if r.Work != 6 || r.Both != 8 || r.Rework != 4 || r.Check != 3 || r.Wait != 4 {
		t.Fatal(r)
	}
}
