package book

import (
	"fmt"
	"path/filepath"
	"testing"
)

func TestMixedScrub(t *testing.T) {
	b, e := Open(filepath.Join(t.TempDir(), "private", "mix.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	for i := 1; i <= 390; i++ {
		if err := b.Change(int64(i), "sample", func(x *Tx) error {
			if i%30 == 0 {
				id := fmt.Sprint(i)
				x.Put(Task{ID: id, Status: "queued"})
			}
			x.Put(Sample{ID: "sample", At: x.At, Machine: "lab"})
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	for _, cut := range []int64{0, 389, 180} {
		s, e := b.View(cut)
		if cut == 0 {
			cut = 390
		}
		if e != nil || len(s.Changes) != int(cut/30) {
			t.Fatal("missing changes")
		}
		marks := map[int64]bool{}
		for _, m := range s.History {
			marks[m.At] = true
		}
		for i := int64(30); i <= cut; i += 30 {
			if !marks[i] {
				t.Fatal("suppressed fact", i)
			}
		}
	}
}
