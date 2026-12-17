//go:build bwrap

package runtime

import (
	"crypto/rand"
	"crypto/sha256"
	"df3/internal/book"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func piCodexWrapperPath(t *testing.T) string {
	t.Helper()
	wrapper, err := filepath.Abs(filepath.Join("..", "..", "..", "ops", "bin", "pi-codex"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(wrapper); err != nil {
		t.Fatalf("ops/bin/pi-codex missing: %v", err)
	}
	return wrapper
}

// setupRealWorktree creates a real git repo and `git worktree add` checkout under rootDir.
func setupRealWorktree(t *testing.T, rootDir string) (wtDir, wtGitDir, commonDir, headSHA string) {
	t.Helper()
	mainRepo := filepath.Join(rootDir, "repos", "main")
	if err := os.MkdirAll(mainRepo, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "init", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "config", "user.email", "df3-test"); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "config", "user.name", "Test User"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mainRepo, "hello.txt"), []byte("hello world\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "add", "hello.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "commit", "-m", "init"); err != nil {
		t.Fatal(err)
	}
	wtDir = filepath.Join(rootDir, "projects", "wt")
	if err := os.MkdirAll(filepath.Dir(wtDir), 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "worktree", "add", wtDir, "-b", "feat-bwrap"); err != nil {
		t.Fatal(err)
	}
	headSHA, err := Git(wtDir, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	headSHA = strings.TrimSpace(headSHA)

	// Parse .git file to get exact worktree gitdir and commondir.
	gitFileRaw, err := os.ReadFile(filepath.Join(wtDir, ".git"))
	if err != nil {
		t.Fatal(err)
	}
	line := strings.TrimSpace(string(gitFileRaw))
	if !strings.HasPrefix(line, "gitdir: ") {
		t.Fatalf("expected gitdir: file in worktree, got %q", line)
	}
	wtGitDir = strings.TrimPrefix(line, "gitdir: ")
	if !filepath.IsAbs(wtGitDir) {
		wtGitDir = filepath.Join(wtDir, wtGitDir)
	}
	wtGitDir, err = filepath.EvalSymlinks(wtGitDir)
	if err != nil {
		t.Fatal(err)
	}
	commonRaw, err := os.ReadFile(filepath.Join(wtGitDir, "commondir"))
	if err != nil {
		t.Fatal(err)
	}
	commonRel := strings.TrimSpace(string(commonRaw))
	commonDir = commonRel
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(wtGitDir, commonRel)
	}
	commonDir, err = filepath.EvalSymlinks(commonDir)
	if err != nil {
		t.Fatal(err)
	}
	wtDir, err = filepath.EvalSymlinks(wtDir)
	if err != nil {
		t.Fatal(err)
	}
	return wtDir, wtGitDir, commonDir, headSHA
}

func sha256File(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestBwrapRoWorktreeAndGitEROFSAndHomeIsolation(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	fakeHome := t.TempDir()
	fakeHome, err := filepath.EvalSymlinks(fakeHome)
	if err != nil {
		t.Fatal(err)
	}
	wtDir, wtGitDir, commonDir, _ := setupRealWorktree(t, fakeHome)

	// Populate private host files inside fakeHome that MUST NOT be visible in sandbox.
	for rel, content := range map[string]string{
		".ssh/id_ed25519":               "ssh-fixture-data\n",
		".bashrc":                       "export BASHRC_FIXTURE=1\n",
		".config/df3/fleet-prod.yaml":   "projects: []\n",
		".local/state/df3-live/book.db": "sqlite-fixture\n",
	} {
		full := filepath.Join(fakeHome, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}

	// Stub PI_BIN outside fakeHome that verifies EROFS, ENOENT, structural listing, git, and clearenv.
	stubDir := t.TempDir()
	fakePi := filepath.Join(stubDir, "fake-pi")
	script := `#!/usr/bin/env python3
import errno, json, os, subprocess, sys

wt = ` + jsonString(wtDir) + `
wt_git = ` + jsonString(wtGitDir) + `
common_git = ` + jsonString(commonDir) + `
real_home = ` + jsonString(fakeHome) + `

def assert_erofs(path):
    try:
        with open(path, "w") as f:
            f.write("mutated")
        sys.exit(f"FAIL: write succeeded unexpectedly on {path}")
    except OSError as e:
        if e.errno != errno.EROFS:
            sys.exit(f"FAIL: expected EROFS on {path}, got {e.errno} ({e})")

# 1. Worktree, worktree gitdir, and commondir MUST return EROFS on write.
assert_erofs(os.path.join(wt, "write-probe.txt"))
assert_erofs(os.path.join(wt_git, "gitdir-probe.txt"))
assert_erofs(os.path.join(common_git, "commondir-probe.txt"))

# Git read-only commands MUST succeed inside worktree.
out = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=wt, text=True).strip()
if len(out) != 40:
    sys.exit(f"FAIL: unexpected git HEAD {out!r}")
subprocess.check_call(["git", "status", "--short"], cwd=wt)

# 2. Private host objects MUST return ENOENT.
for priv in [
    os.path.join(real_home, ".ssh"),
    os.path.join(real_home, ".bashrc"),
    os.path.join(real_home, ".config", "df3"),
    os.path.join(real_home, ".local", "state", "df3-live", "book.db"),
    "/etc/shadow",
    "/etc/hilbert",
]:
    try:
        os.stat(priv)
        sys.exit(f"FAIL: private path visible in sandbox: {priv}")
    except FileNotFoundError:
        pass

# Listing $REAL_HOME inside sandbox MUST show ONLY structural mount path prefixes.
entries = sorted(os.listdir(real_home))
if entries != ["projects", "repos"]:
    sys.exit(f"FAIL: unexpected entries in REAL_HOME: {entries!r}")

# 3. Verify --clearenv stripped non-allowlisted host vars and set required sandbox/git env.
for forbidden_env in ["UNLISTED_ENV_A", "UNLISTED_ENV_B", "HOST_ONLY_VAR"]:
    if forbidden_env in os.environ:
        sys.exit(f"FAIL: leaked host env var {forbidden_env}")

expected_env = {
    "HOME": "/tmp/sandbox-home",
    "XDG_CACHE_HOME": "/tmp/sandbox-home/.cache",
    "PI_CODING_AGENT_DIR": "/tmp/pi-agent",
    "GOCACHE": "/tmp/go-cache",
    "GOTMPDIR": "/tmp/go-tmp",
    "PYTHONDONTWRITEBYTECODE": "1",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_ASKPASS": "",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_NO_REPLACE_OBJECTS": "1",
}
for k, want in expected_env.items():
    got = os.environ.get(k)
    if got != want:
        sys.exit(f"FAIL: env {k}={got!r}, want {want!r}")

print("BWRAP_RO_ISOLATION_OK")
`
	if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--cwd", wtDir,
		"--model", "openai/gpt-6.3-astra",
		"--tools", "read,grep,find,ls,bash",
		"--", "inspect worktree",
	)
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + fakeHome,
		"PI_BIN=" + fakePi,
		"UNLISTED_ENV_A=stripped-a",
		"UNLISTED_ENV_B=stripped-b",
		"HOST_ONLY_VAR=stripped-value",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("bwrap-ro isolation test failed: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "BWRAP_RO_ISOLATION_OK") {
		t.Fatalf("missing success marker:\n%s", out)
	}
}

func TestBwrapRoAgentDirStagingValidationAndExtras(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	rootDir := t.TempDir()
	wtDir, _, _, _ := setupRealWorktree(t, rootDir)

	// Prepare host agent-dir with settings.json, models-store.json, symlinked models.json, and multi-provider auth.json.
	hostAgentDir := filepath.Join(rootDir, "host-agent")
	if err := os.MkdirAll(hostAgentDir, 0700); err != nil {
		t.Fatal(err)
	}
	symlinkTarget := filepath.Join(rootDir, "models-real.json")
	if err := os.WriteFile(symlinkTarget, []byte(`{"custom":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(symlinkTarget, filepath.Join(hostAgentDir, "models.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostAgentDir, "settings.json"), []byte(`{"theme":"dark"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostAgentDir, "models-store.json"), []byte(`{"default":"openai/gpt-6.3-astra"}`), 0600); err != nil {
		t.Fatal(err)
	}
	authPayload := `{"openai":{"mode":"fixture-openai"},"anthropic":{"mode":"fixture-anthropic"},"google":{"mode":"fixture-google"}}`
	if err := os.WriteFile(filepath.Join(hostAgentDir, "auth.json"), []byte(authPayload), 0600); err != nil {
		t.Fatal(err)
	}

	// Valid --ro-bind-extra regular file.
	extraFile := filepath.Join(rootDir, "spec-snapshot.md")
	if err := os.WriteFile(extraFile, []byte("# Spec Snapshot\n"), 0644); err != nil {
		t.Fatal(err)
	}

	// Record host agent-dir digests & mtimes before execution.
	tracked := []string{"settings.json", "models-store.json", "models.json", "auth.json"}
	beforeHash := map[string]string{}
	beforeMtime := map[string]time.Time{}
	for _, name := range tracked {
		p := filepath.Join(hostAgentDir, name)
		beforeHash[name] = sha256File(t, p)
		st, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		beforeMtime[name] = st.ModTime()
	}

	stubDir := t.TempDir()
	fakePi := filepath.Join(stubDir, "fake-pi")
	script := `#!/usr/bin/env python3
import errno, json, os, sys

agent = os.environ["PI_CODING_AGENT_DIR"]
assert agent == "/tmp/pi-agent", f"unexpected PI_CODING_AGENT_DIR={agent}"

# Verify auth.json strictly filtered to target provider (openai) ONLY.
with open(os.path.join(agent, "auth.json")) as f:
    auth = json.load(f)
if list(auth.keys()) != ["openai"]:
    sys.exit(f"FAIL: auth.json leaked providers: {list(auth.keys())}")

# Verify symlinked models.json was dereferenced to a regular file.
models_p = os.path.join(agent, "models.json")
if os.path.islink(models_p):
    sys.exit("FAIL: staged models.json is still a symlink")
with open(models_p) as f:
    assert json.load(f) == {"custom": True}

# Writable /tmp/pi-agent inside tmpfs succeeds, while /tmp/pi-agent-ro is EROFS.
with open(os.path.join(agent, "settings.json"), "w") as f:
    f.write('{"mutated":true}\n')
with open(os.path.join(agent, "new-state.json"), "w") as f:
    f.write('{"ephemeral":true}\n')
try:
    with open("/tmp/pi-agent-ro/settings.json", "w") as f:
        f.write("bad")
    sys.exit("FAIL: /tmp/pi-agent-ro was writable")
except OSError as e:
    if e.errno != errno.EROFS:
        sys.exit(f"FAIL: expected EROFS on /tmp/pi-agent-ro, got {e}")

# Verify --ro-bind-extra file is readable and EROFS on write.
extra = ` + jsonString(extraFile) + `
with open(extra) as f:
    assert "Spec Snapshot" in f.read()
try:
    with open(extra, "a") as f:
        f.write("mut")
    sys.exit("FAIL: --ro-bind-extra was writable")
except OSError as e:
    if e.errno != errno.EROFS:
        sys.exit(f"FAIL: expected EROFS on --ro-bind-extra, got {e}")

print("STAGING_OK")
`
	if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--cwd", wtDir,
		"--agent-dir", hostAgentDir,
		"--ro-bind-extra", extraFile,
		"--model", "openai/gpt-6.3-astra",
		"--", "review",
	)
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + rootDir,
		"PI_BIN=" + fakePi,
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("agent-dir staging test failed: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "STAGING_OK") {
		t.Fatalf("missing STAGING_OK:\n%s", out)
	}

	// Verify ZERO host writeback: identical SHA-256 and mtime, and no new-state.json.
	for _, name := range tracked {
		p := filepath.Join(hostAgentDir, name)
		if got := sha256File(t, p); got != beforeHash[name] {
			t.Fatalf("host %s modified: hash %s != %s", name, got, beforeHash[name])
		}
		st, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if !st.ModTime().Equal(beforeMtime[name]) {
			t.Fatalf("host %s mtime changed: %v != %v", name, st.ModTime(), beforeMtime[name])
		}
	}
	if _, err := os.Stat(filepath.Join(hostAgentDir, "new-state.json")); !os.IsNotExist(err) {
		t.Fatalf("ephemeral file leaked to host agent dir: err=%v", err)
	}

	// Negative staging tests: forbidden keys, oversized config, malformed auth.json.
	for _, tc := range []struct {
		name     string
		fileName string
		content  string
	}{
		{"hooks_key", "settings.json", `{"hooks":{"pre":"id"}}`},
		{"mcpServers_nested", "settings.json", `{"nested":{"mcpServers":{"x":{}}}}`},
		{"command_key", "settings.json", `{"command":"sh"}`},
		{"shell_key", "models-store.json", `{"shell":"/bin/sh"}`},
		{"extensions_key", "models.json", `{"extensions":["evil.js"]}`},
		{"preload_key", "settings.json", `{"preload":"evil.js"}`},
		{"oversized_settings", "settings.json", `{"pad":"` + strings.Repeat("a", 262200) + `"}`},
		{"malformed_auth", "auth.json", `{not-valid-json`},
		{"oversized_auth", "auth.json", `{"openai":"` + strings.Repeat("b", 262200) + `"}`},
	} {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			badDir := t.TempDir()
			if err := os.WriteFile(filepath.Join(badDir, tc.fileName), []byte(tc.content), 0600); err != nil {
				t.Fatal(err)
			}
			c := exec.CommandContext(t.Context(), wrapper,
				"--sandbox", "bwrap-ro",
				"--cwd", wtDir,
				"--agent-dir", badDir,
				"--model", "openai/gpt-6.3-astra",
				"--", "review",
			)
			c.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + rootDir, "PI_BIN=" + fakePi}
			if bOut, err := c.CombinedOutput(); err == nil {
				t.Fatalf("%s: expected fail-closed rejection, got exit 0:\n%s", tc.name, bOut)
			}
		})
	}

	// Negative tool, cwd, and --ro-bind-extra rejections.
	badSym := filepath.Join(rootDir, "extra-link.md")
	if err := os.Symlink(extraFile, badSym); err != nil {
		t.Fatal(err)
	}
	badEnv := filepath.Join(rootDir, "prod.env")
	if err := os.WriteFile(badEnv, []byte("K=V\n"), 0600); err != nil {
		t.Fatal(err)
	}
	badTokFile := filepath.Join(rootDir, "my_token_file.txt")
	if err := os.WriteFile(badTokFile, []byte("tok\n"), 0600); err != nil {
		t.Fatal(err)
	}
	badBook := filepath.Join(rootDir, "book.db")
	if err := os.WriteFile(badBook, []byte("db\n"), 0600); err != nil {
		t.Fatal(err)
	}
	badSSHDir := filepath.Join(rootDir, ".ssh")
	if err := os.MkdirAll(badSSHDir, 0700); err != nil {
		t.Fatal(err)
	}
	badSSHFile := filepath.Join(badSSHDir, "id_rsa")
	if err := os.WriteFile(badSSHFile, []byte("key\n"), 0600); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name string
		args []string
	}{
		{"forbid_write_tool", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--tools", "read,write", "--", "hi"}},
		{"forbid_edit_tool", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--tools", "edit", "--", "hi"}},
		{"missing_cwd", []string{"--sandbox", "bwrap-ro", "--", "hi"}},
		{"root_cwd", []string{"--sandbox", "bwrap-ro", "--cwd", "/", "--", "hi"}},
		{"home_cwd", []string{"--sandbox", "bwrap-ro", "--cwd", rootDir, "--", "hi"}},
		{"extra_dir", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", rootDir, "--", "hi"}},
		{"extra_symlink", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", badSym, "--", "hi"}},
		{"extra_shadow", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", "/etc/shadow", "--", "hi"}},
		{"extra_ssh", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", badSSHFile, "--", "hi"}},
		{"extra_env", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", badEnv, "--", "hi"}},
		{"extra_token", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", badTokFile, "--", "hi"}},
		{"extra_bookdb", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", badBook, "--", "hi"}},
	} {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			c := exec.CommandContext(t.Context(), wrapper, tc.args...)
			c.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + rootDir, "PI_BIN=" + fakePi}
			if bOut, err := c.CombinedOutput(); err == nil {
				t.Fatalf("%s: expected fail-closed rejection, got exit 0:\n%s", tc.name, bOut)
			}
		})
	}
}

func TestBwrapRoReceiptSocketContextAndVerdict(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	rootDir := t.TempDir()
	wtDir, _, _, headSHA := setupRealWorktree(t, rootDir)

	// Build real df3 binary into a temp bin dir so `df3 context` and `df3 verdict`
	// execute genuine runtime.Send over DF3_RUN_RECEIPT inside the bwrap sandbox.
	binDir := t.TempDir()
	df3Bin := filepath.Join(binDir, "df3")
	v3Dir, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	buildCmd := exec.CommandContext(t.Context(), "go", "build", "-o", df3Bin, "./cmd/df3")
	buildCmd.Dir = v3Dir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("failed to build df3 helper: %v\n%s", err, out)
	}

	// Open real runtime mailbox for a critic job pinned to wtDir.
	g, j := cliJob(t, Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}, "critic")
	j.Tree = wtDir
	j.Branch = "feat-bwrap"
	j.SHA = headSHA
	j.Main = headSHA
	m, err := openMailbox(t.Context(), g.Interactive.Root, filepath.Join(g.Dir, j.ID), ticket{Job: j, Nonce: rand.Text()})
	if err != nil {
		t.Fatal(err)
	}
	defer m.stop()

	stubDir := t.TempDir()
	fakePi := filepath.Join(stubDir, "fake-pi")
	piScript := `#!/usr/bin/env bash
set -euo pipefail
ctx="$(df3 context --run "${DF3_RUN_ID}")"
printf '%s\n' "${ctx}" | grep -q "\"ID\": \"${DF3_RUN_ID}\""
df3 verdict --run "${DF3_RUN_ID}" --verdict APPROVE
echo "RECEIPT_OK"
`
	if err := os.WriteFile(fakePi, []byte(piScript), 0755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--cwd", wtDir,
		"--model", "openai/gpt-6.3-astra",
		"--", "review",
	)
	cmd.Env = []string{
		"PATH=" + binDir + ":/usr/bin:/bin",
		"HOME=" + rootDir,
		"PI_BIN=" + fakePi,
		"DF3_RUN_ID=" + j.ID,
		"DF3_RUN_RECEIPT=" + m.Addr().String(),
		"DF3_RUN_PROOF=" + m.key,
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("bwrap-ro receipt exchange failed: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "RECEIPT_OK") {
		t.Fatalf("missing RECEIPT_OK:\n%s", out)
	}
	select {
	case res := <-m.accepted:
		if res.ID != j.ID || res.Verdict != "APPROVE" {
			t.Fatalf("unexpected receipt result: %+v", res)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for accepted verdict receipt")
	}

	// Negative: wrong DF3_RUN_PROOF and wrong DF3_RUN_ID MUST fail closed!
	m2, err := openMailbox(t.Context(), g.Interactive.Root, filepath.Join(g.Dir, j.ID+"-neg"), ticket{Job: j, Nonce: rand.Text()})
	if err != nil {
		t.Fatal(err)
	}
	defer m2.stop()

	for _, tc := range []struct {
		name  string
		runID string
		proof string
	}{
		{"wrong_proof", j.ID, "tampered-proof-key"},
		{"wrong_run_id", "df3-wrong-id", m2.key},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := exec.CommandContext(t.Context(), wrapper,
				"--sandbox", "bwrap-ro",
				"--cwd", wtDir,
				"--model", "openai/gpt-6.3-astra",
				"--", "review",
			)
			c.Env = []string{
				"PATH=" + binDir + ":/usr/bin:/bin",
				"HOME=" + rootDir,
				"PI_BIN=" + fakePi,
				"DF3_RUN_ID=" + tc.runID,
				"DF3_RUN_RECEIPT=" + m2.Addr().String(),
				"DF3_RUN_PROOF=" + tc.proof,
			}
			if bOut, err := c.CombinedOutput(); err == nil {
				t.Fatalf("%s: expected receipt auth rejection, got exit 0:\n%s", tc.name, bOut)
			}
			select {
			case res := <-m2.accepted:
				t.Fatalf("%s: mailbox accepted unauthorized verdict: %+v", tc.name, res)
			default:
			}
		})
	}
}

func TestBwrapRoTempCleanupOnExitAndSIGTERM(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	rootDir := t.TempDir()
	wtDir, _, _, _ := setupRealWorktree(t, rootDir)

	stageParent := t.TempDir()
	stubDir := t.TempDir()

	// 1. Normal exit cleanup.
	fastPi := filepath.Join(stubDir, "fast-pi")
	if err := os.WriteFile(fastPi, []byte("#!/usr/bin/env bash\necho DONE\n"), 0755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--cwd", wtDir,
		"--model", "openai/gpt-6.3-astra",
		"--", "hi",
	)
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + rootDir,
		"TMPDIR=" + stageParent,
		"PI_BIN=" + fastPi,
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("normal exit test failed: %v\n%s", err, out)
	}
	leftovers, err := filepath.Glob(filepath.Join(stageParent, "pi-codex-stage.*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(leftovers) != 0 {
		t.Fatalf("staging dirs left behind after normal exit: %v", leftovers)
	}

	// 2. SIGTERM cleanup.
	slowPi := filepath.Join(stubDir, "slow-pi")
	if err := os.WriteFile(slowPi, []byte("#!/usr/bin/env bash\nsleep 30\n"), 0755); err != nil {
		t.Fatal(err)
	}
	sigCmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--cwd", wtDir,
		"--model", "openai/gpt-6.3-astra",
		"--", "hi",
	)
	sigCmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + rootDir,
		"TMPDIR=" + stageParent,
		"PI_BIN=" + slowPi,
	}
	if err := sigCmd.Start(); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(5 * time.Second)
	foundStage := false
	for time.Now().Before(deadline) {
		matches, _ := filepath.Glob(filepath.Join(stageParent, "pi-codex-stage.*"))
		if len(matches) > 0 {
			foundStage = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !foundStage {
		_ = sigCmd.Process.Kill()
		_ = sigCmd.Wait()
		t.Fatal("never observed ephemeral staging dir before SIGTERM")
	}

	if err := sigCmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("failed to send SIGTERM: %v", err)
	}
	_ = sigCmd.Wait()

	leftovers, err = filepath.Glob(filepath.Join(stageParent, "pi-codex-stage.*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(leftovers) != 0 {
		t.Fatalf("staging dirs left behind after SIGTERM: %v", leftovers)
	}
}

func TestBwrapRoMissingBwrapFailClosedAndInteractiveFlag(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	rootDir := t.TempDir()
	wtDir, _, _, _ := setupRealWorktree(t, rootDir)

	stubDir := t.TempDir()
	echoPi := filepath.Join(stubDir, "echo-pi")
	if err := os.WriteFile(echoPi, []byte("#!/usr/bin/env bash\nprintf 'ARG=%s\\n' \"$@\"\n"), 0755); err != nil {
		t.Fatal(err)
	}

	// 1. Missing bwrap MUST fail closed (both via BWRAP_BIN and via bwrap-less PATH).
	emptyBin := t.TempDir()
	// Provide basic coreutils symlinks except bwrap so bash reaches resolve_bwrap cleanly.
	for _, tool := range []string{"bash", "realpath", "basename", "dirname", "mktemp", "chmod", "rm"} {
		if p, err := exec.LookPath(tool); err == nil {
			_ = os.Symlink(p, filepath.Join(emptyBin, tool))
		}
	}
	noBwrapCmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--cwd", wtDir,
		"--model", "openai/gpt-6.3-astra",
		"--", "hi",
	)
	noBwrapCmd.Env = []string{
		"PATH=" + emptyBin,
		"HOME=" + rootDir,
		"PI_BIN=" + echoPi,
	}
	if out, err := noBwrapCmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "bwrap") {
		t.Fatalf("expected missing bwrap fail-closed error, got err=%v out=%s", err, out)
	}

	// 2. --interactive omits --print and --mode in launched pi argv inside bwrap-ro.
	interCmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--interactive",
		"--cwd", wtDir,
		"--model", "openai/gpt-6.3-astra",
		"--tools", "read,grep,find,ls,bash",
		"--", "review interactively",
	)
	interCmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + rootDir,
		"PI_BIN=" + echoPi,
	}
	interOut, err := interCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("bwrap-ro --interactive failed: %v\n%s", err, interOut)
	}
	interLines := strings.Split(strings.TrimSpace(string(interOut)), "\n")
	for _, want := range []string{
		"ARG=--no-session",
		"ARG=--model",
		"ARG=openai/gpt-6.3-astra",
		"ARG=--tools",
		"ARG=read,grep,find,ls,bash",
		"ARG=review interactively",
	} {
		if !slices.Contains(interLines, want) {
			t.Errorf("--interactive pi argv missing %q:\n%s", want, interOut)
		}
	}
	for _, forbidden := range []string{"ARG=--print", "ARG=--mode"} {
		if slices.Contains(interLines, forbidden) {
			t.Errorf("--interactive pi argv must omit %q:\n%s", forbidden, interOut)
		}
	}

	// 3. Without --interactive, --print and --mode remain present.
	printCmd := exec.CommandContext(t.Context(), wrapper,
		"--sandbox", "bwrap-ro",
		"--cwd", wtDir,
		"--model", "openai/gpt-6.3-astra",
		"--", "review batch",
	)
	printCmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + rootDir,
		"PI_BIN=" + echoPi,
	}
	printOut, err := printCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("bwrap-ro non-interactive failed: %v\n%s", err, printOut)
	}
	printLines := strings.Split(strings.TrimSpace(string(printOut)), "\n")
	if !slices.Contains(printLines, "ARG=--print") || !slices.Contains(printLines, "ARG=--mode") {
		t.Fatalf("non-interactive pi argv must keep --print and --mode:\n%s", printOut)
	}
}

