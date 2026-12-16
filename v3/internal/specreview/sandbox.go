package specreview

import (
	"bufio"
	"bytes"
	"context"
	"df3/internal/fault"
	"df3/internal/runtime"
	"df3/internal/strict"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// TerminalInfo is the subset of `hc get --json` inspected by the Stage 3 controller.
type TerminalInfo struct {
	Address string            `json:"address"`
	Name    string            `json:"name"`
	Cwd     string            `json:"cwd"`
	State   string            `json:"state"`
	PID     int               `json:"pid"`
	Argv    []string          `json:"argv"`
	Labels  map[string]string `json:"labels"`
}

// HerdrRPC abstracts native `hc` RPC calls (never shelling out to `hc-space`).
type HerdrRPC interface {
	RunTerminal(ctx context.Context, params map[string]any) (address string, pid int, err error)
	Inspect(ctx context.Context, target string) (TerminalInfo, error)
	ReadScreen(ctx context.Context, address string) ([]byte, error)
	KeepOff(ctx context.Context, address string) error
	Kill(ctx context.Context, address string) error
}

// NativeHerdrRPC talks directly to Herdr Core via `hc connect` JSON-RPC 2.0 and `hc` CLI.
type NativeHerdrRPC struct {
	HCBin string // defaults to "hc"
}

func (n NativeHerdrRPC) bin() string {
	if strings.TrimSpace(n.HCBin) != "" {
		return n.HCBin
	}
	return "hc"
}

func (n NativeHerdrRPC) hcCmd(ctx context.Context, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, n.bin(), args...)
	for _, k := range []string{"PATH", "HOME", "LANG", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "HC_SESSION", "HC_SCOPE", "HC_CONTEXT", "HERDR_CONTEXT", "TERM"} {
		if v, ok := os.LookupEnv(k); ok {
			c.Env = append(c.Env, k+"="+v)
		}
	}
	return c
}

// RunTerminal spawns a visible Herdr tab via native `terminal.run` JSON-RPC 2.0.
func (n NativeHerdrRPC) RunTerminal(ctx context.Context, params map[string]any) (string, int, error) {
	rpcCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	var in bytes.Buffer
	reqs := []struct {
		method string
		params map[string]any
	}{
		{"hello", map[string]any{"generation": 1}},
		{"terminal.run", params},
	}
	for i, req := range reqs {
		if err := json.NewEncoder(&in).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      i + 1,
			"method":  req.method,
			"params":  req.params,
		}); err != nil {
			return "", 0, err
		}
	}
	c := n.hcCmd(rpcCtx, "connect")
	w, err := c.StdinPipe()
	if err != nil {
		return "", 0, err
	}
	r, err := c.StdoutPipe()
	if err != nil {
		return "", 0, err
	}
	if err := c.Start(); err != nil {
		return "", 0, fault.New("HERDR_CONNECT", "Verify hc is installed and the enrolled Core is available")
	}
	defer func() { _ = w.Close(); cancel(); _ = c.Wait() }()
	if _, err := in.WriteTo(w); err != nil {
		return "", 0, fault.New("HERDR_CONNECT", "Failed to send terminal.run request to Herdr Core")
	}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 8192), 2<<20)
	for sc.Scan() {
		line := sc.Bytes()
		var resp struct {
			ID     int
			Result json.RawMessage
			Error  *struct{ Data struct{ Kind string } }
		}
		if len(line) == 0 || strict.Decode(line, &resp) != nil {
			continue
		}
		if resp.Error != nil {
			return "", 0, fault.New("HERDR_SPAWN", "Herdr Core rejected terminal.run: "+resp.Error.Data.Kind)
		}
		if resp.ID == 2 {
			var b struct {
				Address string `json:"address"`
				PID     int    `json:"pid"`
			}
			if strict.Decode(resp.Result, &b) == nil && b.Address != "" {
				return b.Address, b.PID, nil
			}
		}
	}
	return "", 0, fault.New("HERDR_PROTOCOL", "Missing acknowledgement for terminal.run")
}

