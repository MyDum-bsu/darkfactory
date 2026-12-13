package release

import (
	"df3/internal/runtime"
	"strings"
	"testing"
)

func TestPublicationUsesOnlyEnrolledRemote(t *testing.T) {
	p := Pipeline{Repo: t.TempDir(), Project: "lab", Native: Native{Remote: "https://github.com/example/research-platform.git"}}
	git := func(args ...string) string {
		t.Helper()
		v, err := runtime.Git(p.Repo, args...)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	git("init", "-b", "main")
	git("commit", "--allow-empty", "-m", "sample")
	sha := git("rev-parse", "HEAD")
	git("config", "url.https://alternate.invalid/.insteadOf", "https://github.com/")
	git("config", "remote.origin.url", "https://alternate.invalid/example")
	publish, err := p.publication(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Both checks are local. --get-url resolves Git's rewrite rules without
	// contacting the remote or initiating publication.
	b, err := publish("ls-remote", "--get-url", p.Remote)
	if err != nil || strings.TrimSpace(string(b)) != p.Remote {
		t.Fatal("local URL rewrite")
	}
	if _, err = publish("config", "--get", "remote.origin.url"); err == nil {
		t.Fatal("inherited origin")
	}
	if _, err = publish("cat-file", "-e", sha+"^{commit}"); err != nil {
		t.Fatal("missing source object", err)
	}
}
