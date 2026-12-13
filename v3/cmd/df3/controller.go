package main

import (
	"bytes"
	"context"
	"df3/internal/book"
	"df3/internal/engine"
	"df3/internal/release"
	"df3/internal/runtime"
	"df3/internal/telegram"
	"df3/internal/telemetry"
	"fmt"
	"gopkg.in/yaml.v3"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type enrollment struct {
	Native                                 *release.Native
	Policy                                 engine.Policy
	Tools, Socket, Image                   string
	TerminalRoot, TerminalMachine          string
	Scope                                  []string
	ExternalIsolation                      bool
	Name, Space, Spool, Runner, Preference string
	Rank, Slots, WallSeconds, IdleSeconds  int
	Hooks                                  map[string]string
	Forum                                  telegram.Config
	ASR                                    string
}
type hooks struct {
	repo     string
	commands map[string]string
}

func (h hooks) Step(ctx context.Context, stage, sha string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	c := exec.CommandContext(ctx, h.commands[stage], stage, sha)
	c.Dir = h.repo
	c.Env = []string{"PATH=/usr/bin:/bin"}
	out, e := c.Output()
	return strings.TrimSpace(string(out)), e
}
func trusted(path string) bool {
	st, e := os.Lstat(path)
	real, resolveErr := filepath.EvalSymlinks(path)
	return e == nil && resolveErr == nil && real == path && filepath.IsAbs(path) && st.Mode().IsRegular() && st.Mode().Perm()&0022 == 0 && st.Mode().Perm()&0100 != 0
}
func controller(ctx context.Context, mode string, b *book.Book, path, docs string) error {
	var c enrollment
	info, e := os.Lstat(path)
	if e != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return book.ErrDenied
	}
	data, e := os.ReadFile(path)
	if e != nil {
		return e
	}
	d := yaml.NewDecoder(bytes.NewReader(data))
	d.KnownFields(true)
	if d.Decode(&c) != nil || d.Decode(new(any)) != io.EOF {
		return book.ErrDenied
	}
	p := c.Policy
	p.Scope = c.Scope
	if mode == "telegram" {
		if c.ASR != "" && !trusted(c.ASR) {
			return book.ErrDenied
		}
		return telegram.Serve(ctx, telegram.Bridge{Config: c.Forum, B: b}, c.ASR)
	}
	if mode != "run" && mode != "tick" && mode != "preference" {
		return book.ErrDenied
	}
	interactive := c.Runner == "interactive"
	if !interactive && (c.TerminalRoot != "" || c.TerminalMachine != "") {
		return book.ErrDenied
	}
	if c.Runner == "builtin" || interactive {
		if c.ExternalIsolation || !interactive && c.Socket == "" || interactive && c.Socket != "" {
			return book.ErrDenied
		}
		c.Runner, e = os.Executable()
		if e != nil {
			return e
		}
	}
	space, e := runtime.Space(docs, p.Repo, p.Project, c.Name, c.Space)
	if e != nil || !trusted(c.Runner) || p.KillFile == "" || p.QuotaFile == "" || c.Rank < 1 || c.Slots < 1 || c.IdleSeconds < 1 || c.WallSeconds < c.IdleSeconds || c.WallSeconds > 86400 {
		return book.ErrDenied
	}
	if (p.Publish || c.Image != "") && c.ExternalIsolation || len(c.Scope) == 0 || strings.HasPrefix(c.Runner, p.Repo+"/") {
		return book.ErrDenied
	}
	for _, item := range c.Scope {
		if !filepath.IsLocal(item) || filepath.Clean(item) == "." || filepath.Clean(item) != strings.TrimSuffix(item, "/") || strings.Contains(item, ".git") || strings.Contains(item, ".env") {
			return book.ErrDenied
		}
	}
	if c.Tools != "" && !filepath.IsAbs(c.Tools) {
		return book.ErrDenied
	}
	if c.Socket != "" {
		st, e := os.Lstat(c.Socket)
		if e != nil || !filepath.IsAbs(c.Socket) || st.Mode()&os.ModeSocket == 0 {
			return book.ErrDenied
		}
	}
	var transport release.Transport = hooks{p.Repo, c.Hooks}
	if p.Publish {
		stages := []string{"push", "ci", "deploy", "smoke", "rollback"}
		if c.Native != nil {
			pipeline := release.Pipeline{Branch: p.Branch, Native: *c.Native, Project: p.Project, Repo: p.Repo, Fallback: transport}
			if !pipeline.Valid() || !trusted(pipeline.AskPass) || strings.HasPrefix(pipeline.AskPass, p.Repo+"/") {
				return book.ErrDenied
			}
			transport = pipeline
			stages = []string{"deploy", "rollback"}
			if pipeline.CloudProject == "" {
				stages = append(stages, "ci")
			}
		}
		for _, step := range stages {
			if !trusted(c.Hooks[step]) || strings.HasPrefix(c.Hooks[step], p.Repo+"/") {
				return book.ErrDenied
			}
		}
	}
	if !filepath.IsAbs(c.Spool) || os.MkdirAll(c.Spool, 0700) != nil {
		return book.ErrDenied
	}
	st, e := os.Lstat(c.Spool)
	if e != nil || !st.IsDir() || st.Mode().Perm() != 0700 {
		return book.ErrDenied
	}
	lock, e := os.Open(c.Spool)
	if e != nil {
		return e
	}
	defer lock.Close()
	if mode != "preference" && syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return book.ErrDenied
	}
	g := runtime.Gateway{Scope: c.Scope, Socket: c.Socket, Image: c.Image, Tools: c.Tools, ExternalIsolation: c.ExternalIsolation, Space: space, Dir: c.Spool, Runner: c.Runner, Idle: time.Duration(c.IdleSeconds) * time.Second, Wall: time.Duration(c.WallSeconds) * time.Second}
	if interactive {
		g.Interactive = &runtime.Interactive{Root: c.TerminalRoot, Machine: c.TerminalMachine, Home: p.Home}
		if p.Publish && c.TerminalMachine == "" || !g.Interactive.Valid(p.Repo, p.Root, c.Spool) {
			return book.ErrDenied
		}
		for _, seat := range p.Seats {
			if !seat.Interactive() || p.CallCosts[seat.Provider+"/"+seat.Model] != 0 {
				return book.ErrDenied
			}
		}
	}
	eng := engine.Engine{Policy: p, B: b, Adapter: g, Transport: transport}
	if e = eng.Validate(); e != nil {
		return e
	}
	if mode == "preference" {
		return b.Change(0, "preference", func(x *book.Tx) error {
			t := x.Tasks[c.Preference]
			if x.Projects[p.Project].Space != space || t.Project != p.Project || t.Status != "queued" || t.Priority >= 4 || t.Source != "" {
				return book.ErrDenied
			}
			return x.Ask(t, "timer", "Снизить приоритет до 4?", p.Defaults)
		})
	}
	if e = b.Change(0, "enroll", func(x *book.Tx) error {
		v := x.Projects[p.Project]
		if v.Space != "" && v.Space != space {
			return book.ErrDenied
		}
		v.ID = p.Project
		v.Name = p.Project
		v.Space = space
		v.Slots = c.Slots
		v.Rank = c.Rank
		v.Push = p.Publish
		x.Put(v)
		return nil
	}); e != nil {
		return e
	}
	if mode == "run" {
		return eng.Run(ctx, c.Spool)
	}
	if e = eng.Reconcile(c.Spool); e != nil {
		return e
	}
	_, free := telemetry.Memory()
	eng.Limits.FreeMiB = int(free)
	if e = runtime.Atomic(filepath.Join(c.Spool, "heartbeat"), []byte(fmt.Sprint(time.Now().UnixMilli()))); e != nil {
		return e
	}
	return eng.Tick(ctx)
}