func (n NativeHerdrRPC) hcRun(ctx context.Context, timeout time.Duration, args ...string) ([]byte, error) {
	cCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := n.hcCmd(cCtx, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fault.New("HERDR_RPC", "Native hc command failed")
	}
	return out, nil
}

func (n NativeHerdrRPC) Inspect(ctx context.Context, target string) (TerminalInfo, error) {
	raw, err := n.hcRun(ctx, 5*time.Second, "get", "--json", "--", target)
	if err != nil {
		return TerminalInfo{}, err
	}
	var info TerminalInfo
	if strict.Decode(raw, &info) != nil {
		return TerminalInfo{}, fault.New("HERDR_INSPECT", "Invalid JSON from hc get")
	}
	return info, nil
}

func (n NativeHerdrRPC) ReadScreen(ctx context.Context, address string) ([]byte, error) {
	return n.hcRun(ctx, 5*time.Second, "read", "--json", "--lines", "0", "--", address)
}

func (n NativeHerdrRPC) KeepOff(ctx context.Context, address string) error {
	_, err := n.hcRun(ctx, 4*time.Second, "keep", "--off", "--json", "--", address)
	return err
}

func (n NativeHerdrRPC) Kill(ctx context.Context, address string) error {
	_, err := n.hcRun(ctx, 5*time.Second, "kill", "--json", "--", address)
	return err
}

// SandboxSpec holds the paths and adapter configuration for building a read-only
// OS-sandboxed Stage 3 reviewer command.
type SandboxSpec struct {
	Seat             runtime.Seat
	Repo             string
	StagedTranscript string
	StagedPrompt     string
	TmpHome          string
	TmpOutDir        string
	OutFile          string
	PromptText       string
	PiCodexBin       string
	BwrapBin         string
	SkipBinLookup    bool // for pure unit tests asserting argv structure
}

