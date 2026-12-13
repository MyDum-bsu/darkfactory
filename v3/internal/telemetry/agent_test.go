package telemetry

import (
	"crypto/rand"
	"df3/internal/book"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestSigned(t *testing.T) {
	for _, u := range []string{"http://127.0.0.1:0/api/sample", "http://127.0.0.1:66555/api/sample", "http://127.0.0.1:1@localhost/api/sample", "http://169.254.169.254:80/api/sample", "http://127.0.0.1:3/api/sample?x"} {
		if Endpoint(u) {
			t.Fatal("unsafe endpoint")
		}
	}
	key := rand.Text() + rand.Text()
	b, e := book.Open(filepath.Join(t.TempDir(), "private", "store.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	now := time.Now().UnixMilli()
	v := book.Sample{At: now, Machine: "lab", Role: "work", Online: true, Total: 1}
	raw, _ := json.Marshal(v)
	accept := func(sig string) bool { return Accept(b, map[string]string{"lab": key}, raw, sig, now) == nil }
	if accept(Sign(key+"x", raw)) || !accept(Sign(key, raw)) || accept(Sign(key, raw)) {
		t.Fatal("binding")
	}
	s, _ := b.View(0)
	if Latest(s, now)["lab"] == nil || Latest(s, now+30000)["lab"] != nil {
		t.Fatal("missing gap")
	}
}
func TestProcessTree(t *testing.T) {
	d := t.TempDir()
	if e := os.WriteFile(filepath.Join(d, "run.pid"), []byte(strconv.Itoa(os.Getpid())), 0600); e != nil {
		t.Fatal(e)
	}
	var s Sampler
	if _, ok := s.Scan("host", "worker", d, 0); ok {
		t.Fatal("missing delta")
	}
	time.Sleep(60 * time.Millisecond)
	v, ok := s.Scan("host", "worker", d, 0)
	if !ok || v.Runs["run"].MiB < 1 {
		t.Fatal(v)
	}
}
