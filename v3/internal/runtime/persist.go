package runtime

import (
	"df3/internal/book"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	// AgyModeInteractivePersist spawns visible interactive `agy -i` inside the
	// project's Herdr Space and instructs Turn 1 to arm `agy-persist:persist_arm`.
	AgyModeInteractivePersist = "interactive_persist"
	// AgyModeHeadlessPersist spawns `agy-persist run` for unattended batch/overnight
	// profiles or automatic wave-rotation fallback on context rot/quota.
	AgyModeHeadlessPersist = "headless_persist"

	// CodexBackendCodex always uses native `codex` CLI + Linux bwrap sandbox.
	CodexBackendCodex = "codex"
	// CodexBackendPi routes eligible non-persistent Codex seats through `pi-codex`
	// while preserving native `codex` + bwrap whenever persistent Codex or strict
	// workspace-write sandboxing is required.
	CodexBackendPi = "pi"
	// CodexBackendAuto automatically routes non-persistent Codex seats through
	// `pi-codex` when available and falls back to native `codex` + bwrap otherwise.
	CodexBackendAuto = "auto"

	// CodexModePi marks Herdr terminal launches routed through `pi-codex`.
	CodexModePi = "pi-codex"
)

// ValidCodexBackend reports whether mode is empty or a supported Codex backend policy.
func ValidCodexBackend(mode string) bool {
	return mode == "" || mode == CodexBackendCodex || mode == CodexBackendPi || mode == CodexBackendAuto
}

// RequiresNativeCodex reports whether j requires full native `codex` CLI + Linux
// bwrap workspace-write sandboxing instead of single-shot `pi-codex`.
// Without confirmed external isolation (cfg.ExternalSandbox == true), NEVER route
// hardened profile seats OR any workspace-write seat onto `pi-codex`.
func RequiresNativeCodex(j Job, cfg Interactive) bool {
	if j.Effort == "persistent" {
		return true
	}
	if !cfg.ExternalSandbox {
		if j.Profile == book.ProfileHardened {
			return true
		}
		if !j.ReadOnly || j.Role == "worker" {
			return true
		}
	}
	if j.Role == "worker" && (j.ScopeMode == "strict" || j.Profile == book.ProfileHardened || j.Profile == book.ProfileResearch) {
		return true
	}
	return false
}

// IsAutoPiCodexEligible reports whether j is a non-persistent Codex seat eligible
// for automatic routing through `pi-codex` under `codex_backend: "auto"`.
func IsAutoPiCodexEligible(j Job, cfg Interactive) bool {
	if RequiresNativeCodex(j, cfg) {
		return false
	}
	if j.ReadOnly {
		return true
	}
	return cfg.ExternalSandbox && j.Profile == book.ProfileQuick && j.ScopeMode != "strict"
}

func validExecName(bin string) bool {
	return bin == "" || !strings.ContainsAny(bin, "\x00\n\r\t ")
}

// ResolvePiCodexBin locates an executable `pi-codex` wrapper binary.
func ResolvePiCodexBin(configured string) (string, bool) {
	bin := strings.TrimSpace(configured)
	if !validExecName(bin) {
		return "", false
	}
	checkFile := func(p string) bool {
		st, err := os.Stat(p)
		return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0111 != 0
	}
	if bin != "" {
		if filepath.IsAbs(bin) {
			if checkFile(bin) {
				return bin, true
			}
			return "", false
		}
		if found, err := exec.LookPath(bin); err == nil {
			return found, true
		}
		return "", false
	}
	if found, err := exec.LookPath("pi-codex"); err == nil {
		return found, true
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cand := filepath.Join(home, ".agents", "bin", "pi-codex")
		if checkFile(cand) {
			return cand, true
		}
	}
	return "", false
}

