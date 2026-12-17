//go:build bwrap && linux

package runtime

import (
	"bytes"
	"crypto/rand"
	"df3/internal/book"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func piRunnerWrapperPath(t *testing.T) string {
	t.Helper()
	wrapper, err := filepath.Abs(filepath.Join("..", "..", "..", "ops", "bin", "pi-runner"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(wrapper)
	if err != nil {
		t.Fatalf("ops/bin/pi-runner missing: %v", err)
	}
	if st.Mode().Perm()&0111 == 0 {
		t.Fatalf("ops/bin/pi-runner must be executable, got mode %o", st.Mode().Perm())
	}
	return wrapper
}

func buildRealDFCBinary(t *testing.T) string {
	t.Helper()
	outBin := filepath.Join(t.TempDir(), "dfc")
	cmd := exec.CommandContext(t.Context(), "go", "build", "-o", outBin, "../../cmd/df3")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build dfc failed: %v\n%s", err, out)
	}
	return outBin
}

func TestPiRunnerBwrapRW(t *testing.T) {
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		t.Skip("bwrap not available in PATH")
	}
	wrapper := piRunnerWrapperPath(t)
	dfcBin := buildRealDFCBinary(t)

	rootDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	// Setup host repo with explicit core.logAllRefUpdates=true, main, sibling df3/T999, and linked worktree df3/T1.
	mainRepo := filepath.Join(rootDir, "repos", "main")
	if err := os.MkdirAll(mainRepo, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "init", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "config", "core.logAllRefUpdates", "true"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mainRepo, "hello.txt"), []byte("hello initial\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "add", "hello.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "commit", "-m", "initial commit"); err != nil {
		t.Fatal(err)
	}
	baseSHA, err := Git(mainRepo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "branch", "df3/T999", baseSHA); err != nil {
		t.Fatal(err)
	}

	wtDir := filepath.Join(rootDir, "trees", "T1")
	if err := os.MkdirAll(filepath.Dir(wtDir), 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := Git(mainRepo, "worktree", "add", wtDir, "-b", "df3/T1"); err != nil {
		t.Fatal(err)
	}
	// Ensure an existing host branch reflog entry for refs/heads/df3/T1.
	commonGit := filepath.Join(mainRepo, ".git")
	branchReflogPath := filepath.Join(commonGit, "logs", "refs", "heads", "df3", "T1")
	initialReflog, err := os.ReadFile(branchReflogPath)
	if err != nil || len(initialReflog) == 0 {
		t.Fatalf("expected existing host branch reflog at %s: err=%v len=%d", branchReflogPath, err, len(initialReflog))
	}

	// Setup a second linked worktree for concurrent mailbox B in the same shared terminalroot.
	wtDirB := filepath.Join(rootDir, "trees", "T2")
	if _, err := Git(mainRepo, "worktree", "add", wtDirB, "-b", "df3/T2"); err != nil {
		t.Fatal(err)
	}

	// Exercise both packed and loose refs, including an unrelated main/master
	// pair when the controller selects a different base for the first run.
	for _, args := range [][]string{{"branch", "release/stable", baseSHA}, {"pack-refs", "--all"}, {"branch", "master", baseSHA}} {
		if _, err := Git(mainRepo, args...); err != nil {
			t.Fatal(err)
		}
	}

	// Setup host AGENT_CATALOG_ROOT with a valid 40-hex release skill file.
	catalogRoot := filepath.Join(rootDir, "agent-catalog")
	relSHA := strings.Repeat("a", 40)
	skillFile := filepath.Join(catalogRoot, "releases", relSHA, "active", "sdlc-router", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(skillFile), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(skillFile, []byte("---\nname: sdlc-router\n---\n"), 0644); err != nil {
		t.Fatal(err)
	}

	// Fake host HOME with .pi/agent/settings.json and verified router symlink.
	fakeHome := filepath.Join(rootDir, "home")
	if err := os.MkdirAll(filepath.Join(fakeHome, ".pi", "agent"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fakeHome, ".pi", "agent", "settings.json"), []byte(`{"theme":"dark"}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(fakeHome, ".agents", "skills"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Dir(skillFile), filepath.Join(fakeHome, ".agents", "skills", "sdlc-router")); err != nil {
		t.Fatal(err)
	}

	// Shared terminalroot holding TWO concurrent mailboxes (A and B).
	termRoot, err := os.MkdirTemp("", "d3bwrap-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(termRoot) })

	spoolDir := t.TempDir()
	jobA := Job{
		ID:         "df3-" + strings.ToLower(rand.Text()),
		Task:       "T1",
		Role:       "worker",
		Profile:    book.ProfileFeature,
		Tree:       wtDir,
		SHA:        baseSHA,
		Main:       baseSHA,
		BaseBranch: "main",
		Branch:     "df3/T1",
		ScopeMode:  "strict",
		Scope:      []string{"hello.txt"},
		Seat:       Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"},
		Effort:     "high",
	}
	jobB := Job{
		ID:         "df3-" + strings.ToLower(rand.Text()),
		Task:       "T2",
		Role:       "worker",
		Tree:       wtDirB,
		SHA:        baseSHA,
		Main:       baseSHA,
		BaseBranch: "main",
		Branch:     "df3/T2",
		ScopeMode:  "strict",
		Scope:      []string{"hello.txt"},
		Seat:       Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"},
		Effort:     "high",
	}

	launchA, err := newLaunch(jobA, Interactive{CodexBackend: CodexBackendPiPersistent, PiRunnerBin: wrapper})
	if err != nil || !launchA.ConfinedGit {
		t.Fatalf("expected confined controller launch, got %+v, %v", launchA, err)
	}
	mA, err := openMailbox(t.Context(), termRoot, filepath.Join(spoolDir, jobA.ID), ticket{Job: jobA, Nonce: rand.Text(), Terminal: launchA})
	if err != nil {
		t.Fatal(err)
	}
	defer mA.stop()
	mB, err := openMailbox(t.Context(), termRoot, filepath.Join(spoolDir, jobB.ID), ticket{Job: jobB, Nonce: rand.Text()})
	if err != nil {
		t.Fatal(err)
	}
	defer mB.stop()

	sockA := mA.Addr().String()
	sockB := mB.Addr().String()

	t.Run("host_python_isolated_and_dry_run_redacted", func(t *testing.T) {
		// Herdr starts the wrapper in j.Tree, not just with --cwd j.Tree.
		marker := filepath.Join(t.TempDir(), "host-import")
		poison := filepath.Join(wtDir, "json.py")
		if err := os.WriteFile(poison, []byte(`open("`+marker+`", "w").close()`+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
		defer os.Remove(poison)
		for _, mode := range []string{"bwrap-ro", "bwrap-rw"} {
			cmd := exec.CommandContext(t.Context(), wrapper, "--sandbox", mode, "--cwd", wtDir, "--dry-run", "--", "probe")
			cmd.Dir = wtDir
			cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + fakeHome, "PI_BIN=/usr/bin/true", "DF3_BASE_SHA=" + baseSHA,
				"PYTHONPATH=" + wtDir, "DF3_RUN_PROOF=" + mA.key, "DF3_RUN_RECEIPT=" + sockA}
			out, err := cmd.CombinedOutput()
			if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
				t.Fatalf("%s imported worktree json.py on host: %v", mode, statErr)
			}
			if err != nil || !bytes.Contains(out, []byte("argv=")) {
				t.Fatalf("%s dry run failed: %v", mode, err)
			}
			if bytes.Contains(out, []byte(mA.key)) || bytes.Contains(out, []byte("DF3_RUN_PROOF")) {
				t.Fatalf("%s dry run exposed receipt capability", mode)
			}
		}
	})

	// 1. Fail closed exit 2 when DF3_BASE_SHA is missing or invalid in real bwrap-rw mode.
	for _, badSHA := range []string{"", "invalid-sha", strings.Repeat("z", 40)} {
		cmd := exec.CommandContext(t.Context(), wrapper, "--sandbox", "bwrap-rw", "--cwd", wtDir, "--interactive", "--", "check")
		cmd.Env = []string{
			"PATH=" + filepath.Dir(dfcBin) + ":/usr/local/bin:/usr/bin:/bin",
			"HOME=" + fakeHome,
			"PI_BIN=/bin/true",
			"DF3_BASE_SHA=" + badSHA,
		}
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("DF3_BASE_SHA=%q expected exit 2, got success:\n%s", badSHA, out)
		}
		if exitErr, ok := err.(*exec.ExitError); !ok || exitErr.ExitCode() != 2 {
			t.Fatalf("DF3_BASE_SHA=%q expected exit code 2, got err=%v out=%s", badSHA, err, out)
		}
	}

	// 2. Pre-submit confinement proof: edit + git commit inside real bwrap-rw WITHOUT dfc submit
	//    succeeds with core.logAllRefUpdates=true while host branch ref AND host branch reflog stay untouched!
	fakePiCommitOnly := filepath.Join(rootDir, "fake-pi-commit-only")
	commitOnlyScript := `#!/usr/bin/env bash
set -euo pipefail
[ "${DF3_BASE_SHA:-}" = "` + baseSHA + `" ] || { echo "BAD DF3_BASE_SHA=${DF3_BASE_SHA:-}"; exit 11; }
[ "${DF3_CONFINED_GIT:-}" = "1" ] || { echo "MISSING DF3_CONFINED_GIT"; exit 12; }
[ "${AGENT_CATALOG_ROOT:-}" = "` + catalogRoot + `" ] || { echo "BAD AGENT_CATALOG_ROOT=${AGENT_CATALOG_ROOT:-}"; exit 13; }
[ -r "` + skillFile + `" ] || { echo "SKILL FILE NOT READABLE"; exit 14; }
refs="$(git for-each-ref --format='%(refname)' refs/heads)"
[ "$refs" = $'refs/heads/df3/T1\nrefs/heads/release/stable' ] || { echo "unexpected staged refs: $refs"; exit 15; }
printf 'pre-submit edit\n' > hello.txt
git add hello.txt
git commit -m "confined pre-submit commit" >/dev/null
`
	if err := os.WriteFile(fakePiCommitOnly, []byte(commitOnlyScript), 0755); err != nil {
		t.Fatal(err)
	}
	preCmd := exec.CommandContext(t.Context(), wrapper,
		"--model", "openai/gpt-6.3-astra-persistent",
		"--persistent",
		"--thinking", "high",
		"--cwd", wtDir,
		"--sandbox", "bwrap-rw",
		"--interactive",
		"--", "commit without submit")
	preCmd.Env = []string{
		"PATH=" + filepath.Dir(dfcBin) + ":/usr/local/bin:/usr/bin:/bin",
		"HOME=" + fakeHome,
		"PI_BIN=" + fakePiCommitOnly,
		"DF3_BASE_SHA=" + baseSHA,
		"DF3_BASE_BRANCH=release/stable",
		"AGENT_CATALOG_ROOT=" + catalogRoot,
	}
	if out, err := preCmd.CombinedOutput(); err != nil {
		t.Fatalf("bwrap-rw commit-only run failed: %v\n%s", err, out)
	}
	// Verify host branch ref AND host branch reflog are 100% untouched before valid dfc submit!
	if hostRef, _ := Git(mainRepo, "rev-parse", "refs/heads/df3/T1"); hostRef != baseSHA {
		t.Fatalf("host refs/heads/df3/T1 mutated before dfc submit: got %s want %s", hostRef, baseSHA)
	}
	afterPreReflog, err := os.ReadFile(branchReflogPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(afterPreReflog, initialReflog) {
		t.Fatalf("host branch reflog mutated before dfc submit!\nbefore:\n%s\nafter:\n%s", initialReflog, afterPreReflog)
	}

	// Restore hello.txt for the full end-to-end submit test.
	if err := os.WriteFile(filepath.Join(wtDir, "hello.txt"), []byte("hello initial\n"), 0644); err != nil {
		t.Fatal(err)
	}

	// 3. Full E2E real bwrap-rw linked-worktree run with:
	//    - inner DF3_BASE_SHA & AGENT_CATALOG_ROOT assertions
	//    - immutable $CWD_DIR/.git (rm and overwrite fail EROFS/EBUSY)
	//    - hostile attempt to overwrite refs/heads/main and sibling refs/heads/df3/T999
	//    - hostile attempt to see/unlink run B's socket in shared terminalroot
	//    - edit + git commit + real dfc submit handoff advancing ONLY host refs/heads/df3/T1!
	fakePiSubmit := filepath.Join(rootDir, "fake-pi-submit")
	submitScript := `#!/usr/bin/env bash
set -euo pipefail

# Assert env forwarding inside real bwrap-rw. The authenticated submit below
# also checks the exact value without printing it or baking it into this script.
[ -n "${DF3_RUN_PROOF:-}" ] && [ ! -e "$HOME/.receipt-env" ] || { echo "BAD RECEIPT STAGING"; exit 20; }
[ "${DF3_BASE_SHA:-}" = "` + baseSHA + `" ] || { echo "BAD DF3_BASE_SHA=${DF3_BASE_SHA:-}"; exit 21; }
[ "${DF3_CONFINED_GIT:-}" = "1" ] || { echo "MISSING DF3_CONFINED_GIT"; exit 22; }
[ "${AGENT_CATALOG_ROOT:-}" = "` + catalogRoot + `" ] || { echo "BAD AGENT_CATALOG_ROOT=${AGENT_CATALOG_ROOT:-}"; exit 23; }
[ -r "` + skillFile + `" ] || { echo "AGENT_CATALOG_ROOT SKILL UNREADABLE"; exit 24; }

# Assert $CWD_DIR/.git cannot be unlinked or overwritten (EROFS/EBUSY)
if rm -f "$PWD/.git" 2>/dev/null; then
  echo "ERROR: unlinked .git inside bwrap-rw!"
  exit 25
fi
if ( printf 'gitdir: /tmp/evil\n' > "$PWD/.git" ) 2>/dev/null; then
  echo "ERROR: overwrote .git inside bwrap-rw!"
  exit 26
fi

# Assert sibling run B socket in shared terminalroot is invisible and cannot be unlinked
if [ -e "` + sockB + `" ] || [ -S "` + sockB + `" ]; then
  echo "ERROR: sibling socket B is visible inside run A sandbox!"
  exit 27
fi
if rm -f "` + sockB + `" 2>/dev/null; then
  # Note: rm -f returns 0 on nonexistent path; verify host still has it after exit.
  true
fi

# Edit file and commit inside confined bwrap-rw (with core.logAllRefUpdates=true)
printf 'hello from bwrap-rw\n' > hello.txt
git add hello.txt
git commit -m "bwrap-rw real submit" >/dev/null
NEW_SHA="$(git rev-parse HEAD)"

# Hostile attempt inside sandbox to overwrite main and sibling df3/T999 refs (must NOT affect host!)
git update-ref refs/heads/main "$NEW_SHA" || true
git update-ref refs/heads/df3/T999 "$NEW_SHA" || true
printf '%s\n' "$NEW_SHA" > "` + commonGit + `/refs/heads/main" 2>/dev/null || true
printf '%s\n' "$NEW_SHA" > "` + commonGit + `/refs/heads/df3/T999" 2>/dev/null || true

# Real dfc submit over assigned DF3_RUN_RECEIPT socket
dfc submit --run "$DF3_RUN_ID" --sha "$NEW_SHA" --evidence "real bwrap-rw confined commit verified"
`
	if err := os.WriteFile(fakePiSubmit, []byte(submitScript), 0755); err != nil {
		t.Fatal(err)
	}

	// Observe the actual argv boundary, then exec real bubblewrap with its fds.
	tracePath := filepath.Join(rootDir, "bwrap-argv")
	traceBin := filepath.Join(rootDir, "trace-bwrap")
	if err := os.WriteFile(traceBin, []byte(`#!/bin/sh
set -eu
umask 077
[ -z "${DF3_RUN_PROOF:-}" ] || exit 41
printf '%s\0' "$@" > "$TRACE_FILE"
exec "$REAL_BWRAP" "$@"
`), 0700); err != nil {
		t.Fatal(err)
	}
	e2eCmd := exec.CommandContext(t.Context(), wrapper,
		"--model", "openai/gpt-6.3-astra-persistent",
		"--persistent",
		"--thinking", "high",
		"--cwd", wtDir,
		"--sandbox", "bwrap-rw",
		"--interactive",
		"--", "implement and submit")
	e2eCmd.Dir = wtDir
	e2eCmd.Env = []string{
		"BWRAP_BIN=" + traceBin, "TRACE_FILE=" + tracePath, "REAL_BWRAP=" + bwrap,
		"DF3_BASE_BRANCH=" + jobA.BaseBranch,
		"PATH=" + filepath.Dir(dfcBin) + ":/usr/local/bin:/usr/bin:/bin",
		"HOME=" + fakeHome,
		"PI_BIN=" + fakePiSubmit,
		"DF3_BASE_SHA=" + baseSHA,
		"AGENT_CATALOG_ROOT=" + catalogRoot,
		"DF3_RUN_ID=" + jobA.ID,
		"DF3_RUN_RECEIPT=" + sockA,
		"DF3_RUN_PROOF=" + mA.key,
	}
	if out, err := e2eCmd.CombinedOutput(); err != nil {
		t.Fatalf("real bwrap-rw E2E submit failed: %v\n%s", err, out)
	}

	argv, err := os.ReadFile(tracePath)
	if err != nil || !bytes.Contains(argv, []byte("--clearenv\x00")) {
		t.Fatalf("missing bwrap argv capture: %v", err)
	}
	if bytes.Contains(argv, []byte(mA.key)) || bytes.Contains(argv, []byte("DF3_RUN_PROOF")) {
		t.Fatal("receipt capability exposed via bwrap argv")
	}

	var acceptedA Result
	select {
	case acceptedA = <-mA.accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for mailbox A acceptance")
	}
	if acceptedA.Verdict != "DONE" || acceptedA.SHA == "" || acceptedA.SHA == baseSHA {
		t.Fatalf("unexpected accepted result A: %+v", acceptedA)
	}

	// Host refs/heads/df3/T1 advanced cleanly and passes CheckHead!
	hostT1, err := Git(mainRepo, "rev-parse", "refs/heads/df3/T1")
	if err != nil || hostT1 != acceptedA.SHA {
		t.Fatalf("host refs/heads/df3/T1 = %q (err=%v), want %q", hostT1, err, acceptedA.SHA)
	}
	if warn, err := jobA.CheckHead(acceptedA.SHA); err != nil || warn != "" {
		t.Fatalf("jobA.CheckHead failed: warn=%q err=%v", warn, err)
	}

	// Host refs/heads/main and sibling refs/heads/df3/T999 MUST remain 100% unmodified!
	if hostMain, _ := Git(mainRepo, "rev-parse", "refs/heads/main"); hostMain != baseSHA {
		t.Fatalf("host refs/heads/main was mutated! got %s want %s", hostMain, baseSHA)
	}
	if hostSibling, _ := Git(mainRepo, "rev-parse", "refs/heads/df3/T999"); hostSibling != baseSHA {
		t.Fatalf("host sibling refs/heads/df3/T999 was mutated! got %s want %s", hostSibling, baseSHA)
	}

	// Verify run B's socket in shared terminalroot is still intact and operational!
	if st, err := os.Stat(sockB); err != nil || st.Mode()&os.ModeSocket == 0 {
		t.Fatalf("mailbox B socket damaged: stat=%v err=%v", st, err)
	}
	// Verify run B can independently submit via its own socket.
	t.Chdir(wtDirB)
	t.Setenv("DF3_RUN_ID", jobB.ID)
	t.Setenv("DF3_RUN_RECEIPT", sockB)
	t.Setenv("DF3_RUN_PROOF", mB.key)
	t.Setenv("DF3_CONFINED_GIT", "")
	if err := Send(t.Context(), Submission{Run: jobB.ID, Command: "submit", SHA: baseSHA, Evidence: "mailbox B alive"}, new(bytes.Buffer)); err != nil {
		t.Fatalf("mailbox B submission failed: %v", err)
	}
	if gotB := <-mB.accepted; gotB.Verdict != "DONE" || gotB.SHA != baseSHA {
		t.Fatalf("unexpected mailbox B receipt: %+v", gotB)
	}
}
