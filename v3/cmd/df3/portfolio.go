package main

import (
	"context"
	"df3/internal/book"
	"df3/internal/engine"
	"df3/internal/fault"
	"df3/internal/scheduler"
	"path/filepath"
	"slices"
	"strconv"
)

type manifest struct {
	Slots    int
	SlotMiB  int `yaml:"memory_per_slot_mib"`
	KillFile string
	Quota    map[string]engine.Probe
	Projects []enrollment
}

func portfolio(ctx context.Context, b *book.Book, fleet, docs string) error {
	var m manifest
	if err := readPolicy(fleet, &m); err != nil {
		return err
	}
	if m.Slots < 1 || m.SlotMiB < 1 || len(m.Projects) == 0 {
		return fault.New("FLEET_FIELDS", "Supply slots, memory_per_slot_mib and a projects list")
	}
	if m.KillFile != "" && !filepath.IsAbs(m.KillFile) {
		return fault.New("KILL_SWITCH", "Set an absolute fleet killfile path")
	}
	for k, q := range m.Quota {
		if !slices.Contains([]string{"codex", "agy", "devin", "opencode", "pi"}, k) || (q.Command == "") == (q.File == "") || q.Command != "" && !trusted(q.Command) || q.File != "" && !filepath.IsAbs(q.File) {
			return fault.New("QUOTA_PROBE", "Configure each provider with either a trusted absolute command or one absolute file")
		}
	}
	p := engine.Portfolio{B: b, Limits: scheduler.Limits{Slots: m.Slots, SlotMiB: m.SlotMiB}, Probes: m.Quota, Stop: m.KillFile}
	var sites []*site
	ids := map[string]bool{}
	dirs := map[string]bool{}
	spaces := map[string]bool{}
	defer func() {
		for _, s := range sites {
			s.lock.Close()
		}
	}()
	for i, c := range m.Projects {
		policy := c.policy()
		if ids[policy.Project] || dirs[policy.Repo] || dirs[policy.Root] || dirs[c.Spool] {
			return fault.New("FLEET_DUPLICATE", "Use distinct IDs, repositories, worktree roots and spools")
		}
		ids[policy.Project] = true
		for _, dir := range []string{policy.Repo, policy.Root, c.Spool} {
			dirs[dir] = true
		}
		policy.Limits.Slots = m.Slots
		policy.Limits.SlotMiB = m.SlotMiB
		c.Policy = policy
		if c.Rank == 0 {
			c.Rank = i + 1
		}
		s, err := openSite("portfolio", b, c, docs)
		if err != nil {
			return fault.Wrap("PROJECT_"+strconv.Itoa(i+1), "Invalid fleet enrollment", err)
		}
		if spaces[s.project.Space] {
			s.lock.Close()
			return fault.New("HERDR_SPACE_DUPLICATE", "Each project in the fleet must bind to its own unique Herdr Space ID")
		}
		spaces[s.project.Space] = true
		sites = append(sites, s)
		p.Members = append(p.Members, engine.Member{Engine: s.engine, Spool: s.spool})
	}
	if err := enroll(b, sites); err != nil {
		return err
	}
	return p.Run(ctx)
}