// ResolveCodexBackend decides whether a Codex-provider job routes through `pi-codex`
// or preserves native `codex` CLI + Linux bwrap sandbox, enforcing fail-closed validation.
func ResolveCodexBackend(j Job, cfg Interactive) (usePi bool, piBin string, err error) {
	if !ValidCodexBackend(j.CodexBackend) || !ValidCodexBackend(cfg.CodexBackend) || !validExecName(cfg.PiCodexBin) {
		return false, "", book.ErrDenied
	}
	policy := cfg.CodexBackend
	explicitJob := false
	if j.CodexBackend != "" {
		policy = j.CodexBackend
		explicitJob = true
	}
	if policy == "" {
		policy = CodexBackendCodex
	}
	switch policy {
	case CodexBackendCodex:
		return false, "", nil
	case CodexBackendPi:
		if RequiresNativeCodex(j, cfg) {
			if explicitJob {
				return false, "", book.ErrDenied
			}
			return false, "", nil
		}
		resolved, ok := ResolvePiCodexBin(cfg.PiCodexBin)
		if !ok {
			return false, "", book.ErrDenied
		}
		return true, resolved, nil
	case CodexBackendAuto:
		if !IsAutoPiCodexEligible(j, cfg) {
			return false, "", nil
		}
		resolved, ok := ResolvePiCodexBin(cfg.PiCodexBin)
		if !ok {
			return false, "", nil
		}
		return true, resolved, nil
	default:
		return false, "", book.ErrDenied
	}
}

func hasSpecReviewsAncestor(cleanAbs string) bool {
	parts := strings.Split(filepath.ToSlash(cleanAbs), "/")
	for i := 1; i < len(parts)-1; i++ {
		if parts[i] == "spec-reviews" {
			rel := strings.Join(parts[i+1:], "/")
			return rel != "" && filepath.IsLocal(filepath.FromSlash(rel))
		}
	}
	return false
}

func validateSpecSnapshotMountPath(raw string) (string, error) {
	if raw == "" || strings.TrimSpace(raw) != raw || strings.ContainsAny(raw, "\x00\n\r") {
		return "", book.ErrDenied
	}
	if !filepath.IsAbs(raw) || filepath.Clean(raw) != raw {
		return "", book.ErrDenied
	}
	for _, seg := range strings.Split(filepath.ToSlash(raw), "/") {
		if seg == ".." {
			return "", book.ErrDenied
		}
	}
	if !hasSpecReviewsAncestor(raw) {
		return "", book.ErrDenied
	}
	linfo, err := os.Lstat(raw)
	if err != nil || linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return "", book.ErrDenied
	}
	realPath, err := filepath.EvalSymlinks(raw)
	if err != nil || realPath != raw || !hasSpecReviewsAncestor(realPath) {
		return "", book.ErrDenied
	}
	lcPath := strings.ToLower(filepath.ToSlash(realPath))
	lcBase := strings.ToLower(filepath.Base(realPath))
	if lcPath == "/etc/shadow" || lcPath == "/etc/gshadow" || lcPath == "/etc/hilbert" || strings.HasPrefix(lcPath, "/etc/hilbert/") ||
		strings.Contains(lcPath, "/.ssh/") || strings.HasSuffix(lcPath, "/.ssh") ||
		lcBase == ".env" || strings.HasPrefix(lcBase, ".env.") || strings.HasSuffix(lcBase, ".env") ||
		lcBase == "book.db" || strings.HasPrefix(lcBase, "book.db-") {
		return "", book.ErrDenied
	}
	return realPath, nil
}

func specCriticRoBindExtras(j Job) ([]string, error) {
	var extras []string
	seen := make(map[string]bool, 2)
	for _, raw := range []string{j.SpecSnapshotPath, j.PlanSnapshotPath} {
		if raw == "" {
			continue
		}
		validPath, err := validateSpecSnapshotMountPath(raw)
		if err != nil {
			return nil, err
		}
		if !seen[validPath] {
			seen[validPath] = true
			extras = append(extras, validPath)
		}
	}
	return extras, nil
}

func buildPiCodexArgv(bin string, j Job, effort, prompt string) ([]string, error) {
	argv := []string{
		bin,
		"--model", j.Seat.Family + "/" + j.Seat.Model,
		"--thinking", effort,
		"--cwd", j.Tree,
	}
	if j.ReadOnly {
		if j.Profile == book.ProfileHardened {
			// Spec §2.2: bwrap-ro is authorized strictly for non-hardened read-only
			// review roles. Hardened read-only jobs (only reachable under ExternalSandbox)
			// remain confined to legacy strict read-only tools with no bash and no interactive TUI.
			argv = append(argv, "--sandbox", "read-only", "--tools", "read,grep,find,ls")
		} else {
			// OS-level Linux bwrap --ro-bind sandbox with native interactive Pi TUI and
			// read-only inspection tools + bash (for git diff and DF3_RUN_RECEIPT exchange;
			// write/edit remain forbidden fail-closed).
			argv = append(argv, "--sandbox", "bwrap-ro", "--interactive", "--tools", "read,grep,find,ls,bash")
			if j.Role == "spec_critic" {
				extras, err := specCriticRoBindExtras(j)
				if err != nil {
					return nil, err
				}
				for _, p := range extras {
					argv = append(argv, "--ro-bind-extra", p)
				}
			}
		}
	}
	argv = append(argv, "--", prompt)
	return argv, nil
}