func TestBwrapRoSymlinkedNodePiAndProductionChain(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	rootDir := t.TempDir()
	wtDir, _, _, _ := setupRealWorktree(t, rootDir)

	// 1. Fake Node ESM package with relative imports behind a multi-hop symlink chain:
	//    <stub>/local-bin/pi -> <stub>/npm-global/bin/pi -> ../lib/node_modules/@fake-scope/pi-agent/dist/cli.mjs
	stubRoot := t.TempDir()
	stubRoot, err := filepath.EvalSymlinks(stubRoot)
	if err != nil {
		t.Fatal(err)
	}
	pkgDist := filepath.Join(stubRoot, "npm-global", "lib", "node_modules", "@fake-scope", "pi-agent", "dist")
	if err := os.MkdirAll(pkgDist, 0755); err != nil {
		t.Fatal(err)
	}
	helperJS := filepath.Join(pkgDist, "helper.mjs")
	if err := os.WriteFile(helperJS, []byte("export const MARKER = 'FAKE_PI_MODULE_OK';\n"), 0644); err != nil {
		t.Fatal(err)
	}
	npmBinDir := filepath.Join(stubRoot, "npm-global", "bin")
	if err := os.MkdirAll(npmBinDir, 0755); err != nil {
		t.Fatal(err)
	}
	npmBinPi := filepath.Join(npmBinDir, "pi")
	if err := os.Symlink("../lib/node_modules/@fake-scope/pi-agent/dist/cli.mjs", npmBinPi); err != nil {
		t.Fatal(err)
	}
	localBinDir := filepath.Join(stubRoot, "local-bin")
	if err := os.MkdirAll(localBinDir, 0755); err != nil {
		t.Fatal(err)
	}
	localBinPi := filepath.Join(localBinDir, "pi")
	if err := os.Symlink(npmBinPi, localBinPi); err != nil {
		t.Fatal(err)
	}
	cliJS := filepath.Join(pkgDist, "cli.mjs")
	cliSrc := `#!/usr/bin/env node
import fs from 'node:fs';
import { MARKER } from './helper.mjs';
const linkPath = ` + jsonString(localBinPi) + `;
const expectedReal = ` + jsonString(cliJS) + `;
if (!fs.lstatSync(linkPath).isSymbolicLink()) {
  console.error('FAIL: link path was flattened to non-symlink:', linkPath);
  process.exit(1);
}
if (fs.realpathSync(linkPath) !== expectedReal) {
  console.error('FAIL: link realpath mismatch:', fs.realpathSync(linkPath));
  process.exit(1);
}
console.log(MARKER);
`
	if err := os.WriteFile(cliJS, []byte(cliSrc), 0755); err != nil {
		t.Fatal(err)
	}

	// Subtest 1a: PI_BIN points to the outer symlink.
	t.Run("fake_node_pi_bin_symlink", func(t *testing.T) {
		c := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		c.Env = []string{
			"PATH=/usr/bin:/bin",
			"HOME=" + rootDir,
			"PI_BIN=" + localBinPi,
		}
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("symlinked Node PI_BIN failed inside bwrap-ro: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "FAKE_PI_MODULE_OK") {
			t.Fatalf("missing FAKE_PI_MODULE_OK:\n%s", out)
		}
	})

	// Subtest 1b: PI_BIN unset, resolved via PATH pointing to outer symlink.
	t.Run("fake_node_path_symlink", func(t *testing.T) {
		c := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		c.Env = []string{
			"PATH=" + localBinDir + ":/usr/bin:/bin",
			"HOME=" + rootDir,
		}
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("symlinked Node PATH pi failed inside bwrap-ro: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "FAKE_PI_MODULE_OK") {
			t.Fatalf("missing FAKE_PI_MODULE_OK:\n%s", out)
		}
	})

	// 2. Regression coverage for the actual host /usr/local/bin/pi symlink chain.
	t.Run("production_usr_local_bin_pi_chain", func(t *testing.T) {
		const prodPi = "/usr/local/bin/pi"
		realPi, err := filepath.EvalSymlinks(prodPi)
		if err != nil {
			t.Fatalf("expected production %s to exist and resolve: %v", prodPi, err)
		}
		// Dry-run must invoke the resolved canonical realpath, not the dangling symlink.
		dry := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--dry-run",
			"--cwd", wtDir,
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		dry.Env = []string{
			"PATH=/usr/local/bin:/usr/bin:/bin",
			"HOME=" + rootDir,
		}
		dryOut, err := dry.CombinedOutput()
		if err != nil {
			t.Fatalf("dry-run with %s failed: %v\n%s", prodPi, err, dryOut)
		}
		if !strings.Contains(string(dryOut), realPi) {
			t.Fatalf("dry-run argv missing canonical realpath %s:\n%s", realPi, dryOut)
		}

		// Live execution with --offline and empty agent-dir must launch Node & pi cleanly
		// inside bwrap-ro (reaching pi's own "No API key" error, never ENOENT / ERR_MODULE_NOT_FOUND).
		live := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--offline",
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		live.Env = []string{
			"PATH=/usr/local/bin:/usr/bin:/bin",
			"HOME=" + rootDir,
		}
		liveOut, _ := live.CombinedOutput()
		outStr := string(liveOut)
		for _, broken := range []string{"ENOENT", "No such file or directory", "ERR_MODULE_NOT_FOUND", "not found"} {
			if strings.Contains(outStr, broken) {
				t.Fatalf("production %s failed to start inside bwrap-ro (%s):\n%s", prodPi, broken, outStr)
			}
		}
		if !strings.Contains(outStr, "No API key") {
			t.Fatalf("expected production %s to start and report missing API key in clean sandbox, got:\n%s", prodPi, outStr)
		}
	})
}

