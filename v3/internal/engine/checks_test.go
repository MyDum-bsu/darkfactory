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
	if f, detail = e.checkResult(j, fs[1], runtime.Result{}); f.Failed != 1 || !strings.HasPrefix(detail, "L3_MISSING") || !strings.Contains(detail, "DF_PREVIEW") || strings.Contains(detail, "DF3_PREVIEW") {
		t.Fatal("empty preview", detail)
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
	for _, prefix := range []string{"DF_PREVIEW=", "DF3_PREVIEW="} {
		for _, address := range []string{"", "http://preview.example.org/build", "https://other.invalid/build", e.PreviewBase + "-private", e.PreviewBase + "/../path", e.PreviewBase + "/%2e%2E", e.PreviewBase + "?view=abc", withUser.String()} {
			if f, detail = e.checkResult(j, fs[1], runtime.Result{Output: prefix + address}); f.Failed == 0 || !strings.HasPrefix(detail, "L3_URL") {
				t.Fatalf("untrusted URL %s%s: %s", prefix, address, detail)
			}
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

func TestPreviewEnvCompatAndConflict(t *testing.T) {
	base := "https://preview.example.org/build"
	u1 := base + "/app"
	u2 := base + "/admin"
	dir := t.TempDir()
	imgPath := filepath.Join(dir, "desktop.png")
	imgFile, err := os.Create(imgPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(imgFile, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	imgFile.Close()

	t.Run("canonical DF_PREVIEW only", func(t *testing.T) {
		got, err := previews("", base, "run-1", "noise\nOTHER_DF_PREVIEW=https://evil.invalid/x\nDF_PREVIEW="+u1+"\n")
		if err != nil || got != u1 {
			t.Fatalf("got=%q err=%v, want %q", got, err, u1)
		}
		got, err = previews("", base, "run-1", "DF_PREVIEW="+u1+"\nDF_PREVIEW="+u2+"\n")
		if err != nil || got != u1+" · "+u2 {
			t.Fatalf("two canonical links: got=%q err=%v", got, err)
		}
		if _, err := previews("", base, "run-1", "DF_PREVIEW="+u1+"\nDF_PREVIEW="+u2+"\nDF_PREVIEW="+base+"/extra\n"); err == nil || !strings.HasPrefix(err.Error(), "L3_URL") {
			t.Fatalf("expected L3_URL on >2 canonical URLs, got %v", err)
		}
	})

	t.Run("legacy DF3_PREVIEW only", func(t *testing.T) {
		got, err := previews("", base, "run-1", "DF3_PREVIEW="+u1+"\n")
		if err != nil || got != u1 {
			t.Fatalf("got=%q err=%v, want %q", got, err, u1)
		}
		got, err = previews("", base, "run-1", "DF3_PREVIEW="+u1+"\nDF3_PREVIEW="+u2+"\n")
		if err != nil || got != u1+" · "+u2 {
			t.Fatalf("two legacy links: got=%q err=%v", got, err)
		}
		if _, err := previews("", base, "run-1", "DF3_PREVIEW="+u1+"\nDF3_PREVIEW="+u2+"\nDF3_PREVIEW="+base+"/extra\n"); err == nil || !strings.HasPrefix(err.Error(), "L3_URL") {
			t.Fatalf("expected L3_URL on >2 legacy URLs, got %v", err)
		}
	})

	t.Run("equal pair deduplicates", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			output string
			want   string
		}{
			{"single primary then legacy", "DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u1 + "\n", u1},
			{"single legacy then primary", "DF3_PREVIEW=" + u1 + "\nDF_PREVIEW=" + u1 + "\n", u1},
			{"two urls same order", "DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u1 + "\nDF_PREVIEW=" + u2 + "\nDF3_PREVIEW=" + u2 + "\n", u1 + " · " + u2},
			{"two urls reversed legacy order", "DF_PREVIEW=" + u1 + "\nDF_PREVIEW=" + u2 + "\nDF3_PREVIEW=" + u2 + "\nDF3_PREVIEW=" + u1 + "\n", u1 + " · " + u2},
			{"duplicate same line symmetric", "DF_PREVIEW=" + u1 + "\nDF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u1 + "\n", u1},
		} {
			t.Run(tc.name, func(t *testing.T) {
				got, err := previews("", base, "run-1", tc.output)
				if err != nil || got != tc.want {
					t.Fatalf("got=%q err=%v, want %q", got, err, tc.want)
				}
			})
		}
		got, err := previews(dir, base, "run-1", "DF_PREVIEW="+u1+"\nDF3_PREVIEW="+u1+"\n")
		want := u1 + " · " + base + "/run-1/desktop.png"
		if err != nil || got != want {
			t.Fatalf("with screenshot: got=%q err=%v, want %q", got, err, want)
		}
	})

	t.Run("conflicting pair fails closed with L3_OUTPUT", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			dir    string
			output string
		}{
			{"single primary vs legacy", "", "DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u2 + "\n"},
			{"single legacy vs primary", "", "DF3_PREVIEW=" + u2 + "\nDF_PREVIEW=" + u1 + "\n"},
			{"primary superset", "", "DF_PREVIEW=" + u1 + "\nDF_PREVIEW=" + u2 + "\nDF3_PREVIEW=" + u1 + "\n"},
			{"legacy superset", "", "DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u2 + "\n"},
			{"trailing slash mismatch", "", "DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u1 + "/\n"},
			{"conflict still fails even with screenshots", dir, "DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u2 + "\n"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, err := previews(tc.dir, base, "run-1", tc.output)
				if err == nil {
					t.Fatal("expected conflict error, got nil")
				}
				msg := err.Error()
				if !strings.HasPrefix(msg, "L3_OUTPUT") || !strings.Contains(msg, "DF_PREVIEW") {
					t.Fatalf("expected L3_OUTPUT referencing DF_PREVIEW, got %q", msg)
				}
				if strings.Contains(msg, u1) || strings.Contains(msg, u2) {
					t.Fatalf("conflict error should not echo raw URLs: %q", msg)
				}
			})
		}

		e := Engine{Policy: Policy{PreviewBase: base}}
		f, detail := e.checkResult(runtime.Job{ID: "run-1", Artifacts: dir}, verify.File{Kind: "l3_cmd", Path: "L3"}, runtime.Result{
			Output: "DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=" + u2 + "\n",
		})
		if f.Failed != 1 || !strings.HasPrefix(detail, "L3_OUTPUT") || !strings.Contains(detail, "DF_PREVIEW") {
			t.Fatalf("checkResult conflict: check=%+v detail=%q", f, detail)
		}
	})

	t.Run("mixed valid and invalid fails closed with L3_URL", func(t *testing.T) {
		for _, out := range []string{
			"DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=https://other.invalid/build/app\n",
			"DF_PREVIEW=https://other.invalid/build/app\nDF3_PREVIEW=" + u1 + "\n",
			"DF_PREVIEW=" + u1 + "\nDF3_PREVIEW=\n",
			"DF_PREVIEW=\nDF3_PREVIEW=" + u1 + "\n",
		} {
			if _, err := previews("", base, "run-1", out); err == nil || !strings.HasPrefix(err.Error(), "L3_URL") {
				t.Fatalf("expected L3_URL for %q, got %v", out, err)
			}
		}
	})

	t.Run("diagnostics reference DF_ARTIFACTS and DF_PREVIEW", func(t *testing.T) {
		missingDir := filepath.Join(t.TempDir(), "does-not-exist")
		_, err := previews(missingDir, base, "run-1", "")
		if err == nil || !strings.HasPrefix(err.Error(), "L3_OUTPUT") || !strings.Contains(err.Error(), "DF_ARTIFACTS") || strings.Contains(err.Error(), "DF3_ARTIFACTS") {
			t.Fatalf("expected L3_OUTPUT referencing DF_ARTIFACTS, got %v", err)
		}
		_, err = previews("", base, "run-1", "")
		if err == nil || !strings.HasPrefix(err.Error(), "L3_MISSING") || !strings.Contains(err.Error(), "DF_PREVIEW") || strings.Contains(err.Error(), "DF3_PREVIEW") {
			t.Fatalf("expected L3_MISSING referencing DF_PREVIEW, got %v", err)
		}
	})
}
