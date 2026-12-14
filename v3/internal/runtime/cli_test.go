package runtime

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func fourAgents() []Seat {
	return []Seat{{"codex", "openai", "gpt-6.3-astra"}, {"devin", "devin", "swe-2.1"}, {"pi", "openai", "gpt-6.3-astra"}, {"agy", "google", "gemini-4-neon"}}
}
func cliJob(t *testing.T, seat Seat, role string) (Gateway, Job) {
	t.Helper()
	tree, sha := repo(t)
	if _, err := Git(tree, "switch", "-c", "df3/T11"); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	root, err := os.MkdirTemp("", "d3rcpt-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	g := Gateway{Interactive: &Interactive{Root: root, Home: home}, Dir: t.TempDir(), Runner: "/usr/bin/false", Space: "sp-qa", Scope: []string{"unit.cjs", "new.txt"}, Wall: 25 * time.Second, Idle: 15 * time.Second}
	j := Job{Seat: seat, Pool: fourAgents(), Role: role, Task: "T11", Effort: "persistent", ID: "df3-" + strings.ToLower(rand.Text()), Tree: tree, SHA: sha, Main: sha, BaseBranch: "main", Branch: "df3/T11", ReadOnly: role != "worker", Scope: g.Scope, DataOnly: "Private intake text"}
	return g, j
}
func TestDirectPTY(t *testing.T) {
	for _, seat := range fourAgents() {
		t.Run(seat.Provider, func(t *testing.T) {
			g, j := cliJob(t, seat, "worker")
			l, err := newLaunch(j, *g.Interactive)
			if err != nil {
				t.Fatal(err)
			}
			v := ticket{Job: j, Terminal: l, Space: g.Space, Nonce: rand.Text()}
			args := v.command(map[string]string{})
			if l.Dir != j.Tree || args["cwd"] != j.Tree || l.Argv[0] != seat.Provider || g.TerminalName(j) != j.ID || v.labels()["herdr.space"] != g.Space || !strings.Contains(v.labels()["herdr.tab"], j.Task) {
				t.Fatal("missing terminal binding")
			}
			for _, arg := range l.Argv {
				if strings.Contains(arg, j.DataOnly) || strings.Contains(arg, v.Nonce) || slices.Contains([]string{"--print", "--headless", "--no-skills", "--no-mcp", "--tools", "--no-context-files", "danger-full-access"}, arg) {
					t.Fatal("wrong CLI parameters")
				}
			}
			if seat.Provider == "codex" && !slices.Contains(l.Argv, "sandbox_workspace_write.network_access=true") {
				t.Fatal("codex workspace-write missing AF_UNIX receipt socket access")
			}
			term := terminal{Address: "t7", Name: j.ID, PID: 42, Cwd: j.Tree, State: "live", Argv: l.Argv, Labels: v.labels()}
			if !v.match(term, binding{"t7", 42}) || v.match(term, binding{"t7", 43}) {
				t.Fatal("PID binding")
			}
			for k := range v.labels() {
				term.Labels = v.labels()
				term.Labels[k] = "wrong"
				if v.match(term, binding{}) {
					t.Fatal("label drift")
				}
			}
			term.Labels = v.labels()
			term.Argv = []string{"df3", "batch"}
			if v.match(term, binding{}) {
				t.Fatal("proxy")
			}
			j.Role = "check"
			if g.TerminalName(j) != "" {
				t.Fatal("fake check PTY")
			}
		})
	}
}
func TestSingleUseSubmission(t *testing.T) {
	g, j := cliJob(t, pool[0], "worker")
	t.Chdir(j.Tree)
	p := filepath.Join(g.Dir, j.ID)
	m, err := openMailbox(t.Context(), g.Interactive.Root, p, ticket{Job: j, Nonce: rand.Text()})
	if err != nil {
		t.Fatal(err)
	}
	defer m.stop()
	t.Setenv("DF3_RUN_RECEIPT", m.Addr().String())
	t.Setenv("DF3_RUN_PROOF", m.key)
	t.Setenv("DF3_RUN_ID", j.ID)
	submit := func(sha string) error {
		return Send(t.Context(), Submission{Run: j.ID, Command: "submit", SHA: sha, Evidence: "tested"}, io.Discard)
	}
	if Send(t.Context(), Submission{Run: j.ID, Command: "verdict", Verdict: "APPROVE"}, io.Discard) == nil {
		t.Fatal("role escalation")
	}
	if err := os.WriteFile("new.txt", []byte(strings.Repeat("sample\n", 100000)), 0600); err != nil {
		t.Fatal(err)
	}
	if err = submit(j.SHA); err == nil || !strings.Contains(err.Error(), "DIRTY_TREE") {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"add", "new.txt"}, {"commit", "-m", "large source"}} {
		if _, err = Git(j.Tree, args...); err != nil {
			t.Fatal(err)
		}
	}
	sha, _ := Git(j.Tree, "rev-parse", "HEAD")
	if err = submit(sha); err != nil {
		t.Fatal(err)
	}
	if r := <-m.accepted; r.SHA != sha || r.Evidence != "tested" {
		t.Fatal("receipt mismatch")
	}
	if submit(sha) == nil {
		t.Fatal("replay")
	}
}
func TestSubmissionPolicies(t *testing.T) {
	_, j := cliJob(t, pool[0], "teamlead")
	steps, err := ParseSteps([]byte("[{\"title\":\"Notes\",\"priority\":2,\"field\":\"brownfield\",\"stack\":\"LaTeX\",\"notes\":null,\"summary\":\"ok\"}]"))
	if err != nil || j.ValidatePlan(steps) != nil {
		t.Fatal("flexible plan")
	}
	for _, stack := range []string{"Python", "LaTeX", "ML", "HTML", "Markdown", "TS"} {
		steps[0].Stack = stack
		if j.ValidatePlan(steps) != nil {
			t.Fatal(stack)
		}
	}
	steps[0].NewService = true
	if j.ValidatePlan(steps) == nil {
		t.Fatal("service guard")
	}
	j.Role = "critic"
	v := Submission{Command: "verdict", Dir: j.Tree, Run: j.ID, Verdict: "APPROVE"}
	if _, err = j.validate(v); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(j.Tree, "scratch"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = j.validate(v); err == nil {
		t.Fatal("dirty critic")
	}
	j.Role = "worker"
	j.ReadOnly = false
	Git(j.Tree, "add", "scratch")
	Git(j.Tree, "commit", "-m", "scratch")
	sha, _ := Git(j.Tree, "rev-parse", "HEAD")
	if _, err = j.CheckHead(sha); err == nil {
		t.Fatal("strict scope")
	}
	j.ScopeMode = "warn"
	if w, e := j.CheckHead(sha); e != nil || w == "" {
		t.Fatal("scope warning", e)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if Send(ctx, v, io.Discard) == nil {
		t.Fatal("no live socket")
	}
}
func TestBlindContext(t *testing.T) {
	g, j := cliJob(t, pool[1], "critic")
	t.Chdir(j.Tree)
	m, err := openMailbox(t.Context(), g.Interactive.Root, filepath.Join(g.Dir, j.ID), ticket{Job: j, Nonce: rand.Text()})
	if err != nil {
		t.Fatal(err)
	}
	defer m.stop()
	t.Setenv("DF3_RUN_RECEIPT", m.Addr().String())
	t.Setenv("DF3_RUN_PROOF", m.key)
	t.Setenv("DF3_RUN_ID", j.ID)
	var out strings.Builder
	if err = Send(t.Context(), Submission{Run: j.ID, Command: "context"}, &out); err != nil {
		t.Fatal(err)
	}
	var brief Job
	if json.Unmarshal([]byte(out.String()), &brief) != nil || brief.Seat != (Seat{}) || len(brief.Pool) > 0 || strings.Contains(out.String(), j.Tree) {
		t.Fatal("critic exposure")
	}
}

func TestPrivateWorkerReceipts(t *testing.T) {
	g, j := cliJob(t, pool[1], "critic")
	t.Chdir(j.Tree)
	path := filepath.Join(g.Dir, j.ID)
	m, err := openMailbox(t.Context(), g.Interactive.Root, path, ticket{Job: j, Nonce: rand.Text()})
	if err != nil {
		t.Fatal(err)
	}
	defer m.stop()
	socket := m.Addr().String()
	t.Setenv("DF3_RUN_RECEIPT", socket)
	t.Setenv("DF3_RUN_ID", j.ID)
	other := rand.Text() + rand.Text()
	t.Setenv("DF3_RUN_PROOF", other)
	v := Submission{Run: j.ID, Command: "verdict", Verdict: "APPROVE", Dir: j.Tree}
	for _, cmd := range []string{"context", "verdict"} {
		var out bytes.Buffer
		request := v
		request.Command = cmd
		if err := Send(t.Context(), request, &out); err == nil || out.Len() > 0 {
			t.Fatal("a sibling seat received access")
		}
	}
	// Even a client that ignores controller authentication cannot submit a
	// receipt for a known ID and path, or replay an earlier signed exchange.
	for _, mode := range []string{"sibling", "replay", "reflected"} {
		c, err := net.DialTimeout("unix", socket, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		c.SetDeadline(time.Now().Add(time.Second))
		hello := make([]byte, 2*sha256.Size)
		if _, err := io.ReadFull(c, hello); err != nil {
			t.Fatal(err)
		}
		key, side, nonce := m.key, "request", hello[:sha256.Size]
		switch mode {
		case "sibling":
			key = other
		case "replay":
			nonce = make([]byte, sha256.Size)
		case "reflected":
			side = "reply"
		}
		if sign(c, key, side, nonce, v) != nil {
			t.Fatal("could not exercise authentication")
		}
		b, err := io.ReadAll(c)
		c.Close()
		if err != nil || len(b) != 0 || len(m.accepted) != 0 {
			t.Fatal(mode, "incorrect receipt isolation")
		}
	}
	if _, err := os.Stat(path + ".pending"); !os.IsNotExist(err) {
		t.Fatal("unauthorized submission reached the spool")
	}
	t.Setenv("DF3_RUN_PROOF", m.key)
	if err := Send(t.Context(), v, io.Discard); err != nil {
		t.Fatal(err)
	}
	if got := <-m.accepted; got.Verdict != "APPROVE" || got.SHA != j.SHA {
		t.Fatal("real approval lost")
	}
	blob, err := os.ReadFile(path + ".pending")
	if err != nil || bytes.Contains(blob, []byte(m.key)) || strings.Contains(socket, m.key) {
		t.Fatal("capability stored")
	}
}
