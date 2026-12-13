package fleet

import (
	"df3/internal/book"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestReadOnlyImport(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	write := func(name, text string) string {
		p := filepath.Join(dir, name)
		if e := os.WriteFile(p, []byte(text), 0600); e != nil {
			t.Fatal(e)
		}
		return p
	}
	docs := write("docs", fmt.Sprintf(`{"herdr-app":{"value":{"spaces":[{"id":"lab","folder":%q,"name":"one"}]}}}`, dir))
	policy := write("policy", `{"channel":"scope","route":{"repoId":"lab","base":"HEAD"}}`)
	file := write("fleet", "projects:\n  - repo_id: lab\n    repo_dir: "+dir+"\n    herdr_space_name: one\n    channel: scope\n    policy: "+policy+"\n")
	v, e := Load(file, docs, func(_, ch string) ([]Message, error) {
		m := Message{ID: "one", Text: "job", Channel: ch}
		m.Task.Needs = []string{"two"}
		return []Message{m, {ID: "two", Text: "next", Channel: ch}}, nil
	})
	if e != nil {
		t.Fatal(e)
	}
	x := &book.Tx{At: 1}
	for range 2 {
		if e = v.Apply(x); e != nil {
			t.Fatal(e)
		}
	}
	if len(x.Tasks) != 2 || len(x.Requests) != 2 || len(x.Words) != 2 || x.Tasks["T01"].Deps[0] != "T02" || x.Projects["lab"].Push {
		t.Fatal("import")
	}
	if _, e = Board("http://invalid", "scope"); e == nil {
		t.Fatal("origin")
	}
}
