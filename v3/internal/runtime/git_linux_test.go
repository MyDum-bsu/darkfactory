package runtime

import (
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestControllerGitCannotRunHelpers(t *testing.T) {
	d, _ := repo(t)
	run := func(args ...string) {
		t.Helper()
		if _, err := Git(d, args...); err != nil {
			t.Fatal(args[0], err)
		}
	}
	// Synthetic local attributes request a required external clean filter.
	// No new process outside system Git may execute on the controller.
	marker := filepath.Join(t.TempDir(), "marker")
	run("config", "filter.fixture.clean", "touch "+marker)
	run("config", "filter.fixture.required", "true")
	if err := os.WriteFile(filepath.Join(d, ".gitattributes"), []byte("*.txt filter=fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "input.txt"), []byte("value"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(d, "add", "input.txt"); err == nil {
		t.Fatal("external driver was allowed")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("repository started a controller command")
	}
	// The permanent restriction must die with the short-lived launch thread.
	if err := exec.CommandContext(t.Context(), "/usr/bin/true").Run(); err != nil {
		t.Fatal("Git restriction leaked into another operation")
	}
}

func TestCommitMessageBytes(t *testing.T) {
	for _, raw := range []string{
		"encoding UTF-16BE\n\nmessage",
		"tree object\n\nmsg\x00tail",
		"tree object\n\n\xff",
		"tree object\nmissing separator",
	} {
		if scanLines(strings.NewReader(raw), false) == nil {
			t.Fatal("ambiguous commit message was accepted")
		}
	}
	if err := scanLines(strings.NewReader("encoding UTF-8\n\nBoundary ≤ 100"), false); err != nil {
		t.Fatal(err)
	}
}

func TestHistorySeparatesMessagesAndPatches(t *testing.T) {
	for _, mode := range []string{"header", "colors", "reverted", "model", "output_encoding", "declared_encoding"} {
		t.Run(mode, func(t *testing.T) {
			dir, base := repo(t)
			git := func(args ...string) string {
				t.Helper()
				s, e := Git(dir, args...)
				if e != nil {
					t.Fatal(args[0], e)
				}
				return s
			}
			git("config", "color.ui", "always")
			git("config", "color.diff", "always")
			git("config", "log.showSignature", "true")
			message, data := "sample", "sample"
			bad, expected := "secret="+rand.Text(), "HYGIENE_PRIVATE"
			switch mode {
			case "header":
				message = "sample\n\ndiff --git a/example b/example\n" + bad
			case "colors", "reverted":
				data = bad
			case "model":
				message += "\n\ndiff --git a/sample b/sample\n" + strings.Join([]string{"claude", "sonnet", "unapproved"}, "-")
				expected = "HYGIENE_MODEL"
			case "output_encoding":
				git("config", "i18n.logOutputEncoding", "UTF-16BE")
				message = bad
			case "declared_encoding":
				git("config", "i18n.commitEncoding", "IBM037")
				git("config", "i18n.logOutputEncoding", "UTF-8")
				message = bad
			}
			name := filepath.Join(dir, "draft")
			if err := os.WriteFile(name, []byte(data), 0600); err != nil {
				t.Fatal(err)
			}
			git("add", "draft")
			git("commit", "-m", message)
			if mode == "reverted" {
				git("rm", "draft")
				git("commit", "-m", "remove draft")
			}
			if err := Inspect(dir, base, git("rev-parse", "HEAD")); err == nil || !strings.HasPrefix(err.Error(), expected) || strings.Contains(err.Error(), bad) {
				t.Fatalf("missing safe %s diagnostic", expected)
			}
		})
	}
}
