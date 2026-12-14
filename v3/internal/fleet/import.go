// Package fleet reads enrollment metadata, never grants authority from legacy policy.
package fleet

import (
	"context"
	"crypto/sha256"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/runtime"
	"df3/internal/strict"
	"encoding/json"
	"fmt"
	"gopkg.in/yaml.v3"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"time"
)

type Entry struct {
	Repo            string `yaml:"repo_id"`
	Dir             string `yaml:"repo_dir"`
	Space           string `yaml:"herdr_space_name"`
	DefaultProfile  string `yaml:"default_profile"`
	Channel, Policy string
}
type Message struct {
	ID, Text, Channel string
	Task              struct {
		State string
		Needs []string
	}
}
type Source func(string, string) ([]Message, error)

func Board(endpoint, channel string) ([]Message, error) {
	u, e := url.Parse(endpoint)
	if e != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || !regexp.MustCompile(`^[a-z0-9][a-z0-9/-]*$`).MatchString(channel) {
		return nil, book.ErrDenied
	}
	var out []Message
	after := ""
	seen := map[string]bool{}
	for range 100 {
		args := []string{"--url", endpoint, "tasks", channel, "--state", "open", "--limit", "200", "--json"}
		if after != "" {
			args = append(args, "--after", after)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		b, e := exec.CommandContext(ctx, "vb", args...).Output()
		cancel()
		var page struct {
			Tasks  []struct{ Message Message }
			Cursor string
		}
		if e != nil || json.Unmarshal(b, &page) != nil || page.Tasks == nil {
			return nil, book.ErrDenied
		}
		if len(page.Tasks) == 0 {
			return out, nil
		}
		for _, row := range page.Tasks {
			m := row.Message
			if m.Channel != channel || m.ID == "" || seen[m.ID] {
				return nil, book.ErrDenied
			}
			seen[m.ID] = true
			out = append(out, m)
		}
		if page.Cursor == "" {
			return out, nil
		}
		if after == page.Cursor {
			return nil, book.ErrDenied
		}
		after = page.Cursor
	}
	return nil, book.ErrDenied
}

type Import struct {
	Projects []book.Project
	Rows     map[string][]Message
}

func Load(path, docs string, source Source) (Import, error) {
	var doc struct{ Projects []Entry }
	var i Import
	i.Rows = map[string][]Message{}
	b, e := os.ReadFile(path)
	if e != nil || yaml.Unmarshal(b, &doc) != nil || len(doc.Projects) == 0 {
		return i, fault.New("FLEET_YAML", "Check --config and the nonempty projects list")
	}
	registry, e := runtime.ReadRegistry(docs)
	if e != nil {
		return i, e
	}
	for n, v := range doc.Projects {
		invalid := func(code, cause string) error {
			return fault.New(code, fmt.Sprintf("Fleet entry %d. %s", n+1, cause))
		}
		var p struct {
			Channel, BoardURL string
			Route             struct{ RepoID, HerdrSpaceID, Base string }
		}
		if !filepath.IsAbs(v.Policy) || !regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`).MatchString(v.Repo) || !book.Clean(v.Channel) {
			return i, invalid("FLEET_PROJECT", "Check policy path, repo_id and channel")
		}
		b, e = os.ReadFile(v.Policy)
		if e != nil || strict.Decode(b, &p) != nil || v.Repo != p.Route.RepoID || p.Channel != v.Channel {
			return i, invalid("FLEET_POLICY", "Check policy readability, route and channel binding")
		}
		slots := 1
		space, e := registry.Resolve(v.Dir, v.Repo, v.Space, p.Route.HerdrSpaceID)
		if e == runtime.ErrSpaceAbsent {
			slots = 0
		} else if e != nil {
			return i, invalid("FLEET_SPACE", "Check repository directory, Herdr space name and pinned ID for conflicts")
		}
		if _, ok := i.Rows[v.Repo]; ok {
			return i, invalid("FLEET_DUPLICATE", "Each repo_id must be unique")
		}
		if v.DefaultProfile != "" && !book.ValidProfile(v.DefaultProfile) {
			return i, invalid("FLEET_PROFILE", "Use quick, feature, hardened or research for default_profile")
		}
		i.Projects = append(i.Projects, book.Project{ID: v.Repo, Name: v.Repo, DefaultProfile: v.DefaultProfile, Rank: n + 1, Channel: v.Channel, Space: space, Base: p.Route.Base, Slots: slots})
		i.Rows[v.Repo] = nil
		if source != nil {
			i.Rows[v.Repo], e = source(p.BoardURL, v.Channel)
			if e != nil {
				return i, invalid("FLEET_BOARD", "Check the loopback Board URL, channel, vb client and task pagination")
			}
		}
	}
	return i, nil
}
func (i Import) Apply(x *book.Tx) error {
	for _, p := range i.Projects {
		old := x.Projects[p.ID]
		if old.Space != "" && p.Space != "" && old.Space != p.Space {
			return fault.New("SPACE_DRIFT", "Book space differs from the registered import source")
		}
		if old.ID == "" || old.Space == "" && p.Space != "" && old.Slots == 0 && !old.Push {
			x.Put(p)
		}
		key := func(id string) string { return fmt.Sprintf("board:%x", sha256.Sum256([]byte(p.ID+"/"+id))) }
		ids := map[string]string{}
		for _, t := range x.Tasks {
			ids[t.Source] = t.ID
		}
		n := len(x.Tasks)
		for _, m := range i.Rows[p.ID] {
			if ids[key(m.ID)] == "" {
				n++
				ids[key(m.ID)] = fmt.Sprintf("T%02d", n)
			}
		}
		for _, m := range i.Rows[p.ID] {
			k := key(m.ID)
			id := ids[k]
			if x.Tasks[id].ID != "" {
				continue
			}
			text := m.Text
			if !book.Clean(text) {
				text = "Скрытая задача"
			}
			r, e := x.Intake(p.ID, text, "Импорт из Board", k, 3)
			if e != nil {
				return e
			}
			r.Status = "blocked"
			x.Put(r)
			t := book.Task{ID: id, Project: p.ID, Request: r.ID, Role: "worker", Title: r.Title, Priority: 3, Status: "queued", Source: k, Created: x.At}
			for _, dep := range m.Task.Needs {
				if d := ids[key(dep)]; d != "" {
					t.Deps = append(t.Deps, d)
					t.Status = "waiting_deps"
				}
			}
			x.Put(t)
		}
	}
	return nil
}
