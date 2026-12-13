package runtime

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func cliJob(t *testing.T, seat Seat, role string) (Gateway, Job) {
	t.Helper()
	tree, sha := repo(t)
	home := t.TempDir()
	g := Gateway{
		Interactive: &Interactive{Root: t.TempDir(), Home: home},
		Dir:         t.TempDir(), Runner: "/usr/bin/false", Space: "sp-qa", Scope: []string{"unit.cjs", "new.txt"},
		Wall: 20 * time.Second, Idle: 12 * time.Second,
	}
	j := Job{Seat: seat, Role: role, Task: "T11", Effort: "persistent", ID: "df3-" + strings.ToLower(rand.Text()), Tree: tree, SHA: sha, ReadOnly: role != "worker", Scope: g.Scope, DataOnly: "Private intake text"}
	return g, j
}
func cliTicket(t *testing.T, seat Seat, role string) (Gateway, ticket, exchange) {
	t.Helper()
	g, j := cliJob(t, seat, role)
	launch, err := newLaunch(j, *g.Interactive)
	if err != nil {
		t.Fatal(err)
	}
	v := ticket{Job: j, Terminal: launch, Scope: j.Scope, Space: g.Space, Nonce: rand.Text()}
	x, err := prepareExchange(v, g.Interactive.Home)
	if err != nil {
		t.Fatal(err)
	}
	return g, v, x
}
func fourAgents() []Seat {
	return []Seat{{"codex", "openai", "gpt-6.3-astra"}, {"devin", "devin", "swe-2.1"}, {"pi", "openai", "gpt-6.3-astra"}, {"agy", "google", "gemini-4-neon"}}
}
func TestDirectPTY(t *testing.T) {
	for _, s := range fourAgents() {
		t.Run(s.Provider, func(t *testing.T) {
			g, v, _ := cliTicket(t, s, "worker")
			l := v.Terminal
			args := v.command()
			cut := slices.Index(args, "--")
			if cut < 1 || args[cut+1] != s.Provider || !slices.Equal(args[cut+1:], l.Argv) {
				t.Fatal("not a direct CLI launch")
			}
			for _, arg := range args {
				if strings.Contains(arg, v.Job.DataOnly) || strings.Contains(arg, v.Nonce) || arg == v.Job.Tree || slices.Contains([]string{"tab", "batch", "exec", "--print", "--jsonl", "--headless", "-p", "--dangerously-skip-permissions"}, arg) {
					t.Fatal("unexpected argument")
				}
			}
			for k, want := range v.labels() {
				if !slices.Contains(args[:cut], k+"="+want) {
					t.Fatal(k)
				}
			}
			if !strings.Contains(l.Tab, "T11") || v.labels()["herdr.space"] != "sp-qa" || g.TerminalName(v.Job) != v.Job.ID {
				t.Fatal("wrong tab")
			}
			if s.Provider == "agy" {
				i := slices.Index(l.Argv, "--settings")
				var cfg struct {
					UseG1Credits      *bool
					TrustedWorkspaces []string
				}
				if i < 0 || json.Unmarshal([]byte(l.Argv[i+1]), &cfg) != nil || cfg.UseG1Credits == nil || *cfg.UseG1Credits || !slices.Equal(cfg.TrustedWorkspaces, []string{l.Dir}) || l.Argv[2] != s.Model+"-xhigh" {
					t.Fatal("scoped trust and billing")
				}
			}
			term := terminal{Address: "t7", Name: v.Job.ID, PID: 42, Cwd: l.Dir, State: "live", Argv: l.Argv, Labels: v.labels()}
			b := binding{"t7", 42}
			if !v.match(term, b) {
				t.Fatal("owner")
			}
			for key := range v.labels() {
				term.Labels = v.labels()
				term.Labels[key] += "wrong"
				if v.match(term, b) {
					t.Fatal(key)
				}
			}
			term.Labels = v.labels()
			for _, bad := range []binding{{"t8", 42}, {"t7", 43}} {
				if v.match(term, bad) {
					t.Fatal("reused identity")
				}
			}
			term.Argv = []string{"df3", "batch"}
			if v.match(term, b) {
				t.Fatal("proxy")
			}
			v.Job.Role = "check"
			if g.TerminalName(v.Job) != "" {
				t.Fatal("batch pretended to have a terminal")
			}
			if _, e := newLaunch(v.Job, *g.Interactive); e == nil {
				t.Fatal("check became interactive")
			}
		})
	}
}
func TestSealedExchange(t *testing.T) {
	for _, role := range []string{"worker", "critic", "arbiter", "teamlead"} {
		t.Run(role, func(t *testing.T) {
			_, v, x := cliTicket(t, fourAgents()[2], role)
			j, dir := v.Job, v.Terminal.Dir
			if _, err := os.Stat(filepath.Join(dir, "work", ".git")); !os.IsNotExist(err) {
				t.Fatal("git metadata exposed")
			}
			raw, e := os.ReadFile(filepath.Join(dir, "assignment.json"))
			if e != nil || strings.Contains(string(raw), j.Tree) || strings.Contains(string(raw), v.Nonce) {
				t.Fatal("host path or nonce")
			}
			reply := map[string]any{"ID": j.ID, "SHA": j.SHA, "Verdict": "APPROVE"}
			if role == "worker" || role == "teamlead" {
				reply["Verdict"] = "DONE"
			}
			if role == "teamlead" {
				reply["Steps"] = []Step{{Title: "first", Model: pool[0], Priority: 1, Stack: "go", Field: "brownfield"}}
			}
			data, _ := json.Marshal(reply)
			if _, e := acceptReply(v, x, data); e != nil {
				t.Fatal(e)
			}
			if e := os.WriteFile(filepath.Join(dir, "work", "new.txt"), []byte("new"), 0600); e != nil {
				t.Fatal(e)
			}
			result, err := acceptReply(v, x, data)
			if role == "worker" {
				content, e := os.ReadFile(filepath.Join(j.Tree, "new.txt"))
				if err != nil || e != nil || string(content) != "new" || result.SHA == j.SHA || !Hygiene(j.Tree, j.SHA, result.SHA) {
					t.Fatal("no vetted patch", err, e)
				}
				if _, e := acceptReply(v, x, data); e == nil {
					t.Fatal("accepted stale assignment")
				}
			} else if err == nil || !Clean(j.Tree, j.SHA) {
				t.Fatal("read-only role wrote a file")
			}
		})
	}
}
func TestUntrustedExchange(t *testing.T) {
	_, v, x := cliTicket(t, pool[0], "worker")
	j, dir := v.Job, v.Terminal.Dir
	raw := func(fields string) []byte {
		return []byte("{\"ID\":\"" + j.ID + "\",\"SHA\":\"" + j.SHA + "\",\"Verdict\":\"DONE\"" + fields + "}")
	}
	for _, extra := range []string{",\"Verdict\":\"DONE\"", ",\"costmicro\":0", ",\"Nonce\":\"forged\"", ",\"Steps\":[]", ",\"Verdict\":\"APPROVE\"", ",\"Remaining\":100"} {
		if _, e := acceptReply(v, x, raw(extra)); e == nil {
			t.Fatal(extra)
		}
	}
	for _, file := range []string{"forbidden.txt", "new.txt"} {
		path := filepath.Join(dir, "work", file)
		if file == "new.txt" {
			if e := os.Symlink(filepath.Join(dir, "assignment.json"), path); e != nil {
				t.Fatal(e)
			}
		} else if e := os.WriteFile(path, []byte("no"), 0600); e != nil {
			t.Fatal(e)
		}
		if _, e := acceptReply(v, x, raw("")); e == nil || !Clean(j.Tree, j.SHA) {
			t.Fatal("fence", file)
		}
		if e := os.Remove(path); e != nil {
			t.Fatal(e)
		}
	}
	if e := os.WriteFile(filepath.Join(dir, "assignment.json"), []byte("{}"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := acceptReply(v, x, raw("")); e == nil {
		t.Fatal("assignment drift")
	}
	j.MaxCostMicro = 1
	if _, err := newLaunch(j, Interactive{}); err == nil {
		t.Fatal("unmetered paid call")
	}
}
func TestTerminalBoundary(t *testing.T) {
	g, j := cliJob(t, pool[0], "worker")
	if !g.Interactive.Valid(j.Tree, g.Dir) || g.Interactive.Valid(filepath.Join(g.Interactive.Root, "nested")) {
		t.Fatal("isolation")
	}
	g.Interactive.Machine = "seat-01"
	l, e := newLaunch(j, *g.Interactive)
	if e != nil || g.TerminalName(j) != "seat-01/"+j.ID {
		t.Fatal(e)
	}
	v := ticket{Terminal: l, Job: j, Space: g.Space, Nonce: rand.Text()}
	term := terminal{Address: "seat-01/t4", Name: j.ID, PID: 123, Cwd: l.Dir, State: "live", Argv: l.Argv, Labels: v.labels()}
	if !v.match(term, binding{}) || v.pidPath("local") != filepath.Join(g.Interactive.Root, j.ID+".pid") {
		t.Fatal("remote identity")
	}
	term.Address = "wrong/t4"
	if v.match(term, binding{}) {
		t.Fatal("crossed host")
	}
	g.Interactive.Machine = "--bad"
	if g.Interactive.Valid() {
		t.Fatal("invalid remote")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, e = g.Call(ctx, j); e == nil {
		t.Fatal("cancelled")
	}
}
