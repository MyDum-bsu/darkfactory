package runtime

import (
	"bytes"
	"context"
	"crypto/rand"
	"df3/internal/book"
	"df3/internal/strict"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

func Git(dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	c := exec.CommandContext(ctx, "git", append([]string{"-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "commit.gpgsign=false"}, args...)...)
	c.Dir = dir
	c.Env = []string{"PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0", "GIT_AUTHOR_NAME=Factory", "GIT_COMMITTER_NAME=Factory", "GIT_AUTHOR_EMAIL=factory@localhost", "GIT_COMMITTER_EMAIL=factory@localhost"}
	b, e := c.Output()
	return strings.TrimSpace(string(b)), e
}
func Clean(tree, sha string) bool {
	top, e := Git(tree, "rev-parse", "--show-toplevel")
	if e != nil || top != tree {
		return false
	}
	head, e := Git(tree, "rev-parse", "HEAD")
	if e != nil || head != sha {
		return false
	}
	status, e := Git(tree, "status", "--porcelain", "--ignored")
	return e == nil && status == ""
}

// WithinScope checks committed changes as well as proposed patches, so an
// enrolled site driver cannot bypass the controller's path and mode rules.
func WithinScope(tree, base, sha string, scope []string) bool {
	raw, e := Git(tree, "diff", "--raw", "-z", "--no-renames", base, sha)
	if e != nil {
		return false
	}
	if raw == "" {
		return true
	}
	return safeNames([]byte(raw), scope)
}
func Hygiene(tree, base, sha string) bool {
	if !Clean(tree, sha) || !WithinScope(tree, base, sha, nil) {
		return false
	}
	diff, e := Git(tree, "diff", "--no-ext-diff", "--no-textconv", base, sha)
	if e != nil || strings.Contains(diff, "Binary files") || book.Sensitive(diff) {
		return false
	}
	return ModelsAllowed(diff)
}
func ModelsAllowed(text string) bool {
	for _, line := range strings.FieldsFunc(strings.ToLower(text), func(r rune) bool { return !strings.ContainsRune("abcdefghijklmnopqrstuvwxyz0123456789.-", r) }) {
		line = strings.TrimRight(line, ".")
		if strings.HasPrefix(line, "gpt-") || strings.HasPrefix(line, "claude-") || strings.HasPrefix(line, "gemini-") {
			valid := false
			for _, s := range pool {
				if s.Model == line {
					valid = true
				}
			}
			if !valid {
				return false
			}
		}
	}
	return true
}

type Step struct {
	Title, Field, Stack, Exception string
	Model                          Seat
	Priority                       int
	Deps                           []int
}
type Job struct {
	MaxCostMicro                                    int
	Scope                                           []string
	Pool                                            []Seat
	Diff                                            string
	Checks                                          []book.Check
	ID, Role, Tree, SHA, Effort, DataOnly, Feedback string
	Seat                                            Seat
	ReadOnly                                        bool
	Args                                            []string
}
type Result struct {
	QuotaKnown                                bool
	ID, SHA, Verdict, Finding, Patch, Nonce   string
	Steps                                     []Step
	TokensIn, TokensOut, CostMicro, Remaining int
	Output                                    string
	Exit                                      int
	CPU, MiB                                  int64
}
type Adapter interface {
	Call(context.Context, Job) (Result, error)
}

// Gateway is an explicitly enrolled isolation boundary. Only this executable sees job data.
type Gateway struct {
	Binary, Dir, Space, Runner, Tools, Socket, Image string
	Scope                                            []string
	ExternalIsolation                                bool
	Idle, Wall                                       time.Duration
}
type ticket struct {
	Job                                        Job
	Runner, Space, Nonce, Tools, Socket, Image string
	Scope                                      []string
	ExternalIsolation                          bool
	Idle, Wall                                 time.Duration
}

func (g Gateway) Call(ctx context.Context, j Job) (Result, error) {
	if !j.Seat.Valid() || !filepath.IsAbs(g.Runner) || !regexp.MustCompile(`^[a-z0-9_-]{1,32}$`).MatchString(j.ID) {
		return Result{}, book.ErrDenied
	}
	path := filepath.Join(g.Dir, j.ID)
	j.Scope = g.Scope
	nonce := rand.Text()
	b, e := json.Marshal(ticket{Job: j, Runner: g.Runner, Idle: g.Idle, Wall: g.Wall, Space: g.Space, Nonce: nonce, Scope: g.Scope, Tools: g.Tools, Socket: g.Socket, Image: g.Image, ExternalIsolation: g.ExternalIsolation})
	if e != nil {
		return Result{}, e
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		return Result{}, book.ErrDenied
	}
	if e = Atomic(path, b); e != nil {
		return Result{}, e
	}
	cmd := exec.CommandContext(ctx, "hc", "run", "--timeout", fmt.Sprint(int(g.Wall.Seconds())+30), "--no-parent", "--no-notify", "--name", j.ID, "--label", "df3.run="+nonce, "--cwd", j.Tree, "--label", "herdr.space="+g.Space, "--label", "herdr.tab="+j.ID, "--", g.Binary, "tab", path)
	err := cmd.Run()
	r, e := Receipt(path)
	if err != nil && e != nil {
		return r, err
	}
	return r, e
}
func Receipt(path string) (r Result, e error) {
	b, e := os.ReadFile(path + ".result")
	if e != nil {
		return r, e
	}
	e = strict.Decode(b, &r)
	var t ticket
	raw, err := os.ReadFile(path)
	if e == nil && (err != nil || strict.Decode(raw, &t) != nil || t.Nonce == "" || r.Nonce != t.Nonce || t.Job.ID != r.ID || r.ID != filepath.Base(path)) {
		e = book.ErrDenied
	}
	return
}
func panel(j Job, state string) {
	b64 := base64.StdEncoding.EncodeToString
	title := j.Role + " " + j.ID
	fmt.Printf("\033]0;%s\033\\\033]7501;state=%s:app=df%s:title=%s:msg=%s\033\\\r\n%s UTC  ●  %-10s %s\r\n", title, state, j.Role, b64([]byte(title)), b64([]byte(state)), time.Now().UTC().Format("15:04:05"), state, title)
}
func Tab(path string) error {
	var t ticket
	b, e := os.ReadFile(path)
	if e != nil || strict.Decode(b, &t) != nil || !t.Job.Seat.Valid() || filepath.Base(path) != t.Job.ID || t.Nonce == "" || t.Wall <= 0 || t.Idle <= 0 || t.Idle > t.Wall || !regexp.MustCompile(`^[a-z0-9_-]{1,32}$`).MatchString(t.Job.ID) || !regexp.MustCompile(`^(teamlead|worker|check|critic|arbiter)$`).MatchString(t.Job.Role) {
		return book.ErrDenied
	}
	claim, e := os.OpenFile(path+".claimed", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	claim.Close()
	j := t.Job
	panel(j, "working")
	ctx, cancel := context.WithTimeout(context.Background(), t.Wall)
	defer cancel()
	var cmd *exec.Cmd
	var report *os.File
	if t.ExternalIsolation {
		input, _ := json.Marshal(j)
		cmd = exec.CommandContext(ctx, t.Runner)
		cmd.Dir = j.Tree
		cmd.Stdin = bytes.NewReader(input)
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + os.Getenv("HOME")}
	} else {
		cmd, e = sandbox(ctx, t)
		if e != nil {
			return e
		}
		if j.Role != "check" {
			cmd.Stdin = bytes.NewReader(commandData(j))
		} else if t.Image == "" && j.Args[0] == "pytest" {
			report, e = os.CreateTemp(filepath.Dir(path), ".report")
			if e != nil {
				return e
			}
			defer os.Remove(report.Name())
			defer report.Close()
			cmd.ExtraFiles = []*os.File{report}
		}
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if t.Image != "" && containerPID(t) != "" {
			stop, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			_ = exec.CommandContext(stop, "docker", "stop", "--time=1", "df3-"+t.Nonce).Run()
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	var out capBuffer
	cmd.Stdout = &out
	progress, e := os.CreateTemp(filepath.Dir(path), ".progress")
	if e != nil {
		return e
	}
	defer os.Remove(progress.Name())
	defer progress.Close()
	cmd.Stderr = progress
	if e = cmd.Start(); e != nil {
		return e
	}
	attached := t.Image == ""
	if attached {
		if e = Atomic(path+".pid", []byte(fmt.Sprint(cmd.Process.Pid))); e != nil {
			cancel()
		}
	}
	defer os.Remove(path + ".pid")
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	idle := false
	for {
		select {
		case <-ticker.C:
			if !attached {
				if pid := containerPID(t); pid != "" {
					if e = Atomic(path+".pid", []byte(pid)); e != nil {
						cancel()
					}
					attached = true
				}
			}
			if st, e := progress.Stat(); e != nil || time.Since(st.ModTime()) > t.Idle {
				idle = true
				cancel()
			}
		case err := <-done:
			var r Result
			state := "error"
			if ctx.Err() != nil || idle {
				r = Result{ID: j.ID, SHA: j.SHA, Verdict: "TIMEOUT"}
			} else if t.Image == "" && !t.ExternalIsolation && j.Role == "check" && out.Len() <= 8<<20 {
				data := out.Bytes()
				if report != nil {
					report.Seek(0, 0)
					data, e = io.ReadAll(io.LimitReader(report, 8<<20+1))
					if e != nil || len(data) > 8<<20 {
						return book.ErrDenied
					}
				}
				r = Result{ID: j.ID, SHA: j.SHA, Output: string(data), Exit: cmd.ProcessState.ExitCode(), Verdict: "DONE"}
				if err == nil {
					state = "done"
				}
			} else if err == nil && out.Len() <= 8<<20 {
				if t.ExternalIsolation {
					e = strict.Decode(out.Bytes(), &r)
				} else {
					r, e = result(j, out.Bytes(), t.Scope)
				}
				if e == nil && r.ID == j.ID && r.SHA != "" {
					state = "done"
				} else {
					r = Result{ID: j.ID, SHA: j.SHA, Verdict: "ERROR"}
				}
			} else {
				r = Result{ID: j.ID, SHA: j.SHA, Verdict: "ERROR"}
			}
			if j.Role == "check" && t.Image == "" {
				u := cmd.ProcessState
				r.CPU = (u.SystemTime() + u.UserTime()).Milliseconds()
				r.MiB = u.SysUsage().(*syscall.Rusage).Maxrss / 1024
			}
			r.Nonce = t.Nonce
			data, _ := json.Marshal(r)
			panel(j, state)
			return Atomic(path+".result", data)
		}
	}
}