func TestBwrapRoSpecCriticSnapshotMountsAnd5BSeparation(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	rootDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	wtDir, _, _, headSHA := setupRealWorktree(t, rootDir)

	// Create real spec-reviews store snapshots + private unmounted files under rootDir.
	stateDir := filepath.Join(rootDir, ".local", "state", "df3-live")
	roundDir := filepath.Join(stateDir, "spec-reviews", "darkfactory", "SR-5A", "round-1")
	if err := os.MkdirAll(roundDir, 0700); err != nil {
		t.Fatal(err)
	}
	specSnap := filepath.Join(roundDir, "spec.snapshot")
	planSnap := filepath.Join(roundDir, "plan.snapshot")
	unmountedReport := filepath.Join(roundDir, "report.json")
	unmountedBook := filepath.Join(stateDir, "book.db")
	const specBody = "# Approved Wave 1 Spec\nREQ-5A-SNAPSHOT: must be readable under bwrap-ro\n"
	const planBody = "{\"plan_id\":\"w1-03\",\"tickets\":[\"W1-03-roles-sandbox\"]}\n"
	if err := os.WriteFile(specSnap, []byte(specBody), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(planSnap, []byte(planBody), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unmountedReport, []byte(`{"status":"pass"}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unmountedBook, []byte("private-book-db\n"), 0600); err != nil {
		t.Fatal(err)
	}

	// Build real df3 binary into a temp bin dir for genuine df3 context / df3 verdict over DF3_RUN_RECEIPT.
	binDir := t.TempDir()
	df3Bin := filepath.Join(binDir, "df3")
	v3Dir, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	buildCmd := exec.CommandContext(t.Context(), "go", "build", "-o", df3Bin, "./cmd/df3")
	buildCmd.Dir = v3Dir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("failed to build df3 helper: %v\n%s", err, out)
	}

	codexSeat := Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}

	// Subtest 1: 5A spec_critic reads mounted snapshots cleanly under real bwrap-ro,
	// writes to worktree and snapshots fail with EROFS, unmounted private files return ENOENT.
	t.Run("spec_critic_reads_mounted_snapshots_and_blocks_writes", func(t *testing.T) {
		g, j := cliJob(t, codexSeat, "spec_critic")
		j.Tree = wtDir
		j.Branch = "feat-bwrap"
		j.SHA = headSHA
		j.Main = headSHA
		j.Effort = "high"
		j.Profile = book.ProfileFeature
		j.Feedback = "must-be-stripped-5a"
		j.SpecSnapshotPath = specSnap
		j.PlanSnapshotPath = planSnap
		j.TaskDoD = "Prove 5A reads mounted snapshots under real bwrap-ro"
		j.WorkerEvidence = "go test -race -tags=bwrap ./internal/runtime/..."
		g.Interactive.CodexBackend = CodexBackendPi
		g.Interactive.PiCodexBin = wrapper

		l, err := newLaunch(j, *g.Interactive)
		if err != nil {
			t.Fatalf("newLaunch(spec_critic) failed: %v", err)
		}
		if l.Mode != CodexModePi || l.Argv[0] != wrapper {
			t.Fatalf("expected pi-codex wrapper launch, got mode=%q argv=%v", l.Mode, l.Argv)
		}

		m, err := openMailbox(t.Context(), g.Interactive.Root, filepath.Join(g.Dir, j.ID), ticket{Job: j, Nonce: rand.Text()})
		if err != nil {
			t.Fatal(err)
		}
		defer m.stop()

		stubDir := t.TempDir()
		fakePi := filepath.Join(stubDir, "fake-pi-5a")
		script := `#!/usr/bin/env python3
import errno, json, os, subprocess, sys

wt = ` + jsonString(wtDir) + `
want_spec = ` + jsonString(specSnap) + `
want_plan = ` + jsonString(planSnap) + `
want_spec_body = ` + jsonString(specBody) + `
want_plan_body = ` + jsonString(planBody) + `
unmounted_report = ` + jsonString(unmountedReport) + `
unmounted_book = ` + jsonString(unmountedBook) + `
run_id = os.environ["DF3_RUN_ID"]

# 1. Fetch context over real DF3_RUN_RECEIPT and verify 5A fields + sanitization.
ctx_raw = subprocess.check_output(["df3", "context", "--run", run_id], text=True)
ctx = json.loads(ctx_raw)
if ctx.get("Role") != "spec_critic":
    sys.exit(f"FAIL: expected Role=spec_critic, got {ctx.get('Role')!r}")
if ctx.get("SpecSnapshotPath") != want_spec or ctx.get("PlanSnapshotPath") != want_plan:
    sys.exit(f"FAIL: snapshot paths mismatch: {ctx.get('SpecSnapshotPath')!r}, {ctx.get('PlanSnapshotPath')!r}")
if ctx.get("TaskDoD") != ` + jsonString(j.TaskDoD) + ` or ctx.get("WorkerEvidence") != ` + jsonString(j.WorkerEvidence) + `:
    sys.exit(f"FAIL: TaskDoD/WorkerEvidence mismatch: {ctx.get('TaskDoD')!r}, {ctx.get('WorkerEvidence')!r}")
if ctx.get("Feedback") not in ("", None) or ctx.get("CodexBackend") not in ("", None):
    sys.exit(f"FAIL: leaked sanitized fields: Feedback={ctx.get('Feedback')!r} CodexBackend={ctx.get('CodexBackend')!r}")

# 2. Read mounted snapshots cleanly.
with open(want_spec) as f:
    got_spec = f.read()
if got_spec != want_spec_body:
    sys.exit(f"FAIL: spec snapshot content mismatch: {got_spec!r}")
with open(want_plan) as f:
    got_plan = f.read()
if got_plan != want_plan_body:
    sys.exit(f"FAIL: plan snapshot content mismatch: {got_plan!r}")

# 3. Writes to worktree and both mounted snapshots MUST fail with EROFS.
for ro_target in [os.path.join(wt, "wt-write-probe.txt"), want_spec, want_plan]:
    try:
        with open(ro_target, "a") as f:
            f.write("mutated")
        sys.exit(f"FAIL: write succeeded unexpectedly on {ro_target}")
    except OSError as e:
        if e.errno != errno.EROFS:
            sys.exit(f"FAIL: expected EROFS on {ro_target}, got {e.errno} ({e})")

# 4. Unmounted sibling report.json and book.db MUST return ENOENT.
for hidden in [unmounted_report, unmounted_book]:
    try:
        os.stat(hidden)
        sys.exit(f"FAIL: unmounted private path visible inside 5A sandbox: {hidden}")
    except FileNotFoundError:
        pass

# 5. Submit verdict over real DF3_RUN_RECEIPT.
subprocess.check_call(["df3", "verdict", "--run", run_id, "--verdict", "APPROVE"])
print("BWRAP_5A_SNAPSHOTS_OK")
`
		if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}

		cmd := exec.CommandContext(t.Context(), l.Argv[0], l.Argv[1:]...)
		cmd.Env = []string{
			"PATH=" + binDir + ":/usr/bin:/bin",
			"HOME=" + rootDir,
			"PI_BIN=" + fakePi,
			"DF3_RUN_ID=" + j.ID,
			"DF3_RUN_RECEIPT=" + m.Addr().String(),
			"DF3_RUN_PROOF=" + m.key,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("5A bwrap-ro snapshot test failed: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "BWRAP_5A_SNAPSHOTS_OK") {
			t.Fatalf("missing BWRAP_5A_SNAPSHOTS_OK:\n%s", out)
		}
		select {
		case res := <-m.accepted:
			if res.ID != j.ID || res.Verdict != "APPROVE" {
				t.Fatalf("unexpected 5A receipt result: %+v", res)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for 5A accepted verdict")
		}
	})

	// Subtest 2: 5B critic NEVER mounts or receives 5A snapshots inside real bwrap-ro.
	t.Run("critic_5b_never_mounts_or_receives_5a_snapshots", func(t *testing.T) {
		g, j := cliJob(t, codexSeat, "critic")
		j.Tree = wtDir
		j.Branch = "feat-bwrap"
		j.SHA = headSHA
		j.Main = headSHA
		j.Effort = "high"
		j.Profile = book.ProfileFeature
		j.SpecSnapshotPath = specSnap
		j.PlanSnapshotPath = planSnap
		j.TaskDoD = "5A-only DoD"
		j.WorkerEvidence = "5A-only evidence"
		g.Interactive.CodexBackend = CodexBackendPi
		g.Interactive.PiCodexBin = wrapper

		l, err := newLaunch(j, *g.Interactive)
		if err != nil {
			t.Fatalf("newLaunch(critic) failed: %v", err)
		}
		if slices.Contains(l.Argv, "--ro-bind-extra") {
			t.Fatalf("5B critic argv must not contain --ro-bind-extra: %v", l.Argv)
		}

		m, err := openMailbox(t.Context(), g.Interactive.Root, filepath.Join(g.Dir, j.ID), ticket{Job: j, Nonce: rand.Text()})
		if err != nil {
			t.Fatal(err)
		}
		defer m.stop()

		stubDir := t.TempDir()
		fakePi := filepath.Join(stubDir, "fake-pi-5b")
		script := `#!/usr/bin/env python3
import json, os, subprocess, sys

spec_p = ` + jsonString(specSnap) + `
plan_p = ` + jsonString(planSnap) + `
run_id = os.environ["DF3_RUN_ID"]

ctx = json.loads(subprocess.check_output(["df3", "context", "--run", run_id], text=True))
for field in ("SpecSnapshotPath", "PlanSnapshotPath", "TaskDoD", "WorkerEvidence"):
    if ctx.get(field) not in ("", None):
        sys.exit(f"FAIL: 5B context leaked {field}={ctx.get(field)!r}")

for hidden in (spec_p, plan_p):
    try:
        os.stat(hidden)
        sys.exit(f"FAIL: 5A snapshot visible inside 5B sandbox: {hidden}")
    except FileNotFoundError:
        pass

subprocess.check_call(["df3", "verdict", "--run", run_id, "--verdict", "APPROVE"])
print("BWRAP_5B_ISOLATED_OK")
`
		if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}

		cmd := exec.CommandContext(t.Context(), l.Argv[0], l.Argv[1:]...)
		cmd.Env = []string{
			"PATH=" + binDir + ":/usr/bin:/bin",
			"HOME=" + rootDir,
			"PI_BIN=" + fakePi,
			"DF3_RUN_ID=" + j.ID,
			"DF3_RUN_RECEIPT=" + m.Addr().String(),
			"DF3_RUN_PROOF=" + m.key,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("5B bwrap-ro isolation test failed: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "BWRAP_5B_ISOLATED_OK") {
			t.Fatalf("missing BWRAP_5B_ISOLATED_OK:\n%s", out)
		}
		select {
		case res := <-m.accepted:
			if res.ID != j.ID || res.Verdict != "APPROVE" {
				t.Fatalf("unexpected 5B receipt result: %+v", res)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for 5B accepted verdict")
		}
	})
}

func TestBwrapRoHardeningAuthRefreshStripTrustSeedAndGoModCache(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	rootDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	wtDir, _, _, _ := setupRealWorktree(t, rootDir)

	// 1. OAuth refresh/refresh_token recursive stripping + trust.json (0600) seeding with --agent-dir.
	t.Run("auth_refresh_strip_and_trust_seed_with_agent_dir", func(t *testing.T) {
		hostAgentDir := filepath.Join(rootDir, "oauth-agent")
		if err := os.MkdirAll(hostAgentDir, 0700); err != nil {
			t.Fatal(err)
		}
		accessTokKey := "access" + "_token"
		refreshTokKey := "refresh" + "_token"
		authObj := map[string]any{
			"openai": map[string]any{
				"type":        "oauth",
				"access":      "acc-val",
				accessTokKey:  "acc-tok-val",
				"expires":     1999999999,
				"accountId":   "acct-123",
				"refresh":     "must-strip-top-refresh",
				refreshTokKey: "must-strip-top-refresh-val",
				"nested": map[string]any{
					"keep":        "yes",
					"refresh":     "must-strip-nested-refresh",
					refreshTokKey: "must-strip-nested-refresh-val",
					"items": []any{
						map[string]any{"refresh": "must-strip-list-refresh", refreshTokKey: "must-strip-list-rt", "ok": 1},
					},
				},
			},
			"anthropic": map[string]any{
				refreshTokKey: "other-provider-rt",
			},
		}
		authPayload, err := json.MarshalIndent(authObj, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		authPath := filepath.Join(hostAgentDir, "auth.json")
		if err := os.WriteFile(authPath, authPayload, 0600); err != nil {
			t.Fatal(err)
		}
		beforeHash := sha256File(t, authPath)

		stubDir := t.TempDir()
		fakePi := filepath.Join(stubDir, "fake-pi-oauth")
		script := `#!/usr/bin/env python3
import json, os, stat, sys

wt = ` + jsonString(wtDir) + `
agent = os.environ["PI_CODING_AGENT_DIR"]

# Verify auth.json stripped refresh/refresh_token recursively while preserving access/expires/accountId/type.
with open(os.path.join(agent, "auth.json")) as f:
    auth = json.load(f)
if list(auth.keys()) != ["openai"]:
    sys.exit(f"FAIL: unexpected providers: {list(auth.keys())}")
oa = auth["openai"]
for k, want in [("type", "oauth"), ("access", "acc-val"), ("access_token", "acc-tok-val"), ("expires", 1999999999), ("accountId", "acct-123")]:
    if oa.get(k) != want:
        sys.exit(f"FAIL: preserved key {k}={oa.get(k)!r}, want {want!r}")
def assert_no_refresh(obj):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k.lower() in ("refresh", "refresh_token"):
                sys.exit(f"FAIL: leaked refresh key {k!r}")
            assert_no_refresh(v)
    elif isinstance(obj, list):
        for item in obj:
            assert_no_refresh(item)
assert_no_refresh(auth)
if oa["nested"].get("keep") != "yes" or oa["nested"]["items"] != [{"ok": 1}]:
    sys.exit(f"FAIL: nested non-refresh keys corrupted: {oa['nested']!r}")

# Verify trust.json seeded in both /tmp/pi-agent-ro and /tmp/pi-agent with mode 0600 and {CWD_REAL: False}.
for p in ("/tmp/pi-agent-ro/trust.json", os.path.join(agent, "trust.json")):
    st = os.stat(p)
    if stat.S_IMODE(st.st_mode) != 0o600:
        sys.exit(f"FAIL: {p} mode={oct(stat.S_IMODE(st.st_mode))}, want 0o600")
    with open(p) as f:
        trust = json.load(f)
    if trust != {wt: False}:
        sys.exit(f"FAIL: {p} content={trust!r}, want {{{wt!r}: False}}")

print("AUTH_TRUST_OK")
`
		if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--agent-dir", hostAgentDir,
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		cmd.Env = []string{
			"PATH=/usr/bin:/bin",
			"HOME=" + rootDir,
			"PI_BIN=" + fakePi,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("oauth/trust bwrap-ro test failed: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "AUTH_TRUST_OK") {
			t.Fatalf("missing AUTH_TRUST_OK:\n%s", out)
		}
		if got := sha256File(t, authPath); got != beforeHash {
			t.Fatalf("host auth.json was modified: %s != %s", got, beforeHash)
		}
	})

	// 2. trust.json (0600) is still seeded even when no host agent-dir exists.
	t.Run("trust_seed_without_agent_dir", func(t *testing.T) {
		stubDir := t.TempDir()
		fakePi := filepath.Join(stubDir, "fake-pi-trust-only")
		script := `#!/usr/bin/env python3
import json, os, stat, sys
wt = ` + jsonString(wtDir) + `
p = os.path.join(os.environ["PI_CODING_AGENT_DIR"], "trust.json")
st = os.stat(p)
if stat.S_IMODE(st.st_mode) != 0o600:
    sys.exit(f"FAIL: mode={oct(stat.S_IMODE(st.st_mode))}")
with open(p) as f:
    if json.load(f) != {wt: False}:
        sys.exit("FAIL: unexpected trust.json content")
print("TRUST_ONLY_OK")
`
		if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		cmd.Env = []string{
			"PATH=/usr/bin:/bin",
			"HOME=" + rootDir,
			"PI_BIN=" + fakePi,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("trust-only bwrap-ro test failed: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "TRUST_ONLY_OK") {
			t.Fatalf("missing TRUST_ONLY_OK:\n%s", out)
		}
	})

	// 3. GOMODCACHE RO mount via GOMODCACHE env, via `go env GOMODCACHE` fallback, and refusal of / and HOME_REAL.
	t.Run("gomodcache_env_ro_mount_and_goproxy_off", func(t *testing.T) {
		modCache := filepath.Join(rootDir, "custom-modcache")
		modFile := filepath.Join(modCache, "cache", "download", "example.mod")
		if err := os.MkdirAll(filepath.Dir(modFile), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(modFile, []byte("module example.com/demo\n"), 0644); err != nil {
			t.Fatal(err)
		}
		stubDir := t.TempDir()
		fakePi := filepath.Join(stubDir, "fake-pi-modcache")
		script := `#!/usr/bin/env python3
import errno, os, sys

if os.environ.get("GOMODCACHE") != "/tmp/go-modcache":
    sys.exit(f"FAIL: GOMODCACHE={os.environ.get('GOMODCACHE')!r}")
if os.environ.get("GOPROXY") != "off":
    sys.exit(f"FAIL: GOPROXY={os.environ.get('GOPROXY')!r}")
with open("/tmp/go-modcache/cache/download/example.mod") as f:
    if "example.com/demo" not in f.read():
        sys.exit("FAIL: modcache file content mismatch")
try:
    with open("/tmp/go-modcache/write-probe", "w") as f:
        f.write("mut")
    sys.exit("FAIL: /tmp/go-modcache was writable")
except OSError as e:
    if e.errno != errno.EROFS:
        sys.exit(f"FAIL: expected EROFS on /tmp/go-modcache, got {e}")
print("GOMODCACHE_ENV_OK")
`
		if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		cmd.Env = []string{
			"PATH=/usr/bin:/bin",
			"HOME=" + rootDir,
			"GOMODCACHE=" + modCache,
			"PI_BIN=" + fakePi,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("GOMODCACHE env test failed: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "GOMODCACHE_ENV_OK") {
			t.Fatalf("missing GOMODCACHE_ENV_OK:\n%s", out)
		}
	})

	t.Run("gomodcache_from_go_env_fallback", func(t *testing.T) {
		modCache := filepath.Join(rootDir, "go-env-modcache")
		if err := os.MkdirAll(modCache, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(modCache, "marker.txt"), []byte("FROM_GO_ENV\n"), 0644); err != nil {
			t.Fatal(err)
		}
		fakeBinDir := t.TempDir()
		fakeGo := filepath.Join(fakeBinDir, "go")
		if err := os.WriteFile(fakeGo, []byte("#!/usr/bin/env bash\nif [ \"$1\" = \"env\" ] && [ \"$2\" = \"GOMODCACHE\" ]; then printf '%s\\n' "+jsonString(modCache)+"; exit 0; fi\nexit 0\n"), 0755); err != nil {
			t.Fatal(err)
		}
		fakePi := filepath.Join(fakeBinDir, "fake-pi-goenv")
		script := `#!/usr/bin/env python3
import errno, os, sys
if os.environ.get("GOMODCACHE") != "/tmp/go-modcache" or os.environ.get("GOPROXY") != "off":
    sys.exit("FAIL: missing GOMODCACHE/GOPROXY env")
with open("/tmp/go-modcache/marker.txt") as f:
    if f.read().strip() != "FROM_GO_ENV":
        sys.exit("FAIL: marker mismatch")
try:
    with open("/tmp/go-modcache/ro-probe", "w") as f:
        f.write("x")
    sys.exit("FAIL: writable /tmp/go-modcache")
except OSError as e:
    if e.errno != errno.EROFS:
        sys.exit(f"FAIL: expected EROFS, got {e}")
print("GOMODCACHE_GOENV_OK")
`
		if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.CommandContext(t.Context(), wrapper,
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--model", "openai/gpt-6.3-astra",
			"--", "review",
		)
		cmd.Env = []string{
			"PATH=" + fakeBinDir + ":/usr/bin:/bin",
			"HOME=" + rootDir,
			"PI_BIN=" + fakePi,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("go env GOMODCACHE fallback test failed: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "GOMODCACHE_GOENV_OK") {
			t.Fatalf("missing GOMODCACHE_GOENV_OK:\n%s", out)
		}
	})

	t.Run("gomodcache_refuses_root_and_home", func(t *testing.T) {
		if err := os.WriteFile(filepath.Join(rootDir, "home-private-marker.txt"), []byte("private\n"), 0600); err != nil {
			t.Fatal(err)
		}
		stubDir := t.TempDir()
		fakePi := filepath.Join(stubDir, "fake-pi-unsafe-modcache")
		script := `#!/usr/bin/env python3
import os, sys
for forbidden in ("/tmp/go-modcache/etc", "/tmp/go-modcache/home-private-marker.txt"):
    if os.path.exists(forbidden):
        sys.exit(f"FAIL: unsafe GOMODCACHE mounted: {forbidden}")
print("UNSAFE_GOMODCACHE_BLOCKED_OK")
`
		if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
		for _, unsafeVal := range []string{"/", rootDir} {
			cmd := exec.CommandContext(t.Context(), wrapper,
				"--sandbox", "bwrap-ro",
				"--cwd", wtDir,
				"--model", "openai/gpt-6.3-astra",
				"--", "review",
			)
			cmd.Env = []string{
				"PATH=/usr/bin:/bin",
				"HOME=" + rootDir,
				"GOMODCACHE=" + unsafeVal,
				"PI_BIN=" + fakePi,
			}
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("unsafe GOMODCACHE=%q test failed: %v\n%s", unsafeVal, err, out)
			}
			if !strings.Contains(string(out), "UNSAFE_GOMODCACHE_BLOCKED_OK") {
				t.Fatalf("unsafe GOMODCACHE=%q missing marker:\n%s", unsafeVal, out)
			}
		}
	})
}

func TestBwrapRoRwBindOutValidationAndIsolation(t *testing.T) {
	wrapper := piCodexWrapperPath(t)
	fakeHome, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(fakeHome, 0700); err != nil {
		t.Fatal(err)
	}
	wtDir, wtGitDir, commonDir, _ := setupRealWorktree(t, fakeHome)

	// Private host file under fakeHome that must stay invisible.
	if err := os.MkdirAll(filepath.Join(fakeHome, ".ssh"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fakeHome, ".ssh", "id_ed25519"), []byte("ssh-fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}

	// Valid 0700 Stage 3 output directory outside repo and fakeHome.
	stageParent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	outDir := filepath.Join(stageParent, "stage-out")
	if err := os.MkdirAll(outDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(outDir, 0700); err != nil {
		t.Fatal(err)
	}
	verdictPath := filepath.Join(outDir, "verdict.json")

	// 1. Positive test: --rw-bind-out allows writing verdict.json inside outDir, forwards
	//    DF3_SPEC_REVIEW_OUT + DF3_SPEC_REVIEW_CASE through --clearenv, strips unlisted vars,
	//    and keeps $CWD_REAL, worktree gitdir, and commondir strictly EROFS.
	stubDir := t.TempDir()
	fakePi := filepath.Join(stubDir, "fake-pi-rw-out")
	script := `#!/usr/bin/env python3
import errno, json, os, sys

wt = ` + jsonString(wtDir) + `
wt_git = ` + jsonString(wtGitDir) + `
common_git = ` + jsonString(commonDir) + `
fake_home = ` + jsonString(fakeHome) + `
want_out = ` + jsonString(verdictPath) + `

if os.environ.get("DF3_SPEC_REVIEW_OUT") != want_out:
    sys.exit(f"FAIL: DF3_SPEC_REVIEW_OUT={os.environ.get('DF3_SPEC_REVIEW_OUT')!r}, want {want_out!r}")
if os.environ.get("DF3_SPEC_REVIEW_CASE") != "case-stage3-test":
    sys.exit(f"FAIL: DF3_SPEC_REVIEW_CASE={os.environ.get('DF3_SPEC_REVIEW_CASE')!r}")
if "UNLISTED_STAGE3_VAR" in os.environ:
    sys.exit("FAIL: UNLISTED_STAGE3_VAR leaked through --clearenv")

# Writing inside validated 0700 outDir MUST succeed.
payload = {"status": "pass", "summary": "bwrap rw-bind-out ok"}
with open(want_out, "w") as f:
    json.dump(payload, f)

# Writing to $CWD_REAL, gitdir, and commondir MUST fail with EROFS.
for ro_probe in (
    os.path.join(wt, "write-probe.txt"),
    os.path.join(wt_git, "git-probe.txt"),
    os.path.join(common_git, "common-probe.txt"),
):
    try:
        with open(ro_probe, "w") as f:
            f.write("mutated")
        sys.exit(f"FAIL: write succeeded unexpectedly on {ro_probe}")
    except OSError as e:
        if e.errno != errno.EROFS:
            sys.exit(f"FAIL: expected EROFS on {ro_probe}, got {e.errno} ({e})")

# Host private .ssh MUST stay ENOENT.
try:
    os.stat(os.path.join(fake_home, ".ssh"))
    sys.exit("FAIL: host .ssh visible inside sandbox")
except FileNotFoundError:
    pass

print("RW_BIND_OUT_OK")
`
	if err := os.WriteFile(fakePi, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}

	for _, flagForm := range [][]string{
		{"--rw-bind-out", outDir},
		{"--rw-bind-out=" + outDir},
	} {
		_ = os.Remove(verdictPath)
		args := []string{
			"--sandbox", "bwrap-ro",
			"--cwd", wtDir,
			"--model", "openai/gpt-6.3-astra",
		}
		args = append(args, flagForm...)
		args = append(args, "--", "stage 3 blind review")
		cmd := exec.CommandContext(t.Context(), wrapper, args...)
		cmd.Env = []string{
			"PATH=/usr/bin:/bin",
			"HOME=" + fakeHome,
			"PI_BIN=" + fakePi,
			"DF3_SPEC_REVIEW_OUT=" + verdictPath,
			"DF3_SPEC_REVIEW_CASE=case-stage3-test",
			"UNLISTED_STAGE3_VAR=must-be-stripped",
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("rw-bind-out (%v) failed: %v\n%s", flagForm, err, out)
		}
		if !strings.Contains(string(out), "RW_BIND_OUT_OK") {
			t.Fatalf("rw-bind-out (%v) missing marker:\n%s", flagForm, out)
		}
		gotBytes, err := os.ReadFile(verdictPath)
		if err != nil || !strings.Contains(string(gotBytes), "bwrap rw-bind-out ok") {
			t.Fatalf("verdict.json not written cleanly to host outDir: err=%v body=%q", err, string(gotBytes))
		}
	}

	// 2. Negative fail-closed tests: unsafe paths, overlaps, symlinks, non-0700, duplicates, wrong mode.
	noopPi := filepath.Join(stubDir, "noop-pi")
	if err := os.WriteFile(noopPi, []byte("#!/usr/bin/env bash\necho SHOULD_NOT_RUN\n"), 0755); err != nil {
		t.Fatal(err)
	}

	// Prepare mode-0700 unsafe fixtures so every path rule is tested independently of mode checks.
	subInWt := filepath.Join(wtDir, "sub-0700")
	if err := os.MkdirAll(subInWt, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(subInWt, 0700); err != nil {
		t.Fatal(err)
	}
	wtAncestor := filepath.Dir(wtDir)
	if err := os.Chmod(wtAncestor, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wtDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wtGitDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(commonDir, 0700); err != nil {
		t.Fatal(err)
	}

	// Sensitive user dirs under fakeHome (all mode 0700).
	sensitiveHomeDirs := []string{
		".ssh",
		".config",
		filepath.Join(".config", "devin"),
		".codex",
		".pi",
		".gemini",
		".local",
		filepath.Join(".local", "share"),
		filepath.Join(".local", "share", "devin"),
	}
	for _, rel := range sensitiveHomeDirs {
		d := filepath.Join(fakeHome, rel)
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(d, 0700); err != nil {
			t.Fatal(err)
		}
	}

	// Symlink fixtures.
	directSym := filepath.Join(stageParent, "out-sym")
	if err := os.Symlink(outDir, directSym); err != nil {
		t.Fatal(err)
	}
	parentSym := filepath.Join(stageParent, "parent-sym")
	if err := os.Symlink(stageParent, parentSym); err != nil {
		t.Fatal(err)
	}
	viaParentSym := filepath.Join(parentSym, "stage-out")

	// Regular file fixture.
	regularFile := filepath.Join(stageParent, "not-a-dir")
	if err := os.WriteFile(regularFile, []byte("file\n"), 0700); err != nil {
		t.Fatal(err)
	}

	// Non-0700 directory fixtures.
	badModeDirs := map[string]os.FileMode{
		"mode_0755": 0755,
		"mode_0750": 0750,
		"mode_0711": 0711,
		"mode_0777": 0777,
		"mode_0500": 0500,
	}
	badModePaths := map[string]string{}
	for name, perm := range badModeDirs {
		d := filepath.Join(stageParent, name)
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(d, perm); err != nil {
			t.Fatal(err)
		}
		badModePaths[name] = d
	}

	// Parent of --ro-bind-extra file (mode 0700).
	extraParent := filepath.Join(stageParent, "extra-parent")
	if err := os.MkdirAll(extraParent, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(extraParent, 0700); err != nil {
		t.Fatal(err)
	}
	extraFile := filepath.Join(extraParent, "transcript.jsonl")
	if err := os.WriteFile(extraFile, []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}

	outDir2 := filepath.Join(stageParent, "stage-out-2")
	if err := os.MkdirAll(outDir2, 0700); err != nil {
		t.Fatal(err)
	}

	negCases := []struct {
		name string
		args []string
	}{
		{"duplicate_flag", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", outDir, "--rw-bind-out", outDir2, "--", "hi"}},
		{"duplicate_eq_flag", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", outDir, "--rw-bind-out=" + outDir2, "--", "hi"}},
		{"without_bwrap_ro", []string{"--sandbox", "read-only", "--cwd", wtDir, "--rw-bind-out", outDir, "--", "hi"}},
		{"empty_path", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out=", "--", "hi"}},
		{"relative_path", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", "relative/out", "--", "hi"}},
		{"missing_dir", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", filepath.Join(stageParent, "does-not-exist"), "--", "hi"}},
		{"regular_file", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", regularFile, "--", "hi"}},
		{"direct_symlink", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", directSym, "--", "hi"}},
		{"symlink_parent", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", viaParentSym, "--", "hi"}},
		{"root_dir", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", "/", "--", "hi"}},
		{"tmp_dir", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", "/tmp", "--", "hi"}},
		{"etc_dir", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", "/etc", "--", "hi"}},
		{"usr_dir", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", "/usr", "--", "hi"}},
		{"home_dir", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", fakeHome, "--", "hi"}},
		{"cwd_exact", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", wtDir, "--", "hi"}},
		{"cwd_child", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", subInWt, "--", "hi"}},
		{"cwd_ancestor", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", wtAncestor, "--", "hi"}},
		{"gitdir_overlap", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", wtGitDir, "--", "hi"}},
		{"commondir_overlap", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", commonDir, "--", "hi"}},
		{"ro_bind_extra_ancestor", []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--ro-bind-extra", extraFile, "--rw-bind-out", extraParent, "--", "hi"}},
	}
	for _, rel := range sensitiveHomeDirs {
		negCases = append(negCases, struct {
			name string
			args []string
		}{
			name: "home_" + strings.NewReplacer("/", "_", ".", "dot_").Replace(rel),
			args: []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", filepath.Join(fakeHome, rel), "--", "hi"},
		})
	}
	for name, p := range badModePaths {
		negCases = append(negCases, struct {
			name string
			args []string
		}{
			name: name,
			args: []string{"--sandbox", "bwrap-ro", "--cwd", wtDir, "--rw-bind-out", p, "--", "hi"},
		})
	}

	for _, tc := range negCases {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			c := exec.CommandContext(t.Context(), wrapper, tc.args...)
			c.Env = []string{
				"PATH=/usr/bin:/bin",
				"HOME=" + fakeHome,
				"PI_BIN=" + noopPi,
			}
			out, err := c.CombinedOutput()
			if err == nil || strings.Contains(string(out), "SHOULD_NOT_RUN") {
				t.Fatalf("%s: expected fail-closed rejection, got err=%v out=%s", tc.name, err, out)
			}
		})
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