const (
	defaultWaveTimeoutSeconds = 3600  // 60m
	defaultMaxWaves           = 10
	defaultWallBudgetSeconds  = 14400 // 4h
	defaultMaxContinuations   = 5
)

// ValidAgyMode reports whether mode is empty or a supported AGY execution mode.
func ValidAgyMode(mode string) bool {
	return mode == "" || mode == AgyModeInteractivePersist || mode == AgyModeHeadlessPersist
}

// EffectiveAgyMode resolves the effective AGY worker execution mode with fail-closed validation.
func EffectiveAgyMode(jobMode, cfgMode string) (string, error) {
	if !ValidAgyMode(jobMode) || !ValidAgyMode(cfgMode) {
		return "", book.ErrDenied
	}
	if jobMode != "" {
		return jobMode, nil
	}
	if cfgMode != "" {
		return cfgMode, nil
	}
	return AgyModeInteractivePersist, nil
}

func buildAgyInteractiveArgv(j Job, effort, prompt string) []string {
	settings, _ := json.Marshal(map[string]any{
		"useG1Credits":      false,
		"trustedWorkspaces": []string{j.Tree},
	})
	return []string{
		"agy",
		"--model", j.Seat.Model,
		"--effort", effort,
		"--dangerously-skip-permissions",
		"--settings", string(settings),
		"-i", prompt,
	}
}

func buildAgyHeadlessPersistArgv(j Job, cfg Interactive, effort, prompt string) ([]string, error) {
	verifyCmd := strings.TrimSpace(j.VerifyCmd)
	if verifyCmd == "" && len(j.Deliverables) == 0 {
		return nil, book.ErrDenied
	}
	if verifyCmd != "" && !book.Clean(verifyCmd) {
		return nil, book.ErrDenied
	}
	for _, d := range j.Deliverables {
		if !validPath(d) {
			return nil, book.ErrDenied
		}
	}
	bin := strings.TrimSpace(cfg.AgyPersistBin)
	if bin == "" {
		bin = "agy-persist"
	}
	if strings.ContainsAny(bin, "\x00\n\r\t ") {
		return nil, book.ErrDenied
	}
	waveTimeoutSec := j.WaveTimeoutSeconds
	if waveTimeoutSec <= 0 {
		waveTimeoutSec = defaultWaveTimeoutSeconds
	}
	if waveTimeoutSec > 4*3600 {
		return nil, book.ErrDenied
	}
	maxWaves := j.MaxWaves
	if maxWaves <= 0 {
		maxWaves = defaultMaxWaves
	}
	if maxWaves > 50 {
		return nil, book.ErrDenied
	}
	wallBudgetSec := j.WallBudgetSeconds
	if wallBudgetSec <= 0 {
		wallBudgetSec = defaultWallBudgetSeconds
	}
	if wallBudgetSec > 24*3600 {
		return nil, book.ErrDenied
	}
	maxCont := j.MaxContinuations
	if maxCont <= 0 {
		maxCont = defaultMaxContinuations
	}
	if maxCont > 30 {
		return nil, book.ErrDenied
	}

	argv := []string{
		bin, "run",
		"--name", j.Task + "-" + j.ID,
		"--cwd", j.Tree,
		"--model", j.Seat.Model,
		"--effort", effort,
		"--wave-timeout", (time.Duration(waveTimeoutSec) * time.Second).String(),
		"--max-waves", strconv.Itoa(maxWaves),
		"--wall-budget", (time.Duration(wallBudgetSec) * time.Second).String(),
		"--max-continuations-per-wave", strconv.Itoa(maxCont),
		"--yolo",
	}
	if verifyCmd != "" {
		argv = append(argv, "--verify", verifyCmd)
	}
	for _, d := range j.Deliverables {
		argv = append(argv, "--deliverable", d)
	}
	argv = append(argv, "--goal", prompt)
	return argv, nil
}
