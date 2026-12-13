package runtime

import (
	"bytes"
	"context"
	"crypto/sha256"
	"df3/internal/book"
	"df3/internal/strict"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type terminal struct {
	Address, Name, Cwd, State string
	PID                       int
	Argv                      []string
	Labels                    map[string]string
}
type binding struct {
	Address string
	PID     int
}

func hc(parent context.Context, timeout time.Duration, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "hc", args...)
	// Only pass the environment required to reach the enrolled Core. A Core
	// auto-start must never inherit a bot token or a controller credential.
	for _, key := range []string{"PATH", "HOME", "LANG", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "HC_SESSION", "HC_SCOPE", "HC_CONTEXT", "HERDR_CONTEXT", "TERM"} {
		if v, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+v)
		}
	}
	var out capBuffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		var reply struct{ Error struct{ Kind string } }
		if ctx.Err() == nil && json.Unmarshal(out.Bytes(), &reply) == nil && reply.Error.Kind == "not_found" {
			return nil, os.ErrNotExist
		}
		return nil, book.ErrDenied
	}
	return out.Bytes(), nil
}

func (t ticket) match(v terminal, b binding) bool {
	l := t.Terminal
	if l == nil || v.Name != t.Job.ID || v.Cwd != l.Dir || !slices.Equal(v.Argv, l.Argv) || v.PID <= 1 || v.State != "live" && v.State != "finished" {
		return false
	}
	if !terminalID.MatchString(strings.TrimPrefix(v.Address, l.target(""))) || l.target(filepath.Base(v.Address)) != v.Address {
		return false
	}
	if b.Address != "" && v.Address != b.Address || b.PID != 0 && v.PID != b.PID {
		return false
	}
	for k, want := range t.labels() {
		if want == "" || v.Labels[k] != want {
			return false
		}
	}
	return true
}

func (t ticket) inspect(ctx context.Context, b binding) (terminal, error) {
	var v terminal
	key := b.Address
	if key == "" {
		key = t.Terminal.target(t.Job.ID)
	}
	raw, err := hc(ctx, 4*time.Second, "get", "--json", "--", key)
	if err != nil {
		return v, err
	}
	if strict.Decode(raw, &v) != nil || !t.match(v, b) {
		return terminal{}, book.ErrDenied
	}
	return v, nil
}

// Never send a signal to a process ID or a reused human-readable terminal
// name. A fresh read must attest the immutable address and every owner label.
func (t ticket) finish(b binding) error {
	if b.PID <= 1 || b.Address == "" {
		return book.ErrDenied
	}
	ctx, cancel := context.WithTimeout(context.Background(), 9*time.Second)
	defer cancel()
	v, err := t.inspect(ctx, b)
	if err != nil {
		return err
	}
	if v.State == "finished" {
		return nil
	}
	if t.Job.Seat.Provider == "codex" {
		if _, err = hc(ctx, 3*time.Second, "keep", "--off", "--json", "--", b.Address); err != nil {
			return err
		}
		if v, err = t.inspect(ctx, b); err != nil || v.State != "live" {
			return book.ErrDenied
		}
	}
	out, err := hc(ctx, 5*time.Second, "kill", "--json", "--", b.Address)
	if err != nil || strict.Decode(out, &v) != nil || !t.match(v, b) || v.State != "finished" {
		v, err = t.inspect(ctx, b)
		if err != nil || v.State != "finished" {
			return book.ErrDenied
		}
	}
	return nil
}

func (t ticket) start(ctx context.Context, path string) (binding, error) {
	data, e := hc(ctx, 30*time.Second, t.command()...)
	var b binding
	if e != nil || strict.Decode(data, &b) != nil || b.Address == "" {
		// An interrupted hc client is not evidence that spawn failed. Recover
		// only the same named PTY with this ticket's nonce-derived labels.
		b = binding{}
	}
	v, e := t.inspect(context.Background(), b)
	if e != nil {
		return binding{}, e
	}
	b = binding{v.Address, v.PID}
	encoded, _ := json.Marshal(b)
	if Atomic(path+".terminal", encoded) != nil || Atomic(t.pidPath(path), []byte(strconv.Itoa(b.PID))) != nil {
		_ = t.finish(b)
		return binding{}, book.ErrDenied
	}
	return b, nil
}

func (t ticket) pidPath(path string) string {
	if l := t.Terminal; l != nil && l.Machine != "" {
		// A remote PID only has meaning to the agent on that machine.
		return filepath.Join(filepath.Dir(l.Dir), t.Job.ID+".pid")
	}
	return path + ".pid"
}

