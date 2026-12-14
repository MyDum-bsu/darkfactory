package runtime

import (
	"crypto/rand"
	"df3/internal/book"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestStrictProjectSpaceBinding(t *testing.T) {
	for _, good := range []string{"sp2238cfdea2b002629c14f78161fcf1dd", "sp-qa", "sp1", "space_1:a"} {
		if !ValidSpaceID(good) {
			t.Errorf("expected valid space %q", good)
		}
	}
	for _, bad := range []string{"", " ", "sp 1", "sp=1", "sp\n1", "sp\x001", "sp/1", "-leading"} {
		if ValidSpaceID(bad) {
			t.Errorf("expected invalid space %q", bad)
		}
	}

	agySeat := Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	g, j := cliJob(t, agySeat, "worker")
	g.Space = ""
	if _, err := g.Call(t.Context(), j); err == nil || !strings.HasPrefix(err.Error(), "HERDR_SPACE_MISSING") {
		t.Fatalf("missing space must fail closed with HERDR_SPACE_MISSING, got %v", err)
	}

	g.Space = "sp-darkfactory"
	j.Space = "sp-hilbert"
	if _, err := g.Call(t.Context(), j); err == nil || !strings.HasPrefix(err.Error(), "HERDR_SPACE_MISMATCH") {
		t.Fatalf("cross-space job must fail closed with HERDR_SPACE_MISMATCH, got %v", err)
	}
}

func TestAgyInteractivePersistLaunch(t *testing.T) {
	agySeat := Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	g, j := cliJob(t, agySeat, "worker")
	j.Profile = book.ProfileFeature
	j.VerifyCmd = "go test -race ./..."

	l, err := newLaunch(j, *g.Interactive)
	if err != nil {
		t.Fatal(err)
	}
	if l.Mode != AgyModeInteractivePersist {
		t.Fatalf("expected mode %q, got %q", AgyModeInteractivePersist, l.Mode)
	}
	if len(l.Argv) < 9 || l.Argv[0] != "agy" {
		t.Fatalf("unexpected argv: %v", l.Argv)
	}
	// Verify exact interactive persistent flags: --model <model> --effort <effort> --dangerously-skip-permissions --settings ... -i <prompt>
	joined := strings.Join(l.Argv, " ")
	for _, want := range []string{
		"--model gemini-4-neon",
		"--effort xhigh",
		"--dangerously-skip-permissions",
		"--settings",
		"-i ",
		"agy-persist:persist_arm",
		"df3 context --run " + j.ID,
		"df3 submit --run " + j.ID,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("interactive agy argv missing %q: %v", want, l.Argv)
		}
	}
	// Never double-suffix model name or leak DataOnly into argv.
	if slices.Contains(l.Argv, "gemini-4-neon-xhigh") || strings.Contains(joined, j.DataOnly) {
		t.Fatalf("unexpected model suffix or data leak in argv: %v", l.Argv)
	}
	// Verify settings disables G1 credits and trusts worktree.
	settingsIdx := slices.Index(l.Argv, "--settings")
	var settings map[string]any
	if settingsIdx < 0 || json.Unmarshal([]byte(l.Argv[settingsIdx+1]), &settings) != nil || settings["useG1Credits"] != false {
		t.Fatalf("invalid agy --settings: %v", l.Argv)
	}
	v := ticket{Job: j, Terminal: l, Space: g.Space, Nonce: rand.Text()}
	labels := v.labels()
	if labels["herdr.space"] != g.Space || labels["df3.mode"] != AgyModeInteractivePersist || labels["df3.profile"] != book.ProfileFeature {
		t.Fatalf("unexpected labels: %+v", labels)
	}

	// Read-only critic on agy always runs interactive TUI without persist_arm and stays blind.
	_, critic := cliJob(t, agySeat, "critic")
	critic.AgyMode = AgyModeHeadlessPersist
	critic.Profile = book.ProfileResearch
	cl, err := newLaunch(critic, *g.Interactive)
	if err != nil {
		t.Fatal(err)
	}
	if cl.Argv[0] != "agy" || cl.Mode != AgyModeInteractivePersist || strings.Contains(strings.Join(cl.Argv, " "), "persist_arm") {
		t.Fatalf("critic must use interactive agy without persist_arm: %v", cl.Argv)
	}
	if !strings.Contains(strings.Join(cl.Argv, " "), "methodology and reproducibility audit") {
		t.Fatalf("research critic missing methodology audit prompt: %v", cl.Argv)
	}
}

