package book

import (
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
)

func TestPrefix(t *testing.T) {
	b, err := Open(filepath.Join(t.TempDir(), "store", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	var wg sync.WaitGroup
	for i := range 30 {
		wg.Go(func() {
			if e := b.Change(100, "intake", func(x *Tx) error { x.Put(Request{ID: fmt.Sprint(i)}); return nil }); e != nil {
				t.Error(e)
			}
		})
	}
	wg.Wait()
	if b.Change(0, "rollback", func(x *Tx) error { x.Put(Request{ID: "rollback"}); return errors.New("abort") }) == nil {
		t.Fatal("rollback")
	}
	for i := range 31 {
		s, e := b.View(int64(99 + i))
		if e != nil || len(s.Requests) != i || len(s.History) != i {
			t.Fatal(i, e)
		}
	}
	for _, op := range []string{"INSERT OR REPLACE INTO book_events SELECT * FROM book_events LIMIT 1", "UPDATE book_events SET ts=0", "DELETE FROM book_events"} {
		if _, e := b.db.Exec(op); e == nil {
			t.Fatal(op)
		}
	}
	if _, e := b.db.Exec("DROP TRIGGER immutable; UPDATE book_events SET ts=0 WHERE seq=1"); e != nil {
		t.Fatal(e)
	}
	if _, e := b.View(0); e == nil {
		t.Fatal("corruption")
	}
}
