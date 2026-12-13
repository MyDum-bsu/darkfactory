package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFreshSubscription(t *testing.T) {
	dir := t.TempDir()
	b, e := book.Open(filepath.Join(dir, "private", "b.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	q := filepath.Join(dir, "snapshot")
	s := runtime.Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	eng := Engine{B: b, Policy: Policy{QuotaFile: q, Seats: []runtime.Seat{s}}}
	now := time.Now().UnixMilli()
	for _, tc := range []struct {
		at   int64
		body string
		want int
	}{{now, `"minutes":99,"cpu":50`, 0}, {now - 305000, `"Remaining":{"agy/gemini-4-neon":99}`, 0}, {now, `"Remaining":{"agy/gemini-4-neon":1,"agy/gemini-4-neon":99}`, 0}, {now, `"Headers":{"agy/gemini-4-neon":{"x-remaining-7d-percent":"4"}}`, 4}, {now, `"Remaining":{"agy/gemini-4-neon":38}`, 38}} {
		if e = os.WriteFile(q, fmt.Appendf(nil, `{"At":%d,%s}`, tc.at, tc.body), 0600); e != nil {
			t.Fatal(e)
		}
		m := eng.quota()
		if m[key(s)] != tc.want || tc.want == 0 && len(m) != 0 {
			t.Fatal(m)
		}
	}
	if e = b.Change(now+1, "rate_limited", func(x *book.Tx) error {
		x.Put(book.Signal{ID: "quota:" + key(s), Kind: "quota", Ref: "0", At: x.At})
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	if eng.quota()[key(s)] != 0 {
		t.Fatal("newer 429 ignored")
	}
}