func (t ticket) wait(ctx context.Context, b binding) ([]byte, error) {
	root, err := os.OpenRoot(t.Terminal.Dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	last := time.Now()
	var seen time.Time
	var fingerprint [32]byte
	var previous []byte
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-tick.C:
		}
		raw, e := localFile(root, "reply.json", 8<<20)
		if e != nil && !os.IsNotExist(e) {
			return nil, e
		}
		if e == nil && len(raw) > 0 && bytes.Equal(previous, raw) {
			return raw, nil
		}
		previous = raw
		if time.Since(seen) < time.Second && time.Since(last) < t.Idle {
			continue
		}
		v, e := t.inspect(ctx, b)
		if e != nil {
			return nil, e
		}
		if v.State == "finished" {
			// One last bounded read closes the write-then-exit race.
			return localFile(root, "reply.json", 8<<20)
		}
		// A changing screen is a liveness hint only. Terminal text, OSC,
		// status and process exit are never accepted as a verdict.
		screen, e := hc(ctx, 3*time.Second, "read", "--json", "--lines", "0", "--", b.Address)
		if e == nil {
			current := sha256.Sum256(screen)
			if current != fingerprint {
				last = time.Now()
				fingerprint = current
			}
		}
		seen = time.Now()
		if time.Since(last) >= t.Idle {
			return nil, context.DeadlineExceeded
		}
	}
}

func (g Gateway) interact(parent context.Context, t ticket, path string) (Result, error) {
	cfg := g.Interactive
	if !cfg.Valid(t.Job.Tree, g.Dir) || t.Space == "" || strings.ContainsAny(t.Space, "\x00\n\r=") || g.ExternalIsolation || g.Socket != "" {
		return Result{}, book.ErrDenied
	}
	var err error
	t.Terminal, err = newLaunch(t.Job, *cfg)
	if err != nil {
		return Result{}, err
	}
	x, err := prepareExchange(t, cfg.Home)
	if err != nil {
		return Result{}, err
	}
	if err = saveTicket(path, t); err != nil {
		return Result{}, err
	}
	ctx, cancel := context.WithTimeout(parent, t.Wall)
	defer cancel()
	b, err := t.start(ctx, path)
	if err != nil {
		return Result{}, err
	}
	raw, readErr := t.wait(ctx, b)
	if err = t.finish(b); err != nil {
		return Result{}, err
	}
	_ = os.Remove(t.pidPath(path))
	r := Result{ID: t.Job.ID, SHA: t.Job.SHA, Verdict: "ERROR"}
	if errors.Is(readErr, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		r.Verdict = "TIMEOUT"
	} else if readErr == nil && ctx.Err() == nil {
		// Re-read after the writer is fenced. If the evidence moved, reject.
		root, e := os.OpenRoot(t.Terminal.Dir)
		if e != nil {
			return Result{}, e
		}
		final, e := localFile(root, "reply.json", 8<<20)
		root.Close()
		if e != nil || !bytes.Equal(final, raw) {
			return Result{}, book.ErrDenied
		}
		if accepted, e := acceptReply(t, x, raw); e == nil {
			r = accepted
		}
	}
	r.Nonce = t.Nonce
	blob, err := json.Marshal(r)
	if err != nil {
		return Result{}, err
	}
	if err = Atomic(path+".result", blob); err != nil {
		return Result{}, err
	}
	return Receipt(path)
}

// Live reconciles a stopped controller without trusting a reused name or PID.
// Uncertain observations retain the lease. A recovered reply remains private
// evidence and cannot promote a patch or approve a release by itself.
func Live(spool, id string) bool {
	if !filepath.IsLocal(id) || filepath.Base(id) != id {
		return false
	}
	path := filepath.Join(spool, id)
	var t ticket
	data, err := os.ReadFile(path)
	if err != nil || strict.Decode(data, &t) != nil || t.Job.ID != id || t.Nonce == "" {
		return false
	}
	if t.Terminal == nil {
		if t.Image != "" {
			return containerPID(t) != ""
		}
		return false
	}
	var b binding
	if data, err = os.ReadFile(path + ".terminal"); err == nil {
		if strict.Decode(data, &b) != nil || b.PID <= 1 || b.Address == "" {
			return true
		}
	} else if !os.IsNotExist(err) {
		return true
	}
	v, err := t.inspect(context.Background(), b)
	if errors.Is(err, os.ErrNotExist) {
		return false
	}
	if err != nil {
		return true
	}
	if v.State == "live" {
		st, e := os.Lstat(filepath.Join(t.Terminal.Dir, "reply.json"))
		ready := e == nil && st.Mode().IsRegular() && time.Since(st.ModTime()) > time.Second
		if !ready && time.Since(time.UnixMilli(t.Terminal.Created)) < t.Wall {
			return true
		}
		if t.finish(binding{v.Address, v.PID}) != nil {
			return true
		}
	}
	_ = os.Remove(t.pidPath(path))
	return false
}
