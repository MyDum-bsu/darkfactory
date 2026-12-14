package runtime

import (
	"df3/internal/book"
	"encoding/json"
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
)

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
