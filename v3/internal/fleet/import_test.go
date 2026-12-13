package fleet

import (
	"df3/internal/book"
	"df3/internal/runtime"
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

func TestMissingSpaceIsShadowOnly(t *testing.T) {
	root := t.TempDir()
	create := func(name, data string) string {
		f := filepath.Join(root, name)
		if err := os.WriteFile(f, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		return f
	}
	policy := create("policy", `{"channel":"sample","route":{"repoId":"lab","herdrSpaceId":"pinned"}}`)
	input := create("fleet", fmt.Sprintf("projects:\n  - repo_id: lab\n    repo_dir: %s\n    herdr_space_name: one\n    channel: sample\n    policy: %s\n", root, policy))
	docs := func(rows string) string {
		return create("docs", `{"herdr-app":{"value":{"spaces":[`+rows+`]}}}`)
	}
	missing := docs("")
	if _, err := runtime.Space(missing, root, "lab", "one", "pinned"); err != runtime.ErrSpaceAbsent {
		t.Fatal("missing enrollment authorized")
	}
	shadow, err := Load(input, missing, nil)
	if err != nil || len(shadow.Projects) != 1 {
		t.Fatal(err)
	}
	x := &book.Tx{At: 10}
	if err = shadow.Apply(x); err != nil {
		t.Fatal(err)
	}
	if p := x.Projects["lab"]; p.Slots != 0 || p.Space != "" || p.Push {
		t.Fatal("inactive project acquired execution authority")
	}
	correct := fmt.Sprintf(`{"id":"pinned","folder":%q,"name":"one","repo_id":"lab"}`, root)
	for _, rows := range []string{
		correct + "," + correct,
		`{"id":"pinned","name":"other"}`,
		fmt.Sprintf(`{"id":"moved","folder":%q,"name":"one"}`, root),
		fmt.Sprintf(`{"id":"pinned","folder":%q,"name":"other"}`, root),
		fmt.Sprintf(`{"id":"pinned","folder":%q,"name":"one","repo_id":"wrong"}`, root),
	} {
		if _, err = Load(input, docs(rows), nil); err == nil {
			t.Fatal("conflicting enrollment accepted")
		}
	}
	if _, err = Load(input, create("docs", "{}"), nil); err == nil {
		t.Fatal("missing registry accepted")
	}
	registered, err := Load(input, docs(correct), nil)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = registered.Apply(x); err != nil {
			t.Fatal(err)
		}
	}
	if p := x.Projects["lab"]; p.Space != "pinned" || p.Slots != 1 || p.Push || len(x.Projects) != 1 {
		t.Fatal("restored space")
	}
}