// BuildSandboxArgv constructs the OS-level read-only sandboxed argv for any Stage 3 seat:
// - openai: `pi-codex --sandbox bwrap-ro` with `--ro-bind-extra` for staged files
// - devin/anthropic and google (agy): controller `bwrap --ro-bind` wrapper with
//   RO repo, RO staged 0600 transcript, isolated /tmp home, and zero host writeback.
func BuildSandboxArgv(spec SandboxSpec) ([]string, error) {
	if !spec.Seat.Valid() || !spec.Seat.Eligible("spec_review") {
		return nil, fault.New("SANDBOX_SEAT", "Seat is not eligible for spec_review")
	}
	if !filepath.IsAbs(spec.Repo) || !filepath.IsAbs(spec.StagedTranscript) || !filepath.IsAbs(spec.TmpHome) {
		return nil, fault.New("SANDBOX_PATHS", "Sandbox repo, staged transcript, and isolated home must be absolute paths")
	}

	if spec.Seat.Family == "openai" {
		piBin := strings.TrimSpace(spec.PiCodexBin)
		if !spec.SkipBinLookup {
			resolved, ok := runtime.ResolvePiCodexBin(piBin)
			if !ok {
				return nil, fault.New("SANDBOX_UNAVAILABLE", "pi-codex binary is required for OpenAI Stage 3 bwrap-ro sandboxing")
			}
			piBin = resolved
		} else if piBin == "" {
			piBin = "pi-codex"
		}
		argv := []string{
			piBin,
			"--model", spec.Seat.Family + "/" + spec.Seat.Model,
			"--thinking", "high",
			"--cwd", spec.Repo,
			"--sandbox", "bwrap-ro",
			"--ro-bind-extra", spec.StagedTranscript,
		}
		if spec.StagedPrompt != "" {
			argv = append(argv, "--ro-bind-extra", spec.StagedPrompt)
		}
		argv = append(argv, "--tools", "read,grep,find,ls,bash", "--", spec.PromptText)
		return argv, nil
	}

	// Non-OpenAI adapters (devin, anthropic, google/agy) MUST run under controller bwrap --ro-bind.
	bwrap := strings.TrimSpace(spec.BwrapBin)
	if !spec.SkipBinLookup {
		if bwrap == "" {
			found, err := exec.LookPath("bwrap")
			if err != nil {
				return nil, fault.New("SANDBOX_UNAVAILABLE", "Linux bubblewrap (bwrap) is required for read-only Stage 3 sandboxing")
			}
			bwrap = found
		} else if _, err := os.Stat(bwrap); err != nil {
			return nil, fault.New("SANDBOX_UNAVAILABLE", "Configured bwrap binary is missing")
		}
	} else if bwrap == "" {
		bwrap = "bwrap"
	}

	var inner []string
	switch spec.Seat.Provider {
	case "devin":
		base := map[string]string{
			"swe-2.1":         "swe-2-1",
			"claude-opus-5.5": "claude-opus-5-5",
		}[spec.Seat.Model]
		if base == "" {
			return nil, fault.New("SANDBOX_UNSUPPORTED", "Unsupported devin model for Stage 3")
		}
		inner = []string{
			"devin",
			"--model", base + "-high",
			"--process-model", "in-process",
			"--permission-mode", "smart",
			"--respect-workspace-trust", "false",
			"--", spec.PromptText,
		}
	case "agy":
		inner = []string{
			"agy",
			"--model", spec.Seat.Model,
			"--effort", "high",
			"--dangerously-skip-permissions",
			"-p", spec.PromptText,
		}
	case "pi":
		inner = []string{
			"pi",
			"--no-session",
			"--print",
			"--mode", "text",
			"--model", spec.Seat.Family + "/" + spec.Seat.Model,
			"--thinking", "high",
			"--tools", "read,grep,find,ls",
			"--", spec.PromptText,
		}
	default:
		return nil, fault.New("SANDBOX_UNSUPPORTED", "Adapter cannot enforce read-only Stage 3 execution")
	}

	argv := []string{
		bwrap,
		"--unshare-pid",
		"--die-with-parent",
		"--new-session",
		"--ro-bind", "/", "/",
		"--dev", "/dev",
		"--proc", "/proc",
		"--tmpfs", "/tmp",
		"--bind", spec.TmpHome, spec.TmpHome,
	}
	if spec.TmpOutDir != "" {
		argv = append(argv, "--bind", spec.TmpOutDir, spec.TmpOutDir)
	}
	argv = append(argv,
		"--ro-bind", spec.Repo, spec.Repo,
		"--ro-bind", spec.StagedTranscript, spec.StagedTranscript,
	)
	if spec.StagedPrompt != "" {
		argv = append(argv, "--ro-bind", spec.StagedPrompt, spec.StagedPrompt)
	}
	argv = append(argv,
		"--chdir", spec.Repo,
		"--setenv", "HOME", spec.TmpHome,
		"--",
	)
	argv = append(argv, inner...)
	return argv, nil
}

// BuildHerdrRunParams constructs the native `hc` RPC `terminal.run` parameters
// implementing the exact Herdr Space visibility contract (herdr.space, space, keep: true).
func BuildHerdrRunParams(spaceID, project, caseID, runID, repo, machine, tabTitle string, argv []string, env map[string]string) (map[string]any, error) {
	if !runtime.ValidSpaceID(spaceID) {
		return nil, fault.New("HERDR_SPACE_MISSING", "Valid enrolled Herdr Space ID is required for Stage 3 visibility")
	}
	if len(argv) == 0 {
		return nil, fault.New("HERDR_ARGV", "Empty sandbox command argv")
	}
	labels := map[string]string{
		"herdr.space": spaceID,
		"space":       spaceID,
		"herdr.tab":   tabTitle,
		"df3.role":    "spec_review",
		"df3.project": project,
		"df3.case":    caseID,
		"df3.run":     runID,
	}
	params := map[string]any{
		"cwd":       repo,
		"argv":      argv,
		"env":       env,
		"name":      runID,
		"no_parent": true,
		"no_notify": true,
		"labels":    labels,
		"keep":      true,
	}
	if strings.TrimSpace(machine) != "" {
		params["on"] = strings.TrimSpace(machine)
	}
	return params, nil
}

