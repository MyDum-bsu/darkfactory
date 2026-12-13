package release_test

import (
	"context"
	"df3/internal/release"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type smokeHook struct{ calls int }

func (h *smokeHook) Step(_ context.Context, stage, sha string) (string, error) {
	if stage == "smoke" {
		h.calls++
	}
	return sha, nil
}
func TestExplicitRepoAndHealth(t *testing.T) {
	for _, code := range []int{http.StatusOK, http.StatusNoContent, http.StatusFound, http.StatusBadGateway} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(code) }))
		p := release.Pipeline{Project: "lab", Native: release.Native{Remote: "https://github.com/example/research-platform.git", HealthURL: srv.URL + "/health/ready"}}
		sha := strings.Repeat("b", 40)
		got, e := p.Step(t.Context(), "smoke", sha)
		srv.Close()
		if (got == sha && e == nil) != (code == 200) {
			t.Fatal(code)
		}
		for _, bad := range []string{"http://localhost:80", "http://127.0.0.1:80/../private", "https://example.invalid", "http://127.0.0.1:80/x?foo", "http://[::1]:80"} {
			p.HealthURL = bad
			if p.Valid() {
				t.Fatal(bad)
			}
		}
		p.HealthURL = ""
		h := &smokeHook{}
		p.Fallback = h
		if got, err := p.Step(t.Context(), "smoke", sha); got != sha || err != nil || h.calls != 1 {
			t.Fatal("smoke hook")
		}
		for _, slug := range []string{"personal-intel", "MOML-course", "..", "a/b", "untrusted?branch=main"} {
			p.Remote = "https://github.com/example/" + slug + ".git"
			if p.Valid() {
				t.Fatal(slug)
			}
		}
	}
}
