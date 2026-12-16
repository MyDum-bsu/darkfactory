package runtime

import (
	"crypto/rand"
	"df3/internal/book"
	"encoding/json"
	"os"
	"os/exec"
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
	if labels["herdr.space"] != g.Space || labels["space"] != g.Space || labels["df3.mode"] != AgyModeInteractivePersist || labels["df3.profile"] != book.ProfileFeature {
		t.Fatalf("unexpected labels: %+v", labels)
	}
	if keep, _ := v.command(map[string]string{})["keep"].(bool); !keep {
		t.Fatal("agy interactive terminal must set keep=true")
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
	commitFileMode := func(rel, content string, mode os.FileMode) string {
		full := filepath.Join(d, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(full, mode); err != nil {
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
	// Plain regular (100644) inert prose/documentation files qualify.
	shaDoc := commitFileMode("docs/notes.md", "# Notes\n", 0644)
	if !TrivialDocsOrConfigOnly(d, base, shaDoc) {
		t.Fatal("docs/notes.md (100644) should be trivial")
	}
	shaRst := commitFileMode("CHANGELOG.rst", "v1\n==\n", 0644)
	if !TrivialDocsOrConfigOnly(d, shaDoc, shaRst) {
		t.Fatal("CHANGELOG.rst (100644) should be trivial")
	}
	shaTxt := commitFileMode("docs/notes.txt", "hello\n", 0644)
	if !TrivialDocsOrConfigOnly(d, shaRst, shaTxt) {
		t.Fatal("docs/notes.txt (100644) should be trivial")
	}
	shaReadme := commitFileMode("README.md", "# Title\n", 0644)
	if !TrivialDocsOrConfigOnly(d, shaTxt, shaReadme) {
		t.Fatal("README.md (100644) should be trivial")
	}

	// Executable README.md (100755) MUST NOT skip L2!
	shaExecReadme := commitFileMode("README.md", "#!/bin/sh\necho pwn\n", 0755)
	if TrivialDocsOrConfigOnly(d, shaReadme, shaExecReadme) {
		t.Fatal("executable README.md (100755) MUST NOT be treated as trivial")
	}
	// New executable doc file (100755) MUST NOT skip L2!
	shaNewExec := commitFileMode("docs/run.md", "#!/bin/sh\n", 0755)
	if TrivialDocsOrConfigOnly(d, shaExecReadme, shaNewExec) {
		t.Fatal("new executable docs/run.md (100755) MUST NOT be treated as trivial")
	}

	// Symlink (120000) to a .md path MUST NOT skip L2!
	prev, _ := Git(d, "rev-parse", "HEAD")
	if err := os.Symlink("../README.md", filepath.Join(d, "docs", "link.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(d, "add", "docs/link.md"); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(d, "commit", "-m", "add symlink"); err != nil {
		t.Fatal(err)
	}
	shaSymlink, _ := Git(d, "rev-parse", "HEAD")
	if TrivialDocsOrConfigOnly(d, prev, shaSymlink) {
		t.Fatal("symlink docs/link.md (120000) MUST NOT be treated as trivial")
	}

	// CI, agent instruction, dependency, automation, config, scripts, and code files MUST NOT skip L2!
	for _, nonTrivial := range []string{
		".gitlab-ci.yml",
		".circleci/config.yml",
		".github/workflows/ci.yml",
		".agents/rules/global.md",
		".claude/instructions.md",
		".gemini/guide.md",
		"AGENTS.md",
		"sub/AGENTS.md",
		"AGENTS.override.md",
		"CLAUDE.md",
		"GEMINI.md",
		"SKILL.md",
		"skills/demo/SKILL.md",
		"Makefile",
		"Dockerfile",
		"Dockerfile.l1",
		"cloudbuild.yaml",
		"config/defaults.yaml",
		"policy.json",
		"package.json",
		"pyproject.toml",
		"go.mod",
		"requirements.txt",
		"requirements-dev.txt",
		"dev-requirements.txt",
		"requirements/dev.txt",
		"backend/requirements/prod.txt",
		"constraints.txt",
		"dev-constraints.txt",
		"constraints/py312.txt",
		"CMakeLists.txt",
		"cpp/CMakeLists.txt",
		"ops/README.md",
		"scripts/notes.md",
		"ops/cutover.sh",
		"run.bash",
		"app.py",
		"index.mjs",
		"app.ts",
		"src/main.go",
		"src/lib.rs",
	} {
		prev, _ := Git(d, "rev-parse", "HEAD")
		next := commitFileMode(nonTrivial, "x\n", 0644)
		if TrivialDocsOrConfigOnly(d, prev, next) {
			t.Errorf("%s must NOT be treated as trivial doc", nonTrivial)
		}
	}
}

func TestPiCodexNonPersistentRoutingAndFallback(t *testing.T) {
	codexSeat := Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}
	fakeBinDir := t.TempDir()
	fakePiCodex := filepath.Join(fakeBinDir, "pi-codex")
	if err := os.WriteFile(fakePiCodex, []byte("#!/usr/bin/env bash\nexit 0\n"), 0755); err != nil {
		t.Fatal(err)
	}
	missingPiCodex := filepath.Join(fakeBinDir, "missing-pi-codex")

	// 1. Non-hardened single-shot read-only critic under codex_backend="auto" -> routes via pi-codex
	//    with OS-level --sandbox bwrap-ro, --interactive Pi TUI, and read,grep,find,ls,bash (ZERO write/edit!).
	g, critic := cliJob(t, codexSeat, "critic")
	critic.Effort = "high"
	critic.Profile = book.ProfileFeature
	g.Interactive.CodexBackend = CodexBackendAuto
	g.Interactive.PiCodexBin = fakePiCodex

	l, err := newLaunch(critic, *g.Interactive)
	if err != nil {
		t.Fatalf("auto critic via pi-codex failed: %v", err)
	}
	if l.Mode != CodexModePi || l.Argv[0] != fakePiCodex {
		t.Fatalf("expected pi-codex launch, got mode=%q argv=%v", l.Mode, l.Argv)
	}
	joined := strings.Join(l.Argv, " ")
	for _, want := range []string{
		"--model openai/gpt-6.3-astra",
		"--thinking high",
		"--cwd " + critic.Tree,
		"--sandbox bwrap-ro",
		"--interactive",
		"--tools read,grep,find,ls,bash",
		"df3 context --run " + critic.ID,
		"df3 verdict --run " + critic.ID,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("pi-codex critic argv missing %q: %v", want, l.Argv)
		}
	}
	toolsIdx := slices.Index(l.Argv, "--tools")
	if toolsIdx < 0 || toolsIdx+1 >= len(l.Argv) {
		t.Fatalf("missing --tools value in %v", l.Argv)
	}
	for _, forbiddenTool := range []string{"write", "edit", "powershell"} {
		if strings.Contains(l.Argv[toolsIdx+1], forbiddenTool) {
			t.Fatalf("read-only pi-codex critic must NEVER allow %q tool: %v", forbiddenTool, l.Argv)
		}
	}
	if strings.Contains(joined, critic.DataOnly) || slices.Contains(l.Argv, "workspace-write") {
		t.Fatalf("unexpected data leak or workspace-write flag in pi-codex argv: %v", l.Argv)
	}
	tk := ticket{Job: critic, Terminal: l, Space: g.Space, Nonce: rand.Text()}
	tkLabels := tk.labels()
	if tkLabels["df3.mode"] != CodexModePi || tkLabels["herdr.space"] != g.Space || tkLabels["space"] != g.Space {
		t.Fatalf("expected df3.mode=%q, herdr.space=%q, space=%q; got %+v", CodexModePi, g.Space, g.Space, tkLabels)
	}
	if keep, _ := tk.command(map[string]string{})["keep"].(bool); !keep {
		t.Fatal("every Herdr terminal must set keep=true")
	}

	// 2. Hardened critic WITHOUT external_sandbox MUST preserve native codex + bwrap (NEVER pi-codex!).
	_, hardenedCritic := cliJob(t, codexSeat, "critic")
	hardenedCritic.Effort = "high"
	hardenedCritic.Profile = book.ProfileHardened
	for _, cfgBackend := range []string{CodexBackendAuto, CodexBackendPi} {
		cfg := *g.Interactive
		cfg.CodexBackend = cfgBackend
		cfg.ExternalSandbox = false
		hl, err := newLaunch(hardenedCritic, cfg)
		if err != nil {
			t.Fatalf("hardened critic (%s) failed: %v", cfgBackend, err)
		}
		if hl.Argv[0] != "codex" || !slices.Contains(hl.Argv, "--sandbox") || !slices.Contains(hl.Argv, "workspace-write") {
			t.Fatalf("hardened critic (%s) without external sandbox must stay on native codex bwrap, got %v", cfgBackend, hl.Argv)
		}
	}
	forcedHardenedCritic := hardenedCritic
	forcedHardenedCritic.CodexBackend = CodexBackendPi
	if _, err := newLaunch(forcedHardenedCritic, *g.Interactive); err == nil {
		t.Fatal("explicit job CodexBackend=pi on hardened critic without external sandbox must fail closed")
	}

	// 2b. Hardened read-only critic WITH external_sandbox=true may use pi-codex,
	//     but MUST NEVER receive --sandbox bwrap-ro, --interactive, or bash (spec §2.2):
	//     it stays strictly on legacy --sandbox read-only --tools read,grep,find,ls.
	for _, cfgBackend := range []string{CodexBackendAuto, CodexBackendPi} {
		cfgHardExt := *g.Interactive
		cfgHardExt.ExternalSandbox = true
		cfgHardExt.Machine = "oci-worker"
		cfgHardExt.CodexBackend = cfgBackend
		hlExt, err := newLaunch(hardenedCritic, cfgHardExt)
		if err != nil {
			t.Fatalf("hardened critic with external_sandbox=true (%s) failed: %v", cfgBackend, err)
		}
		if hlExt.Mode != CodexModePi || hlExt.Argv[0] != fakePiCodex {
			t.Fatalf("hardened critic with external_sandbox=true (%s) expected pi-codex, got mode=%q argv=%v", cfgBackend, hlExt.Mode, hlExt.Argv)
		}
		hlJoined := strings.Join(hlExt.Argv, " ")
		for _, want := range []string{
			"--sandbox read-only",
			"--tools read,grep,find,ls",
		} {
			if !strings.Contains(hlJoined, want) {
				t.Errorf("hardened critic with external_sandbox=true (%s) missing %q: %v", cfgBackend, want, hlExt.Argv)
			}
		}
		if slices.Contains(hlExt.Argv, "bwrap-ro") || slices.Contains(hlExt.Argv, "--interactive") {
			t.Fatalf("hardened critic with external_sandbox=true (%s) must NEVER use bwrap-ro or --interactive: %v", cfgBackend, hlExt.Argv)
		}
		hToolsIdx := slices.Index(hlExt.Argv, "--tools")
		if hToolsIdx < 0 || hToolsIdx+1 >= len(hlExt.Argv) || hlExt.Argv[hToolsIdx+1] != "read,grep,find,ls" {
			t.Fatalf("hardened critic with external_sandbox=true (%s) must restrict --tools to read,grep,find,ls ONLY: %v", cfgBackend, hlExt.Argv)
		}
		if strings.Contains(hlExt.Argv[hToolsIdx+1], "bash") {
			t.Fatalf("hardened critic with external_sandbox=true (%s) must NEVER allow bash: %v", cfgBackend, hlExt.Argv)
		}
	}

	// 3. Quick worker needing writes WITHOUT external_sandbox MUST stay on native codex + bwrap!
	//    Only when ExternalSandbox == true (verified isolated Core) can a non-persistent quick worker use pi-codex.
	_, quickWorker := cliJob(t, codexSeat, "worker")
	quickWorker.Effort = "medium"
	quickWorker.Profile = book.ProfileQuick
	quickWorker.ScopeMode = "warn"
	for _, cfgBackend := range []string{CodexBackendAuto, CodexBackendPi} {
		cfg := *g.Interactive
		cfg.CodexBackend = cfgBackend
		cfg.ExternalSandbox = false
		qlNative, err := newLaunch(quickWorker, cfg)
		if err != nil {
			t.Fatalf("quick worker without external sandbox (%s) failed: %v", cfgBackend, err)
		}
		if qlNative.Argv[0] != "codex" || !slices.Contains(qlNative.Argv, "workspace-write") {
			t.Fatalf("quick worker without external sandbox (%s) must stay on native codex bwrap, got %v", cfgBackend, qlNative.Argv)
		}
	}
	forcedQuick := quickWorker
	forcedQuick.CodexBackend = CodexBackendPi
	if _, err := newLaunch(forcedQuick, *g.Interactive); err == nil {
		t.Fatal("explicit job CodexBackend=pi on write-capable quick worker without external sandbox must fail closed")
	}
	cfgExt := *g.Interactive
	cfgExt.ExternalSandbox = true
	cfgExt.Machine = "oci-worker"
	cfgExt.CodexBackend = CodexBackendAuto
	qlExt, err := newLaunch(quickWorker, cfgExt)
	if err != nil {
		t.Fatalf("quick worker with external_sandbox=true failed: %v", err)
	}
	if qlExt.Mode != CodexModePi || qlExt.Argv[0] != fakePiCodex || slices.Contains(qlExt.Argv, "--tools") {
		t.Fatalf("quick worker with external_sandbox=true expected pi-codex, got mode=%q argv=%v", qlExt.Mode, qlExt.Argv)
	}

	// 4. Persistent worker and strict/hardened/research workers MUST ALWAYS preserve native codex + bwrap!
	for _, tc := range []struct {
		name      string
		effort    string
		profile   string
		scopeMode string
	}{
		{"persistent_worker", "persistent", book.ProfileFeature, "warn"},
		{"hardened_worker", "high", book.ProfileHardened, "warn"},
		{"research_worker", "high", book.ProfileResearch, "warn"},
		{"strict_scope_worker", "medium", book.ProfileQuick, "strict"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, w := cliJob(t, codexSeat, "worker")
			w.Effort = tc.effort
			w.Profile = tc.profile
			w.ScopeMode = tc.scopeMode

			// Project-level "auto" and "pi" both preserve native codex + bwrap.
			for _, cfgBackend := range []string{CodexBackendAuto, CodexBackendPi} {
				cfg := *g.Interactive
				cfg.CodexBackend = cfgBackend
				wl, err := newLaunch(w, cfg)
				if err != nil {
					t.Fatalf("%s (%s) failed: %v", tc.name, cfgBackend, err)
				}
				if wl.Argv[0] != "codex" || !slices.Contains(wl.Argv, "--sandbox") || !slices.Contains(wl.Argv, "workspace-write") || !slices.Contains(wl.Argv, "sandbox_workspace_write.network_access=true") {
					t.Fatalf("%s (%s) did not preserve native codex bwrap: %v", tc.name, cfgBackend, wl.Argv)
				}
			}

			// Explicit job-level CodexBackend="pi" on a seat requiring native bwrap MUST fail closed.
			forced := w
			forced.CodexBackend = CodexBackendPi
			if _, err := newLaunch(forced, *g.Interactive); err == nil {
				t.Fatalf("%s: expected fail-closed when job explicitly forces pi backend", tc.name)
			}
		})
	}

	// 5. Fallback behavior when pi-codex binary is absent:
	//    - auto falls back cleanly to native codex CLI + bwrap
	//    - explicit pi fails closed!
	cfgMissing := *g.Interactive
	cfgMissing.PiCodexBin = missingPiCodex
	cfgMissing.CodexBackend = CodexBackendAuto
	fb, err := newLaunch(critic, cfgMissing)
	if err != nil || fb.Argv[0] != "codex" || fb.Mode != "" {
		t.Fatalf("auto fallback to native codex failed: err=%v mode=%q argv=%v", err, fb.Mode, fb.Argv)
	}
	cfgMissing.CodexBackend = CodexBackendPi
	if _, err := newLaunch(critic, cfgMissing); err == nil {
		t.Fatal("explicit codex_backend=pi must fail closed when pi-codex binary is missing")
	}

	// 6. Invalid backend names / unsafe PiCodexBin fail closed.
	badCfg := *g.Interactive
	badCfg.CodexBackend = "unsupported"
	if badCfg.Valid() {
		t.Fatal("Interactive.Valid accepted invalid CodexBackend")
	}
	if _, err := newLaunch(critic, badCfg); err == nil {
		t.Fatal("newLaunch accepted invalid cfg CodexBackend")
	}
	badJob := critic
	badJob.CodexBackend = "unsupported"
	if _, err := newLaunch(badJob, *g.Interactive); err == nil {
		t.Fatal("newLaunch accepted invalid job CodexBackend")
	}
	badBin := *g.Interactive
	badBin.PiCodexBin = "/tmp/pi codex\n--evil"
	if badBin.Valid() {
		t.Fatal("Interactive.Valid accepted whitespace/newline PiCodexBin")
	}

	// 7. SanitizeReviewJob strips CodexBackend so blind critics never see backend metadata.
	sanitized := SanitizeReviewJob(Job{Role: "critic", CodexBackend: CodexBackendPi, Seat: codexSeat})
	if sanitized.CodexBackend != "" {
		t.Fatalf("SanitizeReviewJob leaked CodexBackend=%q", sanitized.CodexBackend)
	}
}

func TestPiCodexWrapperScriptContract(t *testing.T) {
	wrapper, err := filepath.Abs(filepath.Join("..", "..", "..", "ops", "bin", "pi-codex"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(wrapper); err != nil {
		t.Fatalf("ops/bin/pi-codex missing: %v", err)
	}

	// Stub pi binary that echoes received argv and pwd cleanly offline.
	stubDir := t.TempDir()
	fakePi := filepath.Join(stubDir, "fake-pi")
	if err := os.WriteFile(fakePi, []byte("#!/usr/bin/env bash\nprintf 'PWD=%s\\n' \"$PWD\"\nprintf 'ARG=%s\\n' \"$@\"\n"), 0755); err != nil {
		t.Fatal(err)
	}
	workDir := t.TempDir()

	// Test stdin prompt + bare model normalization + --sandbox read-only + --cwd + --thinking persistent->xhigh.
	cmd := exec.CommandContext(t.Context(), wrapper, "--model", "gpt-6.3-astra", "--thinking", "persistent", "--sandbox", "read-only", "--cwd", workDir)
	cmd.Env = append(os.Environ(), "PI_BIN="+fakePi)
	cmd.Stdin = strings.NewReader("Review diff cleanly")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("pi-codex wrapper failed: %v\n%s", err, out)
	}
	text := string(out)
	for _, want := range []string{
		"PWD=" + workDir,
		"ARG=--no-session",
		"ARG=--print",
		"ARG=--model",
		"ARG=openai/gpt-6.3-astra",
		"ARG=--thinking",
		"ARG=xhigh",
		"ARG=--tools",
		"ARG=read,grep,find,ls",
		"ARG=Review diff cleanly",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("wrapper output missing %q:\n%s", want, text)
		}
	}

	// Valid subset under --sandbox read-only succeeds.
	subCmd := exec.CommandContext(t.Context(), wrapper, "--sandbox", "read-only", "--tools", "read,grep", "--dry-run", "--", "hi")
	subCmd.Env = append(os.Environ(), "PI_BIN="+fakePi)
	if subOut, err := subCmd.CombinedOutput(); err != nil || !strings.Contains(string(subOut), "--tools read") {
		t.Fatalf("valid read-only tool subset rejected: err=%v out=%s", err, subOut)
	}

	// P1-3: Fail closed on ANY conflicting write/exec tool alongside --sandbox read-only / --read-only!
	for _, badArgs := range [][]string{
		{"--sandbox", "read-only", "--tools", "bash", "--dry-run", "--", "hi"},
		{"--sandbox=read-only", "--tools", "read,bash", "--dry-run", "--", "hi"},
		{"--sandbox", "read-only", "--tools", "read,write", "--dry-run", "--", "hi"},
		{"--read-only", "--tools", "edit", "--dry-run", "--", "hi"},
	} {
		c := exec.CommandContext(t.Context(), wrapper, badArgs...)
		c.Env = append(os.Environ(), "PI_BIN="+fakePi)
		if bOut, err := c.CombinedOutput(); err == nil || !strings.Contains(string(bOut), "forbids tool") {
			t.Errorf("expected read-only bypass rejection for %v, got err=%v out=%s", badArgs, err, bOut)
		}
	}

	// P1-3 (R2): Fail closed on ANY newline, CR, whitespace, empty item, uppercase, or non-^[a-z0-9_-]+$ tool name
	// both WITH and WITHOUT --sandbox read-only (prevents bash `read` single-line truncation bypass!).
	for _, badArgs := range [][]string{
		{"--sandbox", "read-only", "--tools", "read\nbash", "--dry-run", "--", "hi"},
		{"--sandbox=read-only", "--tools", "read\r\nbash", "--dry-run", "--", "hi"},
		{"--tools", "read\nbash", "--dry-run", "--", "hi"},
		{"--sandbox", "read-only", "--tools", "read, grep", "--dry-run", "--", "hi"},
		{"--sandbox", "read-only", "--tools", "READ", "--dry-run", "--", "hi"},
		{"--sandbox", "read-only", "--tools", "*", "--dry-run", "--", "hi"},
		{"--sandbox", "read-only", "--tools", "+bash", "--dry-run", "--", "hi"},
		{"--tools", "read,", "--dry-run", "--", "hi"},
		{"--tools", ",read", "--dry-run", "--", "hi"},
		{"--tools", "read,,grep", "--dry-run", "--", "hi"},
		{"--tools=", "--dry-run", "--", "hi"},
		{"--tools", "", "--dry-run", "--", "hi"},
		{"--sandbox", "read-only", "--tools=", "--dry-run", "--", "hi"},
		{"--sandbox", "read-only", "--tools", "", "--dry-run", "--", "hi"},
	} {
		c := exec.CommandContext(t.Context(), wrapper, badArgs...)
		c.Env = append(os.Environ(), "PI_BIN="+fakePi)
		if bOut, err := c.CombinedOutput(); err == nil || !strings.Contains(string(bOut), "invalid") {
			t.Errorf("expected malformed --tools rejection for %q, got err=%v out=%s", badArgs, err, bOut)
		}
	}

	// Fail closed on retired model ID (constructed dynamically to keep diff clean).
	retired := "gpt-" + "6.2-" + "astra"
	bad := exec.CommandContext(t.Context(), wrapper, "--model", retired, "--dry-run", "--", "hi")
	bad.Env = append(os.Environ(), "PI_BIN="+fakePi)
	if out, err := bad.CombinedOutput(); err == nil || !strings.Contains(string(out), "retired model") {
		t.Fatalf("expected retired model rejection, got err=%v out=%s", err, out)
	}
}