func TestAgyHeadlessPersistLaunch(t *testing.T) {
	agySeat := Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	g, j := cliJob(t, agySeat, "worker")
	j.AgyMode = AgyModeHeadlessPersist
	j.Profile = book.ProfileResearch
	j.VerifyCmd = "pytest -q"
	j.Deliverables = []string{"reports/summary.md"}
	j.WaveTimeoutSeconds = 3600
	j.MaxWaves = 16
	j.WallBudgetSeconds = 28800
	j.MaxContinuations = 8

	l, err := newLaunch(j, *g.Interactive)
	if err != nil {
		t.Fatal(err)
	}
	if l.Mode != AgyModeHeadlessPersist || len(l.Argv) < 12 || l.Argv[0] != "agy-persist" || l.Argv[1] != "run" {
		t.Fatalf("unexpected headless_persist argv: %v", l.Argv)
	}
	joined := strings.Join(l.Argv, " ")
	for _, want := range []string{
		"--cwd " + j.Tree,
		"--model gemini-4-neon",
		"--effort xhigh",
		"--wave-timeout 1h0m0s",
		"--max-waves 16",
		"--wall-budget 8h0m0s",
		"--max-continuations-per-wave 8",
		"--yolo",
		"--verify pytest -q",
		"--deliverable reports/summary.md",
		"--goal ",
		"never call persist_arm",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("headless argv missing %q: %v", want, l.Argv)
		}
	}
	if strings.Contains(joined, j.DataOnly) {
		t.Fatalf("DataOnly leaked into headless argv")
	}

	// Fail closed if neither verify nor deliverables are configured.
	gateless := j
	gateless.VerifyCmd = ""
	gateless.Deliverables = nil
	if _, err := newLaunch(gateless, *g.Interactive); err == nil {
		t.Fatal("accepted gateless headless_persist run")
	}

	// Fail closed on unsafe deliverable path or invalid mode/profile.
	badDeliv := j
	badDeliv.Deliverables = []string{"../escape.md"}
	if _, err := newLaunch(badDeliv, *g.Interactive); err == nil {
		t.Fatal("accepted path-traversal deliverable")
	}
	badMode := j
	badMode.AgyMode = "turbo_persist"
	if _, err := newLaunch(badMode, *g.Interactive); err == nil {
		t.Fatal("accepted invalid agy_mode")
	}
	badProf := j
	badProf.Profile = "unknown"
	if _, err := newLaunch(badProf, *g.Interactive); err == nil {
		t.Fatal("accepted invalid profile")
	}
}

func TestTrivialDocsOrConfigOnly(t *testing.T) {
	d, base := repo(t)
	commitFile := func(rel, content string) string {
		full := filepath.Join(d, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Git(d, "add", rel); err != nil {
			t.Fatal(err)
		}
		if _, err := Git(d, "commit", "-m", "edit "+rel); err != nil {
			t.Fatal(err)
		}
		sha, err := Git(d, "rev-parse", "HEAD")
		if err != nil {
			t.Fatal(err)
		}
		return sha
	}
	shaDoc := commitFile("docs/notes.md", "# Notes\n")
	if !TrivialDocsOrConfigOnly(d, base, shaDoc) {
		t.Fatal("docs/notes.md should be trivial")
	}
	shaCfg := commitFile("config/defaults.yaml", "timeout: 30\n")
	if !TrivialDocsOrConfigOnly(d, shaDoc, shaCfg) {
		t.Fatal("config/defaults.yaml should be trivial")
	}
	for _, nonTrivial := range []string{"src/main.go", "policy.json", "ops/cutover.sh", ".github/workflows/ci.yml", "package.json"} {
		prev, _ := Git(d, "rev-parse", "HEAD")
		next := commitFile(nonTrivial, "x\n")
		if TrivialDocsOrConfigOnly(d, prev, next) {
			t.Errorf("%s must NOT be treated as trivial doc/config", nonTrivial)
		}
	}
}
