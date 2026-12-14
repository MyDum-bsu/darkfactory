package main

import (
	"crypto/rand"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/runtime"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func cutoverFixture(t *testing.T, includeHilbert bool) (cutoverDir, fleetJSONPath, fakeHome, regPath string) {
	t.Helper()
	if exe, err := os.Executable(); err == nil {
		_ = os.Chmod(exe, 0755)
	}
	var err error
	cutoverDir, err = filepath.Abs(filepath.Join("..", "..", "ops", "cutover"))
	if err != nil {
		t.Fatal(err)
	}
	fleetJSONPath = filepath.Join(cutoverDir, "fleet-prod.json")
	rawJSON, err := os.ReadFile(fleetJSONPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Projects []struct {
			Project              string `json:"project"`
			Name                 string `json:"name"`
			Space                string `json:"space"`
			RepoRel              string `json:"repo_rel"`
			Branch               string `json:"branch"`
			CreateSpaceIfMissing bool   `json:"create_space_if_missing"`
		} `json:"projects"`
	}
	if err := json.Unmarshal(rawJSON, &doc); err != nil {
		t.Fatal(err)
	}
	fakeHome = t.TempDir()
	var spaces []map[string]any
	for _, p := range doc.Projects {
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
		if includeHilbert || !p.CreateSpaceIfMissing {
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
	regPath = filepath.Join(regDir, "docs.json")
	regBytes, _ := json.Marshal(map[string]any{
		"herdr-app": map[string]any{
			"version": 10,
			"value":   map[string]any{"spaces": spaces},
		},
	})
	if err := os.WriteFile(regPath, regBytes, 0600); err != nil {
		t.Fatal(err)
	}
	return cutoverDir, fleetJSONPath, fakeHome, regPath
}

func TestCutoverFleetValidationOfflineEndToEnd(t *testing.T) {
	t.Parallel()
	cutoverDir, fleetJSONPath, fakeHome, regPath := cutoverFixture(t, false)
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
			Project        string `json:"project"`
			Space          string `json:"space"`
			Publish        bool   `json:"publish"`
			DefaultProfile string `json:"default_profile"`
			AgyMode        string `json:"agy_mode"`
		} `json:"projects"`
	}
	if err := json.Unmarshal(rawJSON, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Projects) != 9 || doc.Slots < 1 || doc.SlotMiB < 256 {
		t.Fatalf("unexpected fleet summary: projects=%d slots=%d mib=%d", len(doc.Projects), doc.Slots, doc.SlotMiB)
	}
	wantDefaults := map[string]string{}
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
		wantDefaults[p.Project] = p.DefaultProfile
	}

	// Render fleet YAML including tools, pinned dummy image digest, and default_profile.
	outYAML := filepath.Join(fakeHome, ".config", "df3", "fleet-prod.yaml")
	fakeImg := "sha256:" + strings.Repeat("a", 64)
	genCmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "generate-fleet.sh"),
		"--input", fleetJSONPath, "--home", fakeHome, "--registry", regPath, "--image", fakeImg, "--check-registry", "--mkdirs", "--output", outYAML)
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
	for _, c := range m.Projects {
		pol := c.policy()
		if pol.DefaultProfile != wantDefaults[pol.Project] {
			t.Fatalf("project %s lost default_profile: got %q want %q", pol.Project, pol.DefaultProfile, wantDefaults[pol.Project])
		}
		if c.Tools == "" || c.Image != fakeImg {
			t.Fatalf("project %s missing tools (%q) or image (%q)", pol.Project, c.Tools, c.Image)
		}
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

	// Run --ensure-spaces (offline locked mode because no herdr-core owns fakeHome) to bind Hilbert Space.
	ensureCmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "generate-fleet.sh"),
		"--input", fleetJSONPath, "--home", fakeHome, "--registry", regPath, "--ensure-spaces")
	if out, err := ensureCmd.CombinedOutput(); err != nil {
		t.Fatalf("--ensure-spaces failed: %v\n%s", err, out)
	} else if !strings.Contains(string(out), "spaces_created=1 (Hilbert)") || !strings.Contains(string(out), "method=locked_offline") {
		t.Fatalf("expected Hilbert locked_offline creation, got: %s", out)
	}

	// Now EVERY SINGLE ONE of the 9 projects must pass openSite + Engine.Validate + unique Space IDs + preserved DefaultProfile!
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
		if s.project.DefaultProfile != wantDefaults[pol.Project] {
			t.Fatalf("project %s site DefaultProfile=%q want %q", pol.Project, s.project.DefaultProfile, wantDefaults[pol.Project])
		}
		if s.engine.Space != s.project.Space || s.engine.AgyMode != runtime.AgyModeInteractivePersist || !s.engine.AgyFallback {
			t.Fatalf("project %s missing strict space or interactive_persist config: space=%q mode=%q fb=%v", pol.Project, s.engine.Space, s.engine.AgyMode, s.engine.AgyFallback)
		}
		sites = append(sites, s)
	}
	if err := enroll(b, sites); err != nil {
		t.Fatalf("enroll failed: %v", err)
	}
	st, _ := b.View(0)
	if st.Projects["hilbert-agent"].DefaultProfile != book.ProfileHardened || st.Projects["personal-intel"].DefaultProfile != book.ProfileHardened {
		t.Fatalf("enrolled hardened defaults lost: hilbert=%q pi=%q", st.Projects["hilbert-agent"].DefaultProfile, st.Projects["personal-intel"].DefaultProfile)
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
	dupYAML := strings.Replace(string(rawYAML), "sp0a66ce0a3fa0909c588cf6c228251d2e", "sp2238cfdea2b002629c14f78161fcf1dd", 1)
	if err := os.WriteFile(dupPath, []byte(dupYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if err := portfolio(t.Context(), b, dupPath, regPath); err == nil {
		t.Fatal("duplicate/mismatched space in portfolio YAML must fail closed")
	}
}

func TestEnsureSpacesHerdrCASConflictRetryAndLiveGuard(t *testing.T) {
	t.Parallel()
	cutoverDir, fleetJSONPath, fakeHome, regPath := cutoverFixture(t, false)

	// Subtest A: Fake hc binary implementing doc.get / doc.set JSON-RPC 2.0 that
	// simulates a concurrent Herdr edit (adding live tab t299 to Darkfactory) and
	// returns a CAS "conflict" on the first doc.set, verifying retry preserves t299!
	fakeHC := filepath.Join(fakeHome, "fake-hc.py")
	conflictFlag := filepath.Join(fakeHome, "conflict-once")
	hcScript := `#!/usr/bin/env python3
import json, pathlib, sys
if len(sys.argv) < 2 or sys.argv[1] != "connect":
    sys.exit(2)
reg = pathlib.Path(` + fmt.Sprintf("%q", regPath) + `)
flag = pathlib.Path(` + fmt.Sprintf("%q", conflictFlag) + `)
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    req = json.loads(raw)
    rid = req["id"]
    m = req["method"]
    if m == "hello":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"generation":1}}), flush=True)
    elif m == "doc.get":
        doc = json.loads(reg.read_text(encoding="utf-8"))
        entry = doc["herdr-app"]
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"version":entry["version"],"value":entry["value"]}}), flush=True)
    elif m == "doc.set":
        doc = json.loads(reg.read_text(encoding="utf-8"))
        entry = doc["herdr-app"]
        if not flag.exists():
            # Simulate concurrent Herdr write between doc.get and doc.set!
            flag.write_text("1", encoding="utf-8")
            for s in entry["value"]["spaces"]:
                if s.get("name") == "Darkfactory":
                    s.setdefault("tabs", []).append({"id": "t299", "title": "concurrent-worker"})
            entry["version"] += 1
            reg.write_text(json.dumps(doc), encoding="utf-8")
            print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32000,"message":"conflict","data":{"kind":"conflict"}}}), flush=True)
            continue
        if req["params"]["version"] != entry["version"]:
            print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32000,"message":"conflict","data":{"kind":"conflict"}}}), flush=True)
            continue
        entry["value"] = req["params"]["value"]
        entry["version"] += 1
        reg.write_text(json.dumps(doc), encoding="utf-8")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"version":entry["version"]}}), flush=True)
`
	if err := os.WriteFile(fakeHC, []byte(hcScript), 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "generate-fleet.sh"),
		"--input", fleetJSONPath, "--home", fakeHome, "--registry", regPath, "--ensure-spaces", "--use-hc-rpc", "--hc-bin", fakeHC)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("CAS RPC --ensure-spaces failed: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "method=hc_doc_set version=12") || !strings.Contains(string(out), "spaces_created=1 (Hilbert)") {
		t.Fatalf("unexpected CAS RPC output: %s", out)
	}
	// Verify BOTH Hilbert Space AND concurrent Darkfactory tab t299 survived!
	finalBytes, err := os.ReadFile(regPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(finalBytes), "sp12eaba5b0ab7bd4373adf448a39b68b0") || !strings.Contains(string(finalBytes), "t299") {
		t.Fatalf("CAS retry lost concurrent edit or Hilbert space: %s", finalBytes)
	}

	// Subtest B: Live flocked core.lock with missing hc binary MUST fail closed and NEVER overwrite docs.json!
	_, _, fakeHome2, regPath2 := cutoverFixture(t, false)
	coreLockPath := filepath.Join(filepath.Dir(regPath2), "core.lock")
	lockFile, err := os.OpenFile(coreLockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer lockFile.Close()
	if err := syscall.Flock(int(lockFile.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	defer syscall.Flock(int(lockFile.Fd()), syscall.LOCK_UN)

	beforeBytes, _ := os.ReadFile(regPath2)
	cmd2 := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "generate-fleet.sh"),
		"--input", fleetJSONPath, "--home", fakeHome2, "--registry", regPath2, "--ensure-spaces")
	cmd2.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + fakeHome2}
	out2, err2 := cmd2.CombinedOutput()
	if err2 == nil || !strings.Contains(string(out2), "refusing unsafe direct docs.json overwrite") {
		t.Fatalf("expected fail-closed when core.lock is flocked without hc, got err=%v out=%s", err2, out2)
	}
	afterBytes, _ := os.ReadFile(regPath2)
	if string(beforeBytes) != string(afterBytes) {
		t.Fatal("docs.json was modified while core.lock was flocked!")
	}
}

func writeFakeSystemctl(t *testing.T, binDir, stateDir, unitDir, logFile string) {
	t.Helper()
	script := `#!/usr/bin/env bash
set -euo pipefail
STATE_DIR="` + stateDir + `"
UNIT_DIR="` + unitDir + `"
LOG_FILE="` + logFile + `"
mkdir -p "${STATE_DIR}" "${UNIT_DIR}"
printf '%s\n' "$*" >> "${LOG_FILE}"
[ "${1:-}" = "--user" ] && shift
cmd="${1:-}"; shift || true

get_state() {
  local u="$1"
  if [ -f "${STATE_DIR}/${u}.active" ]; then
    cat "${STATE_DIR}/${u}.active"
  else
    echo "inactive"
  fi
}

case "${cmd}" in
  daemon-reload)
    exit 0 ;;
  is-active)
    quiet=0
    if [ "${1:-}" = "--quiet" ]; then quiet=1; shift; fi
    u="$1"
    st="$(get_state "${u}")"
    [ "$quiet" -eq 0 ] && echo "${st}"
    [ "${st}" = "active" ] && exit 0 || exit 3 ;;
  is-enabled)
    u="$1"
    if [ -L "${UNIT_DIR}/${u}" ] && [ "$(readlink "${UNIT_DIR}/${u}")" = "/dev/null" ]; then
      echo "masked"; exit 1
    fi
    if [ -f "${STATE_DIR}/${u}.enabled" ]; then
      cat "${STATE_DIR}/${u}.enabled"; exit 0
    fi
    echo "disabled"; exit 1 ;;
  show)
    # Supports: show -p MainPID --value <unit>
    unit="${@: -1}"
    if [ -f "${STATE_DIR}/${unit}.mainpid" ]; then
      cat "${STATE_DIR}/${unit}.mainpid"
    else
      echo "0"
    fi
    exit 0 ;;
  mask)
    u="$1"
    # Faithfully reproduce systemd user-unit regular-file mask failure!
    if [ -e "${UNIT_DIR}/${u}" ] && [ ! -L "${UNIT_DIR}/${u}" ]; then
      echo "Failed to mask unit: File ${UNIT_DIR}/${u} already exists." >&2
      exit 1
    fi
    ln -sf /dev/null "${UNIT_DIR}/${u}"
    echo "masked" > "${STATE_DIR}/${u}.enabled"
    exit 0 ;;
  unmask)
    u="$1"
    if [ -L "${UNIT_DIR}/${u}" ] && [ "$(readlink "${UNIT_DIR}/${u}")" = "/dev/null" ]; then
      rm -f "${UNIT_DIR}/${u}"
    fi
    exit 0 ;;
  disable)
    u="$1"
    echo "disabled" > "${STATE_DIR}/${u}.enabled"
    exit 0 ;;
  stop)
    u="$1"
    if [ -f "${STATE_DIR}/${u}.refuse_stop" ]; then
      echo "Failed to stop ${u}: simulated stuck service" >&2
      exit 1
    fi
    if [ -f "${STATE_DIR}/${u}.stay_active" ]; then
      exit 0
    fi
    echo "inactive" > "${STATE_DIR}/${u}.active"
    exit 0 ;;
  enable)
    now=0
    if [ "${1:-}" = "--now" ]; then now=1; shift; fi
    u="$1"
    if [ -L "${UNIT_DIR}/${u}" ] && [ "$(readlink "${UNIT_DIR}/${u}")" = "/dev/null" ]; then
      echo "Unit ${u} is masked." >&2
      exit 1
    fi
    if [ ! -f "${UNIT_DIR}/${u}" ]; then
      echo "Unit file ${u} does not exist." >&2
      exit 1
    fi
    echo "enabled" > "${STATE_DIR}/${u}.enabled"
    if [ "$now" -eq 1 ]; then
      if [ -f "${STATE_DIR}/${u}.fail_start" ]; then
        echo "Job for ${u} failed." >&2
        echo "failed" > "${STATE_DIR}/${u}.active"
        exit 1
      fi
      echo "active" > "${STATE_DIR}/${u}.active"
    fi
    exit 0 ;;
  start)
    u="$1"
    if [ -L "${UNIT_DIR}/${u}" ] && [ "$(readlink "${UNIT_DIR}/${u}")" = "/dev/null" ]; then
      echo "Unit ${u} is masked." >&2
      exit 1
    fi
    if [ ! -f "${UNIT_DIR}/${u}" ]; then
      echo "Unit file ${u} does not exist." >&2
      exit 1
    fi
    if [ -f "${STATE_DIR}/${u}.fail_start" ]; then
      echo "Job for ${u} failed." >&2
      echo "failed" > "${STATE_DIR}/${u}.active"
      exit 1
    fi
    echo "active" > "${STATE_DIR}/${u}.active"
    exit 0 ;;
  *)
    echo "unsupported fake systemctl cmd: ${cmd}" >&2
    exit 2 ;;
esac
`
	if err := os.WriteFile(filepath.Join(binDir, "systemctl"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
}

func resolveLiveSandbox(t *testing.T) (imageID, toolsDir string) {
	t.Helper()
	home, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no user home")
	}
	toolsDir = filepath.Join(home, ".local", "state", "df3-live", "tools")
	if _, err := os.Stat(filepath.Join(toolsDir, "go", "bin", "go")); err != nil {
		t.Skip("staged L1 tools bundle not present on this host")
	}
	out, err := exec.CommandContext(t.Context(), "docker", "image", "inspect", "--format", "{{.Id}}", "df3-l1-sandbox:local").Output()
	if err != nil {
		t.Skip("df3-l1-sandbox:local image not present on this host")
	}
	imageID = strings.TrimSpace(string(out))
	return imageID, toolsDir
}

func TestCutoverRegularUserUnitMaskAutoRestoreAndZeroTokenArgv(t *testing.T) {
	t.Parallel()
	imageID, toolsDir := resolveLiveSandbox(t)
	v3Bin, err := filepath.Abs(filepath.Join("..", "..", "bin", "df3"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(v3Bin); err != nil {
		t.Skip("v3/bin/df3 not built yet")
	}

	// ── Subtest A: Regular-file user unit + df3 start failure => auto-restore v2! ──
	t.Run("AutoRestoreOnDF3StartFailure", func(t *testing.T) {
		t.Parallel()
		cutoverDir, _, fakeHome, regPath := cutoverFixture(t, true)
		unitDir := filepath.Join(fakeHome, ".config", "systemd", "user")
		if err := os.MkdirAll(unitDir, 0700); err != nil {
			t.Fatal(err)
		}
		origUnit := "[Unit]\nDescription=v2 regular user unit\n[Service]\nExecStart=/bin/true\n"
		v2UnitPath := filepath.Join(unitDir, "darkfactory-dispatcher.service")
		if err := os.WriteFile(v2UnitPath, []byte(origUnit), 0644); err != nil {
			t.Fatal(err)
		}
		fakeBin := filepath.Join(fakeHome, "fakebin")
		fakeState := filepath.Join(fakeHome, "fakectl-state")
		logFile := filepath.Join(fakeHome, "systemctl.log")
		if err := os.MkdirAll(fakeBin, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(fakeState, 0700); err != nil {
			t.Fatal(err)
		}
		writeFakeSystemctl(t, fakeBin, fakeState, unitDir, logFile)
		_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"), []byte("active\n"), 0600)
		_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.enabled"), []byte("enabled\n"), 0600)
		_ = os.WriteFile(filepath.Join(fakeState, "df3-daemon.service.fail_start"), []byte("1\n"), 0600)

		cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "cutover-to-df3.sh"),
			"--apply", "--skip-build", "--force", "--home", fakeHome, "--registry", regPath, "--tools", toolsDir, "--image", imageID)
		cmd.Env = append(os.Environ(),
			"DF3_PREPEND_PATH="+fakeBin,
			"DF3_STOP_WAIT_ITERS=2", "DF3_STOP_WAIT_SLEEP=0.05",
			"DF3_HEALTH_WAIT_ITERS=2", "DF3_HEALTH_WAIT_SLEEP=0.05",
		)
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("expected cutover failure when df3-daemon fails to start:\n%s", out)
		}
		// Original regular user unit MUST be restored intact, NOT left masked or deleted, and ACTIVE!
		st, lstatErr := os.Lstat(v2UnitPath)
		if lstatErr != nil || !st.Mode().IsRegular() {
			t.Fatalf("v2 regular unit was not restored after failure: err=%v mode=%v\nout:\n%s", lstatErr, st, out)
		}
		restoredBytes, _ := os.ReadFile(v2UnitPath)
		if string(restoredBytes) != origUnit {
			t.Fatalf("restored v2 unit contents mismatch: %q", restoredBytes)
		}
		v2State, _ := os.ReadFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"))
		if strings.TrimSpace(string(v2State)) != "active" {
			t.Fatalf("v2 dispatcher left inactive after failed cutover (both down!): state=%q\nout:\n%s", v2State, out)
		}
	})

	// ── Subtest B: Happy-path cutover with regular user unit + listener UID/MainPID check + ZERO token in curl argv! ──
	t.Run("HappyPathMaskArchiveAndZeroTokenArgv", func(t *testing.T) {
		t.Parallel()
		cutoverDir, _, fakeHome, regPath := cutoverFixture(t, true)
		unitDir := filepath.Join(fakeHome, ".config", "systemd", "user")
		if err := os.MkdirAll(unitDir, 0700); err != nil {
			t.Fatal(err)
		}
		origUnit := "[Unit]\nDescription=v2 regular user unit\n[Service]\nExecStart=/bin/true\n"
		v2UnitPath := filepath.Join(unitDir, "darkfactory-dispatcher.service")
		if err := os.WriteFile(v2UnitPath, []byte(origUnit), 0644); err != nil {
			t.Fatal(err)
		}

		// Pre-seed valid Book DB and 0600 bridge token so health check verifies real Book + real loopback HTTP listener.
		stateDir := filepath.Join(fakeHome, ".local", "state", "df3-live")
		cfgDir := filepath.Join(fakeHome, ".config", "df3")
		if err := os.MkdirAll(stateDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(cfgDir, 0700); err != nil {
			t.Fatal(err)
		}
		b, err := book.Open(filepath.Join(stateDir, "book.db"))
		if err != nil {
			t.Fatal(err)
		}
		if err := b.Change(1, "seed", func(x *book.Tx) error {
			x.Put(book.Project{ID: "darkfactory", Name: "Darkfactory", Rank: 1, Slots: 2})
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		b.Close()

		secretToken := "tok_deadbeef_secret_cutover_canary_99887766"
		if err := os.WriteFile(filepath.Join(cfgDir, "bridge.token"), []byte(secretToken+"\n"), 0600); err != nil {
			t.Fatal(err)
		}

		var gotAuth atomic.Bool
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+secretToken {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			gotAuth.Store(true)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"counts":{"projects":9},"profiles":["quick","feature","hardened","research"]}`))
		})}
		go srv.Serve(ln)
		defer srv.Close()

		fakeBin := filepath.Join(fakeHome, "fakebin")
		fakeState := filepath.Join(fakeHome, "fakectl-state")
		logFile := filepath.Join(fakeHome, "systemctl.log")
		curlArgvLog := filepath.Join(fakeHome, "curl-argv.log")
		if err := os.MkdirAll(fakeBin, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(fakeState, 0700); err != nil {
			t.Fatal(err)
		}
		writeFakeSystemctl(t, fakeBin, fakeState, unitDir, logFile)
		_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"), []byte("active\n"), 0600)
		_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.enabled"), []byte("enabled\n"), 0600)
		// Current test process owns ln socket! Set MainPID = os.Getpid().
		_ = os.WriteFile(filepath.Join(fakeState, "df3-hilbert-bridge.service.mainpid"), []byte(fmt.Sprintf("%d\n", os.Getpid())), 0600)

		// Spy curl wrapper: logs full argv before exec'ing real /usr/bin/curl!
		realCurl, err := exec.LookPath("curl")
		if err != nil {
			t.Fatal(err)
		}
		curlSpy := "#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> " + fmt.Sprintf("%q", curlArgvLog) + "\nexec " + fmt.Sprintf("%q", realCurl) + " \"$@\"\n"
		if err := os.WriteFile(filepath.Join(fakeBin, "curl"), []byte(curlSpy), 0755); err != nil {
			t.Fatal(err)
		}

		cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "cutover-to-df3.sh"),
			"--apply", "--skip-build", "--force",
			"--home", fakeHome, "--registry", regPath, "--tools", toolsDir, "--image", imageID,
			"--bridge-addr", ln.Addr().String())
		cmd.Env = append(os.Environ(),
			"DF3_PREPEND_PATH="+fakeBin,
			"DF3_STOP_WAIT_ITERS=3", "DF3_STOP_WAIT_SLEEP=0.05",
			"DF3_HEALTH_WAIT_ITERS=5", "DF3_HEALTH_WAIT_SLEEP=0.05",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("happy-path cutover failed: %v\n%s", err, out)
		}
		if !gotAuth.Load() {
			t.Fatal("bridge listener did not receive authenticated health check")
		}
		// 1. Verify v2 unit is now cleanly masked -> /dev/null AND backup preserves exact original unit!
		linkTarget, err := os.Readlink(v2UnitPath)
		if err != nil || linkTarget != "/dev/null" {
			t.Fatalf("expected v2 unit masked to /dev/null, got target=%q err=%v", linkTarget, err)
		}
		bakBytes, err := os.ReadFile(filepath.Join(fakeHome, ".local", "state", "df3", "v2-backup", "darkfactory-dispatcher.service"))
		if err != nil || string(bakBytes) != origUnit {
			t.Fatalf("archived v2 backup mismatch: err=%v got=%q", err, bakBytes)
		}
		// 2. Verify curl argv NEVER contained bearer token or -H Authorization!
		argvLogBytes, err := os.ReadFile(curlArgvLog)
		if err != nil {
			t.Fatal(err)
		}
		argvLog := string(argvLogBytes)
		if strings.Contains(argvLog, secretToken) || strings.Contains(argvLog, "Bearer") || strings.Contains(argvLog, "Authorization") {
			t.Fatalf("bearer token leaked in curl argv: %s", argvLog)
		}
		if !strings.Contains(argvLog, "--config -") {
			t.Fatalf("expected curl --config - stdin auth, got argv: %s", argvLog)
		}
	})

	// ── Subtest C: Rogue listener / MainPID mismatch MUST NOT receive bearer credentials! ──
	t.Run("RefusesSendingTokenToUnownedListener", func(t *testing.T) {
		t.Parallel()
		cutoverDir, _, fakeHome, regPath := cutoverFixture(t, true)
		unitDir := filepath.Join(fakeHome, ".config", "systemd", "user")
		if err := os.MkdirAll(unitDir, 0700); err != nil {
			t.Fatal(err)
		}
		origUnit := "[Unit]\nDescription=v2 regular user unit\n[Service]\nExecStart=/bin/true\n"
		if err := os.WriteFile(filepath.Join(unitDir, "darkfactory-dispatcher.service"), []byte(origUnit), 0644); err != nil {
			t.Fatal(err)
		}
		stateDir := filepath.Join(fakeHome, ".local", "state", "df3-live")
		cfgDir := filepath.Join(fakeHome, ".config", "df3")
		_ = os.MkdirAll(stateDir, 0700)
		_ = os.MkdirAll(cfgDir, 0700)
		b, err := book.Open(filepath.Join(stateDir, "book.db"))
		if err != nil {
			t.Fatal(err)
		}
		_ = b.Change(1, "seed", func(x *book.Tx) error {
			x.Put(book.Project{ID: "darkfactory", Name: "Darkfactory", Rank: 1, Slots: 2})
			return nil
		})
		b.Close()
		_ = os.WriteFile(filepath.Join(cfgDir, "bridge.token"), []byte("tok_never_send_to_rogue\n"), 0600)

		var rogueHits atomic.Int32
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rogueHits.Add(1)
			w.WriteHeader(http.StatusOK)
		})}
		go srv.Serve(ln)
		defer srv.Close()

		// Spawn a benign child process that does NOT own ln's socket to use as mismatched MainPID.
		sleeper := exec.CommandContext(t.Context(), "sleep", "30")
		if err := sleeper.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = sleeper.Process.Kill(); _ = sleeper.Wait() }()

		fakeBin := filepath.Join(fakeHome, "fakebin")
		fakeState := filepath.Join(fakeHome, "fakectl-state")
		_ = os.MkdirAll(fakeBin, 0700)
		_ = os.MkdirAll(fakeState, 0700)
		writeFakeSystemctl(t, fakeBin, fakeState, unitDir, filepath.Join(fakeHome, "systemctl.log"))
		_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"), []byte("active\n"), 0600)
		_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.enabled"), []byte("enabled\n"), 0600)
		_ = os.WriteFile(filepath.Join(fakeState, "df3-hilbert-bridge.service.mainpid"), []byte(fmt.Sprintf("%d\n", sleeper.Process.Pid)), 0600)

		cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "cutover-to-df3.sh"),
			"--apply", "--skip-build", "--force",
			"--home", fakeHome, "--registry", regPath, "--tools", toolsDir, "--image", imageID,
			"--bridge-addr", ln.Addr().String())
		cmd.Env = append(os.Environ(),
			"DF3_PREPEND_PATH="+fakeBin,
			"DF3_STOP_WAIT_ITERS=2", "DF3_STOP_WAIT_SLEEP=0.05",
			"DF3_HEALTH_WAIT_ITERS=2", "DF3_HEALTH_WAIT_SLEEP=0.05",
		)
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("cutover must fail when listener MainPID does not own socket:\n%s", out)
		}
		if rogueHits.Load() != 0 {
			t.Fatalf("bearer credentials were sent to unverified listener (%d hits)!", rogueHits.Load())
		}
		v2State, _ := os.ReadFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"))
		if strings.TrimSpace(string(v2State)) != "active" {
			t.Fatalf("v2 dispatcher not auto-restored after listener verification failure: %q", v2State)
		}
	})
}

func TestCutoverL1SandboxPreflightFailsClosedBeforeTouchingV2(t *testing.T) {
	t.Parallel()
	v3Bin, err := filepath.Abs(filepath.Join("..", "..", "bin", "df3"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(v3Bin); err != nil {
		t.Skip("v3/bin/df3 not built yet")
	}
	cutoverDir, _, fakeHome, regPath := cutoverFixture(t, true)
	unitDir := filepath.Join(fakeHome, ".config", "systemd", "user")
	_ = os.MkdirAll(unitDir, 0700)
	v2UnitPath := filepath.Join(unitDir, "darkfactory-dispatcher.service")
	_ = os.WriteFile(v2UnitPath, []byte("[Unit]\nDescription=v2\n"), 0644)

	// Empty tools dir with bogus image ID -> L1 sandbox probe MUST fail BEFORE touching v2!
	brokenTools := filepath.Join(fakeHome, "broken-tools")
	_ = os.MkdirAll(filepath.Join(brokenTools, "go", "bin"), 0700)
	_ = os.MkdirAll(filepath.Join(brokenTools, "node", "bin"), 0700)
	_ = os.WriteFile(filepath.Join(brokenTools, "go", "bin", "go"), []byte("#!/bin/sh\nexit 1\n"), 0755)
	_ = os.WriteFile(filepath.Join(brokenTools, "node", "bin", "node"), []byte("#!/bin/sh\nexit 1\n"), 0755)

	fakeBin := filepath.Join(fakeHome, "fakebin")
	fakeState := filepath.Join(fakeHome, "fakectl-state")
	logFile := filepath.Join(fakeHome, "systemctl.log")
	_ = os.MkdirAll(fakeBin, 0700)
	_ = os.MkdirAll(fakeState, 0700)
	writeFakeSystemctl(t, fakeBin, fakeState, unitDir, logFile)
	_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"), []byte("active\n"), 0600)

	cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "cutover-to-df3.sh"),
		"--apply", "--skip-build", "--force",
		"--home", fakeHome, "--registry", regPath,
		"--tools", brokenTools,
		"--image", "sha256:"+strings.Repeat("0", 64))
	cmd.Env = append(os.Environ(), "DF3_PREPEND_PATH="+fakeBin)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected cutover to fail closed on broken L1 sandbox:\n%s", out)
	}
	ctlLog, _ := os.ReadFile(logFile)
	for _, forbidden := range []string{"stop darkfactory-dispatcher", "disable darkfactory-dispatcher", "mask darkfactory-dispatcher"} {
		if strings.Contains(string(ctlLog), forbidden) {
			t.Fatalf("cutover touched v2 dispatcher (%q) despite failed L1 sandbox preflight!\nlog:\n%s", forbidden, ctlLog)
		}
	}
	v2State, _ := os.ReadFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"))
	if strings.TrimSpace(string(v2State)) != "active" {
		t.Fatalf("v2 dispatcher state changed despite preflight failure: %q", v2State)
	}
}

func TestRollbackRefusesToStartV2WhenDF3FailsToStop(t *testing.T) {
	t.Parallel()
	cutoverDir, err := filepath.Abs(filepath.Join("..", "..", "ops", "cutover"))
	if err != nil {
		t.Fatal(err)
	}

	setupRollbackFixture := func(t *testing.T) (fakeHome, fakeBin, fakeState, unitDir, logFile, bookPath, spoolFile string) {
		t.Helper()
		fakeHome = t.TempDir()
		unitDir = filepath.Join(fakeHome, ".config", "systemd", "user")
		backupDir := filepath.Join(fakeHome, ".local", "state", "df3", "v2-backup")
		stateDir := filepath.Join(fakeHome, ".local", "state", "df3-live")
		spoolDir := filepath.Join(stateDir, "spools", "darkfactory")
		fakeBin = filepath.Join(fakeHome, "fakebin")
		fakeState = filepath.Join(fakeHome, "fakectl-state")
		logFile = filepath.Join(fakeHome, "systemctl.log")
		for _, d := range []string{unitDir, backupDir, stateDir, spoolDir, fakeBin, fakeState} {
			if err := os.MkdirAll(d, 0700); err != nil {
				t.Fatal(err)
			}
		}
		// Masked v2 unit + archived original regular user unit.
		if err := os.Symlink("/dev/null", filepath.Join(unitDir, "darkfactory-dispatcher.service")); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(backupDir, "darkfactory-dispatcher.service"), []byte("[Unit]\nDescription=restored v2\n"), 0600); err != nil {
			t.Fatal(err)
		}
		// Book & spool audit evidence that rollback MUST retain untouched.
		bookPath = filepath.Join(stateDir, "book.db")
		spoolFile = filepath.Join(spoolDir, "ticket.json")
		_ = os.WriteFile(bookPath, []byte("book-evidence-bytes"), 0600)
		_ = os.WriteFile(spoolFile, []byte(`{"id":"audit"}`), 0600)

		writeFakeSystemctl(t, fakeBin, fakeState, unitDir, logFile)
		_ = os.WriteFile(filepath.Join(fakeState, "df3-daemon.service.active"), []byte("active\n"), 0600)
		_ = os.WriteFile(filepath.Join(fakeState, "df3-hilbert-bridge.service.active"), []byte("active\n"), 0600)
		_ = os.WriteFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"), []byte("inactive\n"), 0600)
		return
	}

	// Subtest A1: df3-daemon stop command exits 1 and stays active -> MUST refuse to start v2!
	t.Run("StopCommandFails", func(t *testing.T) {
		t.Parallel()
		fakeHome, fakeBin, fakeState, _, logFile, bookPath, spoolFile := setupRollbackFixture(t)
		_ = os.WriteFile(filepath.Join(fakeState, "df3-daemon.service.refuse_stop"), []byte("1\n"), 0600)

		cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "rollback-to-v2.sh"), "--apply", "--home", fakeHome)
		cmd.Env = append(os.Environ(), "DF3_PREPEND_PATH="+fakeBin, "DF3_STOP_WAIT_ITERS=2", "DF3_STOP_WAIT_SLEEP=0.05")
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("rollback must fail when df3-daemon fails to stop:\n%s", out)
		}
		ctlLog, _ := os.ReadFile(logFile)
		for _, forbidden := range []string{"unmask darkfactory-dispatcher", "enable --now darkfactory-dispatcher", "start darkfactory-dispatcher"} {
			if strings.Contains(string(ctlLog), forbidden) {
				t.Fatalf("rollback attempted %q while df3-daemon was still active!\nlog:\n%s", forbidden, ctlLog)
			}
		}
		v2State, _ := os.ReadFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"))
		if strings.TrimSpace(string(v2State)) == "active" {
			t.Fatal("rollback started v2 while df3-daemon was still active (split brain)!")
		}
		if b, _ := os.ReadFile(bookPath); string(b) != "book-evidence-bytes" {
			t.Fatal("rollback damaged Book")
		}
		if s, _ := os.ReadFile(spoolFile); string(s) != `{"id":"audit"}` {
			t.Fatal("rollback damaged spool")
		}
	})

	// Subtest A2: stop returns 0 but df3-daemon remains active -> poll catches it & refuses to start v2!
	t.Run("UnitStaysActiveAfterStop", func(t *testing.T) {
		t.Parallel()
		fakeHome, fakeBin, fakeState, _, logFile, _, _ := setupRollbackFixture(t)
		_ = os.WriteFile(filepath.Join(fakeState, "df3-daemon.service.stay_active"), []byte("1\n"), 0600)

		cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "rollback-to-v2.sh"), "--apply", "--home", fakeHome)
		cmd.Env = append(os.Environ(), "DF3_PREPEND_PATH="+fakeBin, "DF3_STOP_WAIT_ITERS=2", "DF3_STOP_WAIT_SLEEP=0.05")
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("rollback must fail when df3-daemon stays active after stop:\n%s", out)
		}
		ctlLog, _ := os.ReadFile(logFile)
		if strings.Contains(string(ctlLog), "darkfactory-dispatcher") {
			t.Fatalf("rollback touched v2 while df3-daemon stayed active:\n%s", ctlLog)
		}
	})

	// Subtest B: Both df3 services stop cleanly -> rollback restores archived v2 unit, starts v2, retains Book & spools!
	t.Run("CleanStopRestoresArchivedV2AndRetainsEvidence", func(t *testing.T) {
		t.Parallel()
		fakeHome, fakeBin, fakeState, unitDir, _, bookPath, spoolFile := setupRollbackFixture(t)

		cmd := exec.CommandContext(t.Context(), "bash", filepath.Join(cutoverDir, "rollback-to-v2.sh"), "--apply", "--home", fakeHome)
		cmd.Env = append(os.Environ(), "DF3_PREPEND_PATH="+fakeBin, "DF3_STOP_WAIT_ITERS=3", "DF3_STOP_WAIT_SLEEP=0.05")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("clean rollback failed: %v\n%s", err, out)
		}
		v2Unit := filepath.Join(unitDir, "darkfactory-dispatcher.service")
		st, err := os.Lstat(v2Unit)
		if err != nil || !st.Mode().IsRegular() {
			t.Fatalf("archived v2 regular unit not restored: err=%v st=%v", err, st)
		}
		body, _ := os.ReadFile(v2Unit)
		if string(body) != "[Unit]\nDescription=restored v2\n" {
			t.Fatalf("restored v2 unit content mismatch: %q", body)
		}
		v2State, _ := os.ReadFile(filepath.Join(fakeState, "darkfactory-dispatcher.service.active"))
		if strings.TrimSpace(string(v2State)) != "active" {
			t.Fatalf("v2 dispatcher not active after rollback: %q", v2State)
		}
		if b, _ := os.ReadFile(bookPath); string(b) != "book-evidence-bytes" {
			t.Fatal("rollback did not retain Book")
		}
		if s, _ := os.ReadFile(spoolFile); string(s) != `{"id":"audit"}` {
			t.Fatal("rollback did not retain spools")
		}
		if _, err := os.Stat(filepath.Join(fakeHome, ".local", "state", "df3-live", "STOP")); err != nil {
			t.Fatal("rollback did not leave STOP fence")
		}
	})
}

func TestRealDockerL1SandboxGoPytestNode(t *testing.T) {
	t.Parallel()
	imageID, toolsDir := resolveLiveSandbox(t)
	d := t.TempDir()
	repoDir := filepath.Join(d, "repo")
	if err := os.MkdirAll(repoDir, 0700); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"go.mod":         "module l1check\n\ngo 1.24\n",
		"ok_test.go":     "package l1check\nimport \"testing\"\nfunc TestOK(t *testing.T) {}\n",
		"test_ok.py":     "def test_ok():\n    assert 2 + 2 == 4\n",
		"ok.test.mjs":    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(2+2, 4));\n",
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(repoDir, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	for _, args := range [][]string{{"init", "-b", "main"}, {"add", "."}, {"commit", "-m", "init"}} {
		if _, err := runtime.Git(repoDir, args...); err != nil {
			t.Fatal(err)
		}
	}
	sha, err := runtime.Git(repoDir, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	v3Bin, err := filepath.Abs(filepath.Join("..", "..", "bin", "df3"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(v3Bin); err != nil {
		t.Skip("v3/bin/df3 not built yet")
	}
	spoolDir := filepath.Join(d, "spool")
	if err := os.MkdirAll(spoolDir, 0700); err != nil {
		t.Fatal(err)
	}
	nonceBytes := make([]byte, 16)
	_, _ = rand.Read(nonceBytes)
	ticketPath := filepath.Join(spoolDir, "l1real")
	tk := map[string]any{
		"Runner": v3Bin,
		"Image":  imageID,
		"Tools":  toolsDir,
		"Nonce":  hex.EncodeToString(nonceBytes),
		"Wall":   int64(60 * time.Second),
		"Idle":   int64(60 * time.Second),
		"Job": map[string]any{
			"ID":       "l1real",
			"Role":     "check",
			"Tree":     repoDir,
			"SHA":      sha,
			"ReadOnly": true,
			"Seat":     map[string]string{"Provider": "codex", "Family": "openai", "Model": "gpt-6.3-astra"},
			"Args":     []string{"command", "go vet ./... && go test -count=1 ./... && pytest -q && node --test ok.test.mjs"},
		},
	}
	raw, _ := json.Marshal(tk)
	if err := os.WriteFile(ticketPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), v3Bin, "batch", ticketPath)
	// Strip DOCKER_HOST and isolate HOME to prove rootless Docker socket auto-discovery.
	var env []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "HOME=") || strings.HasPrefix(kv, "DOCKER_HOST=") {
			continue
		}
		env = append(env, kv)
	}
	cmd.Env = append(env, "HOME="+d)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("df3 batch real Docker L1 check failed: %v\n%s", err, out)
	}
	resBytes, err := os.ReadFile(ticketPath + ".result")
	if err != nil {
		t.Fatal(err)
	}
	var res runtime.Result
	if err := json.Unmarshal(resBytes, &res); err != nil {
		t.Fatal(err)
	}
	if res.Verdict != "DONE" || res.Exit != 0 || res.SHA != sha {
		t.Fatalf("real Docker L1 check did not pass: %+v", res)
	}
}
