package telegram

import (
	"df3/internal/book"
	"path/filepath"
	"strings"
	"testing"
)

func TestPortfolio(t *testing.T) {
	b, e := book.Open(filepath.Join(t.TempDir(), "private", "book.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	c := Bridge{Config: Config{Owner: 1, Chat: -1, Intake: 2, Cockpit: 3, Alerts: 4, NeedsYou: 5, Shipped: 6, Project: "alpha", Projects: []string{"beta"}}, B: b}
	if e = b.Change(1, "seed", func(x *book.Tx) error {
		for _, id := range []string{"alpha", "beta", "other"} {
			x.Put(book.Project{ID: id})
			t := book.Task{ID: id, Project: id, Status: "queued", SHA: strings.Repeat("a", 40)}
			x.Put(t)
			if err := x.Ask(t, "red_stop", "Остановить?", false); err != nil {
				return err
			}
		}
		for _, id := range []string{"a", "b"} {
			x.Put(book.Run{ID: id, Task: "beta", End: 1, Status: "fail"})
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	u := Update{ID: 1, Chat: -1, Owner: 1, Topic: 2}
	for _, text := range []string{"[other] denied", "[beta] [alpha] invalid", "[alpha]", "[beta]no-space", " [unknown"} {
		u.Text = text
		if c.Receive(t.Context(), u) == nil {
			t.Fatal(text)
		}
	}
	u.Text = "[beta] exact\nwords"
	if e = c.Receive(t.Context(), u); e != nil {
		t.Fatal(e)
	}
	u.Text = "conflict"
	if c.Receive(t.Context(), u) == nil {
		t.Fatal("update replay")
	}
	u.ID++
	if e = c.Receive(t.Context(), u); e != nil {
		t.Fatal(e)
	}
	s, _ := b.View(0)
	if s.Words["W1"].Text != "[beta] exact\nwords" || s.Requests["R1"].Project != "beta" || s.Requests["R2"].Project != "alpha" {
		t.Fatal("routing")
	}
	posts, _, e := c.Posts(0)
	if e != nil {
		t.Fatal(e)
	}
	alerts := map[string]bool{}
	var callback string
	for _, p := range posts {
		if !strings.HasPrefix(p.Text, "[beta] ") && !strings.HasPrefix(p.Text, "[alpha] ") {
			t.Fatal(p)
		}
		if p.Topic == 4 {
			alerts[p.Fact] = true
		}
		if p.Topic == 5 && strings.HasPrefix(p.Text, "[beta]") {
			callback = p.Buttons[0].Data
		}
	}
	if len(alerts) != 2 || callback == "" {
		t.Fatal(posts)
	}
	u.ID++
	u.Topic = 5
	u.Callback = callback
	denied := c
	denied.Projects = nil
	if denied.Receive(t.Context(), u) == nil || c.Receive(t.Context(), u) != nil {
		t.Fatal("unauthorized answer")
	}
	denied.Chat--
	if c.cursor() == denied.cursor() {
		t.Fatal("chat drift")
	}
}