// ExecuteRequest carries all inputs needed by an Executor to run a blind Stage 3 review.
type ExecuteRequest struct {
	Project     string
	CaseID      string
	Round       int
	RunID       string
	SpaceID     string
	Repo        string
	Machine     string
	PiCodexBin  string
	BwrapBin    string
	Seat        runtime.Seat
	Prompt      string
	SessionRaw  []byte
	WallTimeout time.Duration
}

// Executor runs the sandboxed Stage 3 blind reviewer and returns its parsed output.
type Executor interface {
	Execute(ctx context.Context, req ExecuteRequest) (ReviewOutput, string, error)
}

// HerdrExecutor executes Stage 3 blind reviews inside a visible native Herdr tab
// with OS-level bwrap read-only sandboxing and strict `keep --off` -> `kill` cleanup.
type HerdrExecutor struct {
	RPC           HerdrRPC
	PollInterval  time.Duration
	SkipBinLookup bool
}

func (e HerdrExecutor) Execute(ctx context.Context, req ExecuteRequest) (ReviewOutput, string, error) {
	rpc := e.RPC
	if rpc == nil {
		rpc = NativeHerdrRPC{}
	}
	poll := e.PollInterval
	if poll <= 0 {
		poll = 500 * time.Millisecond
	}
	wall := req.WallTimeout
	if wall <= 0 {
		wall = 20 * time.Minute
	}

	// Stage 0600 transcript and isolated /tmp home in a private 0700 directory under /tmp.
	stageDir, err := os.MkdirTemp("", "df3-sr-stage-*")
	if err != nil {
		return ReviewOutput{}, "", fault.Wrap("STAGE_DIR", "Failed to create private staging dir", err)
	}
	defer os.RemoveAll(stageDir)
	_ = os.Chmod(stageDir, 0700)

	tmpHome := filepath.Join(stageDir, "home")
	tmpOutDir := filepath.Join(stageDir, "out")
	if err := os.MkdirAll(tmpHome, 0700); err != nil {
		return ReviewOutput{}, "", err
	}
	if err := os.MkdirAll(tmpOutDir, 0700); err != nil {
		return ReviewOutput{}, "", err
	}

	stagedTranscript := filepath.Join(stageDir, "transcript_full.jsonl")
	if err := writeAtomic0600(stagedTranscript, req.SessionRaw); err != nil {
		return ReviewOutput{}, "", fault.Wrap("STAGE_TRANSCRIPT", "Failed to stage 0600 transcript", err)
	}
	outFile := filepath.Join(tmpOutDir, "verdict.json")
	promptWithPaths := fmt.Sprintf("%s\n\nStaged read-only session transcript path: %s\nWrite your final JSON verdict object to %s (and print it as the final JSON object on stdout).\n",
		req.Prompt, stagedTranscript, outFile)
	stagedPrompt := filepath.Join(stageDir, "prompt.txt")
	if err := writeAtomic0600(stagedPrompt, []byte(promptWithPaths)); err != nil {
		return ReviewOutput{}, "", fault.Wrap("STAGE_PROMPT", "Failed to stage 0600 prompt", err)
	}

	argv, err := BuildSandboxArgv(SandboxSpec{
		Seat:             req.Seat,
		Repo:             req.Repo,
		StagedTranscript: stagedTranscript,
		StagedPrompt:     stagedPrompt,
		TmpHome:          tmpHome,
		TmpOutDir:        tmpOutDir,
		OutFile:          outFile,
		PromptText:       promptWithPaths,
		PiCodexBin:       req.PiCodexBin,
		BwrapBin:         req.BwrapBin,
		SkipBinLookup:    e.SkipBinLookup,
	})
	if err != nil {
		return ReviewOutput{}, "", err
	}

	tabTitle := fmt.Sprintf("SpecReview %s R%d · %s/%s", req.CaseID, req.Round, req.Seat.Provider, req.Seat.Model)
	env := map[string]string{
		"HOME":                 tmpHome,
		"GIT_TERMINAL_PROMPT":  "0",
		"GIT_CONFIG_NOSYSTEM":  "1",
		"GIT_CONFIG_GLOBAL":    "/dev/null",
		"DF3_SPEC_REVIEW_OUT":  outFile,
		"DF3_SPEC_REVIEW_CASE": req.CaseID,
	}
	params, err := BuildHerdrRunParams(req.SpaceID, req.Project, req.CaseID, req.RunID, req.Repo, req.Machine, tabTitle, argv, env)
	if err != nil {
		return ReviewOutput{}, "", err
	}

	runCtx, cancel := context.WithTimeout(ctx, wall)
	defer cancel()

	addr, _, err := rpc.RunTerminal(runCtx, params)
	if err != nil {
		return ReviewOutput{}, tabTitle, err
	}

	// Always call hc keep --off BEFORE hc kill on cleanup.
	defer func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_ = rpc.KeepOff(cleanCtx, addr)
		_ = rpc.Kill(cleanCtx, addr)
	}()

	tick := time.NewTicker(poll)
	defer tick.Stop()
	for {
		info, err := rpc.Inspect(runCtx, addr)
		if err != nil {
			return ReviewOutput{}, tabTitle, fault.Wrap("HERDR_INSPECT", "Lost visibility of Stage 3 Herdr terminal", err)
		}
		if info.State == "finished" {
			break
		}
		select {
		case <-runCtx.Done():
			return ReviewOutput{}, tabTitle, fault.New("SPEC_REVIEW_TIMEOUT", "Stage 3 blind review timed out")
		case <-tick.C:
		}
	}

	// Prefer explicit isolated verdict.json written by the reviewer; fall back to Herdr screen JSON.
	var rawOut []byte
	if b, err := os.ReadFile(outFile); err == nil && len(bytes.TrimSpace(b)) > 0 {
		rawOut = b
	} else {
		screen, err := rpc.ReadScreen(context.Background(), addr)
		if err != nil {
			return ReviewOutput{}, tabTitle, fault.New("SPEC_REVIEW_OUTPUT", "Stage 3 reviewer exited without producing a verdict")
		}
		rawOut = extractJSONObject(screen)
	}

	parsed, err := ParseReviewOutput(rawOut)
	if err != nil {
		return ReviewOutput{}, tabTitle, err
	}
	return parsed, tabTitle, nil
}

// extractJSONObject extracts the last top-level JSON object from terminal output.
func extractJSONObject(raw []byte) []byte {
	s := bytes.TrimSpace(raw)
	// If hc read --json wrapped screen text in JSON, unwrap common "text"/"screen" field.
	var wrapped struct {
		Text   string `json:"text"`
		Screen string `json:"screen"`
		Output string `json:"output"`
	}
	if json.Unmarshal(s, &wrapped) == nil {
		for _, cand := range []string{wrapped.Text, wrapped.Screen, wrapped.Output} {
			if strings.TrimSpace(cand) != "" {
				s = []byte(cand)
				break
			}
		}
	}
	end := bytes.LastIndexByte(s, '}')
	if end < 0 {
		return s
	}
	depth := 0
	inStr := false
	esc := false
	for i := end; i >= 0; i-- {
		c := s[i]
		if esc {
			esc = false
			continue
		}
		if c == '"' {
			inStr = !inStr
			continue
		}
		if inStr {
			if c == '\\' {
				esc = true
			}
			continue
		}
		if c == '}' {
			depth++
		} else if c == '{' {
			depth--
			if depth == 0 {
				return s[i : end+1]
			}
		}
	}
	return s
}
