package engine

import (
	"bytes"
	"df3/internal/book"
	"df3/internal/runtime"
	"df3/internal/scheduler"
	"df3/internal/verify"
	"encoding/json"
	"image"
	"image/png"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProjectCheckHooks(t *testing.T) {
	dir := t.TempDir()
	e := Engine{Adapter: make(blocked, 1), Policy: Policy{Project: "demo", Repo: filepath.Join(dir, "repo"), Home: dir, Root: dir, Machine: "lab", Seats: []runtime.Seat{agentA, agentB}, Limits: scheduler.Limits{Slots: 2, SlotMiB: 1}, L1Cmd: "printf 'valid'; echo 'details' >&2; exit 13", L3Cmd: "make preview", PreviewBase: "https://preview.example.org/build", Artifacts: filepath.Join(dir, "artifacts"), CheckSeconds: 45}}
	for _, p := range []string{e.Repo, e.Artifacts} {
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.Validate(); err != nil {
		t.Fatal(err)
	}
	fs := e.checks()
	if len(fs) != 2 || fs[0].Kind != "l1_cmd" || fs[1].Kind != "l3_cmd" {
		t.Fatal(fs)
	}
	j := runtime.Job{Role: "check", ID: "test-run", SHA: strings.Repeat("b", 40)}
	if err := e.checkJob(&j, fs[0]); err != nil || j.CheckTimeout != 45 || len(j.Args) != 2 || j.Args[0] != "command" || j.Args[1] != e.L1Cmd {
		t.Fatal("command binding")
	}
	var out bytes.Buffer
	if err := runtime.FileCheck(append([]string{j.ID, j.SHA}, j.Args...), &out); err != nil {
		t.Fatal(err)
	}
	var r runtime.Result
	if json.Unmarshal(out.Bytes(), &r) != nil || r.Exit != 13 || !strings.Contains(r.Output, "validdetails") {
		t.Fatal("stdout, stderr or exit")
	}
	f, detail := e.checkResult(j, fs[0], r)
	if f.Failed != 1 || !strings.Contains(detail, "L1_EXIT · exit 13") {
		t.Fatal(detail)
	}
	r.Output = "password" + "=" + "fake-only-fixture"
	f, detail = e.checkResult(j, fs[0], r)
	if f.Failed != 1 || book.Sensitive(detail) || strings.Contains(detail, "fake-only") {
		t.Fatal("sensitive error")
	}
	if err := e.checkJob(&j, fs[1]); err != nil || j.Args[1] != "make preview" || j.Artifacts != filepath.Join(e.Artifacts, j.ID) {
		t.Fatal("L3 binding")
	}
	if os.Mkdir(j.Artifacts, 0700) != nil {
		t.Fatal("artifacts")
	}
	if f, detail = e.checkResult(j, fs[1], runtime.Result{}); f.Failed != 1 || !strings.HasPrefix(detail, "L3_MISSING") {
		t.Fatal("empty preview")
	}
	for _, name := range []string{"desktop.png", "mobile.png"} {
		img, err := os.Create(filepath.Join(j.Artifacts, name))
		if err != nil {
			t.Fatal(err)
		}
		if err = png.Encode(img, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
			t.Fatal(err)
		}
		img.Close()
	}
	f, detail = e.checkResult(j, fs[1], runtime.Result{Output: "DF3_PREVIEW=" + e.PreviewBase + "/score\n"})
	if !verify.Passed(f) || !strings.Contains(detail, e.PreviewBase+"/score") || !strings.Contains(detail, j.ID+"/desktop.png") || !strings.Contains(detail, j.ID+"/mobile.png") {
		t.Fatal("preview links", detail)
	}
	withUser, err := url.Parse(e.PreviewBase)
	if err != nil {
		t.Fatal(err)
	}
	withUser.User = url.User("fixture")
	for _, address := range []string{"http://preview.example.org/build", "https://other.invalid/build", e.PreviewBase + "-private", e.PreviewBase + "/../path", e.PreviewBase + "/%2e%2E", e.PreviewBase + "?view=abc", withUser.String()} {
		if f, _ = e.checkResult(j, fs[1], runtime.Result{Output: "DF3_PREVIEW=" + address}); f.Failed == 0 {
			t.Fatal("untrusted URL")
		}
	}
	if err := os.Symlink(filepath.Join(j.Artifacts, "mobile.png"), filepath.Join(j.Artifacts, "mobile.jpg")); err != nil {
		t.Fatal(err)
	}
	if _, err := previews(j.Artifacts, e.PreviewBase, j.ID, ""); err == nil {
		t.Fatal("symlink preview")
	}
	e.Files = []verify.File{{Kind: "node", Path: "app.test.js"}}
	if e.Validate() == nil {
		t.Fatal("ambiguous L1")
	}
	e.L1Cmd = ""
	if err := e.Validate(); err != nil {
		t.Fatal(err)
	}
	e.Files[0].Kind = "l1_cmd"
	if e.Validate() == nil {
		t.Fatal("command in file list")
	}
}
