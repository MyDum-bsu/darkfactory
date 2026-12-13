package main

import (
	"bytes"
	"context"
	"df3/internal/book"
	"df3/internal/engine"
	"df3/internal/runtime"
	"df3/internal/telegram"
	"df3/internal/telemetry"
	"fmt"
	"gopkg.in/yaml.v3"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type enrollment struct {
	Policy                                 engine.Policy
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
	return e == nil && filepath.IsAbs(path) && st.Mode().IsRegular() && st.Mode().Perm()&0022 == 0 && st.Mode().Perm()&0100 != 0
}
func controller(ctx context.Context, mode string, b *book.Book, path, docs string) error {
	var c enrollment
	info, e := os.Lstat(path)
	if e != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return book.Denied
	}
	data, e := os.ReadFile(path)
	if e != nil {
		return e
	}
	d := yaml.NewDecoder(bytes.NewReader(data))
	d.KnownFields(true)
	if d.Decode(&c) != nil {
		return book.Denied
	}
	p := c.Policy
	if mode == "telegram" {
		return telegram.Serve(ctx, telegram.Bridge{Config: c.Forum, B: b}, c.ASR)
	}
	if mode != "run" && mode != "tick" && mode != "preference" {
		return book.Denied
	}
	space, e := runtime.Space(docs, p.Repo, p.Project, c.Name, c.Space)
	if e != nil || !trusted(c.Runner) || p.KillFile == "" || p.QuotaFile == "" || c.Rank < 1 || c.Slots < 1 || c.IdleSeconds < 1 || c.WallSeconds < c.IdleSeconds || c.WallSeconds > 86400 {
		return book.Denied
	}
	if p.Publish {
		for _, step := range []string{"push", "ci", "deploy", "smoke", "rollback"} {
			if !trusted(c.Hooks[step]) || strings.HasPrefix(c.Hooks[step], p.Repo+"/") {
				return book.Denied
			}
		}
	}
	if !filepath.IsAbs(c.Spool) || os.MkdirAll(c.Spool, 0700) != nil {
		return book.Denied
	}
	st, e := os.Lstat(c.Spool)
	if e != nil || !st.IsDir() || st.Mode().Perm() != 0700 {
		return book.Denied
	}
	lock, e := os.Open(c.Spool)
	if e != nil {
		return e
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return book.Denied
	}
	bin, e := os.Executable()
	if e != nil {
		return e
	}
	g := runtime.Gateway{Binary: bin, Space: space, Dir: c.Spool, Runner: c.Runner, Idle: time.Duration(c.IdleSeconds) * time.Second, Wall: time.Duration(c.WallSeconds) * time.Second}
	eng := engine.Engine{Policy: p, B: b, Adapter: g, Transport: hooks{p.Repo, c.Hooks}}
	if e = eng.Validate(); e != nil {
		return e
	}
	if mode == "preference" {
		return b.Change(0, "preference", func(x *book.Tx) error {
			t := x.Tasks[c.Preference]
			if t.Project != p.Project || t.Status != "queued" || t.Priority >= 4 || t.Source != "" {
				return book.Denied
			}
			return x.Ask(t, "timer", "Снизить приоритет до 4?", p.Defaults)
		})
	}
	if e = b.Change(0, "enroll", func(x *book.Tx) error {
		v := x.Projects[p.Project]
		if v.Space != "" && v.Space != space {
			return book.Denied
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
	for {
		if e = eng.Reconcile(c.Spool); e != nil {
			return e
		}
		_, free := telemetry.Memory()
		eng.Limits.FreeMiB = int(free)
		if e = runtime.Atomic(filepath.Join(c.Spool, "heartbeat"), []byte(fmt.Sprint(time.Now().UnixMilli()))); e != nil {
			return e
		}
		if e = eng.Tick(ctx); e != nil || mode == "tick" {
			return e
		}
		n, e := b.Count()
		if e != nil {
			return e
		}
		for range 15 {
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(time.Second):
			}
			v, e := b.Count()
			if e != nil {
				return e
			}
			if v != n {
				break
			}
		}
	}
}
