package main

import (
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/runtime"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCutoverFleetValidationOfflineEndToEnd(t *testing.T) {
	if exe, err := os.Executable(); err == nil {
		_ = os.Chmod(exe, 0755)
	}
	cutoverDir, err := filepath.Abs(filepath.Join("..", "..", "ops", "cutover"))
	if err != nil {
		t.Fatal(err)
	}
	fleetJSONPath := filepath.Join(cutoverDir, "fleet-prod.json")
	rawJSON, err := os.ReadFile(fleetJSONPath)
	if err != nil {
		t.Fatal(err)
	}
	if book.Sensitive(string(rawJSON)) {
		t.Fatal("fleet-prod.json must not contain sensitive data or hardcoded user home paths")
	}
	if !runtime.ModelsAllowed(string(rawJSON)) {
		t.Fatal("fleet-prod.json contains a retired or unapproved model ID")
	}

	var doc struct {
		Slots    int `json:"slots"`
		SlotMiB  int `json:"memory_per_slot_mib"`
		Projects []struct {
			Project              string `json:"project"`
			Name                 string `json:"name"`
			Space                string `json:"space"`
			Rank                 int    `json:"rank"`
			RepoRel              string `json:"repo_rel"`
			Branch               string `json:"branch"`
			Publish              bool   `json:"publish"`
			DefaultProfile       string `json:"default_profile"`
			AgyMode              string `json:"agy_mode"`
			CreateSpaceIfMissing bool   `json:"create_space_if_missing"`
		} `json:"projects"`
	}
	if err := json.Unmarshal(rawJSON, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Projects) != 9 || doc.Slots < 1 || doc.SlotMiB < 256 {
		t.Fatalf("unexpected fleet summary: projects=%d slots=%d mib=%d", len(doc.Projects), doc.Slots, doc.SlotMiB)
	}

	// Build an isolated fake HOME with all 9 repos and a mock Herdr docs.json
	// containing the 8 pre-existing spaces (omitting Hilbert so --ensure-spaces exercises creation).
	fakeHome := t.TempDir()
	// Keep temp path short enough so unix socket paths match real host constraints.
	var spaces []map[string]any
	for _, p := range doc.Projects {
		if !runtime.ValidSpaceID(p.Space) {
			t.Fatalf("project %s has invalid space id %q", p.Project, p.Space)
		}
		if !book.ValidProfile(p.DefaultProfile) {
			t.Fatalf("project %s has invalid default_profile %q", p.Project, p.DefaultProfile)
		}
		if !runtime.ValidAgyMode(p.AgyMode) {
			t.Fatalf("project %s has invalid agy_mode %q", p.Project, p.AgyMode)
		}
		if p.Project == "personal-intel" && p.Publish {
			t.Fatal("personal-intel must never have publish=true")
		}
		repoDir := filepath.Join(fakeHome, p.RepoRel)
		if err := os.MkdirAll(repoDir, 0700); err != nil {
			t.Fatal(err)
		}
		if _, err := runtime.Git(repoDir, "init", "-b", p.Branch); err != nil {
			t.Fatal(p.Project, err)
		}
		if _, err := runtime.Git(repoDir, "commit", "--allow-empty", "-m", "base"); err != nil {
			t.Fatal(p.Project, err)
		}
		if !p.CreateSpaceIfMissing {
			spaces = append(spaces, map[string]any{
				"id":     p.Space,
				"name":   p.Name,
				"folder": repoDir,
				"tabs":   []any{},
			})
		}
	}

	regDir := filepath.Join(fakeHome, ".local", "state", "herdr-core", "default")
	if err := os.MkdirAll(regDir, 0700); err != nil {
		t.Fatal(err)
	}
	regPath := filepath.Join(regDir, "docs.json")
	regBytes, _ := json.Marshal(map[string]any{
		"herdr-app": map[string]any{
			"value": map[string]any{"spaces": spaces},
		},
	})
	if err := os.WriteFile(regPath, regBytes, 0600); err != nil {
		t.Fatal(err)
	}

	// Verify missing Hilbert Space fails closed in openSite BEFORE --ensure-spaces runs.
	outYAML := filepath.Join(fakeHome, ".config", "df3", "fleet-prod.yaml")
	genCmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "generate-fleet.sh"),
		"--input", fleetJSONPath, "--home", fakeHome, "--registry", regPath, "--check-registry", "--mkdirs", "--output", outYAML)
	if out, err := genCmd.CombinedOutput(); err != nil {
		t.Fatalf("generate-fleet failed: %v\n%s", err, out)
	} else if !strings.Contains(string(out), "pending=1") || !strings.Contains(string(out), "hilbert-agent:Hilbert") {
		t.Fatalf("expected hilbert-agent pending space report, got: %s", out)
	}

	// Strictly parse generated YAML with df3's KnownFields(true) decoder!
	var m manifest
	if err := readPolicy(outYAML, &m); err != nil {
		t.Fatalf("generated fleet YAML failed df3 strict readPolicy: %v", err)
	}
	if len(m.Projects) != 9 || m.Slots != 6 || m.SlotMiB != 1536 {
		t.Fatalf("unexpected decoded manifest: projects=%d slots=%d mib=%d", len(m.Projects), m.Slots, m.SlotMiB)
	}

	b, err := book.Open(filepath.Join(fakeHome, "bookdir", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()

	// Opening hilbert-agent BEFORE Hilbert Space exists MUST fail closed with HERDR_SPACE_MISSING!
	var hilbertEnroll enrollment
	for _, c := range m.Projects {
		if c.policy().Project == "hilbert-agent" {
			hilbertEnroll = c
			break
		}
	}
	hilbertEnroll.Policy = hilbertEnroll.policy()
	hilbertEnroll.Policy.Limits.Slots = m.Slots
	hilbertEnroll.Policy.Limits.SlotMiB = m.SlotMiB
	if _, err := openSite("portfolio", b, hilbertEnroll, regPath); err == nil || !strings.HasPrefix(fault.Text(err, "DENIED"), "HERDR_SPACE_MISSING · ") {
		t.Fatalf("expected HERDR_SPACE_MISSING before Hilbert space creation, got %v", err)
	}

	// Now run --ensure-spaces to atomically create & bind the dedicated Hilbert Space!
	ensureCmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "generate-fleet.sh"),
		"--input", fleetJSONPath, "--home", fakeHome, "--registry", regPath, "--ensure-spaces")
	if out, err := ensureCmd.CombinedOutput(); err != nil {
		t.Fatalf("--ensure-spaces failed: %v\n%s", err, out)
	} else if !strings.Contains(string(out), "spaces_created=1 (Hilbert)") {
		t.Fatalf("expected Hilbert space creation, got: %s", out)
	}

	// Now EVERY SINGLE ONE of the 9 projects must pass openSite + Engine.Validate + unique Space IDs!
	seenSpaces := map[string]bool{}
	var sites []*site
	defer func() {
		for _, s := range sites {
			s.lock.Close()
		}
	}()
	for _, c := range m.Projects {
		pol := c.policy()
		pol.Limits.Slots = m.Slots
		pol.Limits.SlotMiB = m.SlotMiB
		c.Policy = pol
		s, err := openSite("portfolio", b, c, regPath)
		if err != nil {
			t.Fatalf("openSite(%s) failed after Hilbert space binding: %v", pol.Project, err)
		}
		if seenSpaces[s.project.Space] {
			t.Fatalf("duplicate space ID %s for %s", s.project.Space, pol.Project)
		}
		seenSpaces[s.project.Space] = true
		if s.engine.Space != s.project.Space || s.engine.AgyMode != runtime.AgyModeInteractivePersist || !s.engine.AgyFallback {
			t.Fatalf("project %s missing strict space or interactive_persist config: space=%q mode=%q fb=%v", pol.Project, s.engine.Space, s.engine.AgyMode, s.engine.AgyFallback)
		}
		sites = append(sites, s)
	}
	if err := enroll(b, sites); err != nil {
		t.Fatalf("enroll failed: %v", err)
	}

	// Verify cutover-to-df3.sh --dry-run and rollback-to-v2.sh --dry-run pass offline without mutating docs.json.
	beforeReg, _ := os.ReadFile(regPath)
	dryCut := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "cutover-to-df3.sh"),
		"--dry-run", "--skip-build", "--home", fakeHome, "--registry", regPath)
	if out, err := dryCut.CombinedOutput(); err != nil {
		t.Fatalf("cutover --dry-run failed: %v\n%s", err, out)
	} else if !strings.Contains(string(out), "DRY-RUN PASSED") {
		t.Fatalf("unexpected cutover dry-run output: %s", out)
	}
	afterReg, _ := os.ReadFile(regPath)
	if string(beforeReg) != string(afterReg) {
		t.Fatal("cutover --dry-run mutated Herdr docs.json")
	}

	dryRoll := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "rollback-to-v2.sh"),
		"--dry-run", "--home", fakeHome)
	if out, err := dryRoll.CombinedOutput(); err != nil {
		t.Fatalf("rollback --dry-run failed: %v\n%s", err, out)
	} else if !strings.Contains(string(out), "DRY-RUN PASSED") {
		t.Fatalf("unexpected rollback dry-run output: %s", out)
	}

	// Verify duplicate Herdr Space across two fleet projects fails closed in portfolio().
	dupPath := filepath.Join(fakeHome, "dup-fleet.yaml")
	rawYAML, err := os.ReadFile(outYAML)
	if err != nil {
		t.Fatal(err)
	}
	// Replace second project's space with first project's space to simulate cross-space collision.
	dupYAML := strings.Replace(string(rawYAML), "sp0a66ce0a3fa0909c588cf6c228251d2e", "sp2238cfdea2b002629c14f78161fcf1dd", 1)
	if err := os.WriteFile(dupPath, []byte(dupYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if err := portfolio(t.Context(), b, dupPath, regPath); err == nil {
		t.Fatal("duplicate/mismatched space in portfolio YAML must fail closed")
	}
}
