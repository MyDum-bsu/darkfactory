package release_test

import (
	"df3/internal/book"
	"df3/internal/demo"
	"df3/internal/release"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocksAndProbe(t *testing.T) {
	for _, v := range []string{"personal-intel", "moml-course", "Personal-intel", "../public", "moml-course/"} {
		if release.Allowed(v) {
			t.Fatal("private alias")
		}
	}
	sha := strings.Repeat("a", 40)
	for _, healthy := range []string{`"healthy":true`, `"healthy":false,"HEALTHY":true`, `"healthy":true,"healthy":true`} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(`{"sha":"` + sha + `",` + healthy + `}`)) }))
		p := release.Pipeline{Project: "lab", Native: release.Native{Remote: "https://github.com/sample/lab.git", Probe: s.URL + "/version"}}
		got, e := p.Step(t.Context(), "smoke", sha)
		s.Close()
		if (got == sha && e == nil) != (healthy == `"healthy":true`) {
			t.Fatal("smoke")
		}
		if _, e = p.Step(t.Context(), "force", sha); e == nil {
			t.Fatal("unsafe action")
		}
		p.Probe = "http://invalid/version"
		if p.Valid() {
			t.Fatal("unsafe origin")
		}
	}
}
func TestEvidence(t *testing.T) {
	b, e := book.Open(filepath.Join(t.TempDir(), "data", "book.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	if e = demo.Seed(b); e != nil {
		t.Fatal(e)
	}
	s, _ := b.View(0)
	p := s.Proofs["P1"]
	if !release.Verified(s, p) {
		t.Fatal("positive control")
	}
	q := s.Runs[p.L2]
	q.Family = s.Runs[p.Worker].Family
	s.Runs[p.L2] = q
	if release.Verified(s, p) {
		t.Fatal("self approval")
	}
}
