package book

import (
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"
)

var ErrDenied = errors.New("invalid or stale binding")
var private = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`(?i)([\w.+-]+@[\w.-]+\.[a-z]{2,}|-----BEGIN [^-]*PRIVATE KEY|(?:password|passwd|api[-_]?key|authorization|secret|token)["']?\s*[:=]\s*["']?[^\s]{6,}|bearer\s+\S{5,}|(?:sk-|gh[pousr]_|AKIA|AIza)[\w-]{10,}|\b\d{7,}:[\w-]{20,}|/(home|Users)/[^/ ]+|(?:\+\d[ ()-]*)?(?:\d[ ()-]*){10,15}\b)`)
})

func Sensitive(text string) bool { return private().MatchString(text) }
func Clean(text string) bool {
	return strings.TrimSpace(text) != "" && len(text) <= 16384 && !Sensitive(text) && !strings.ContainsRune(text, 0)
}
func (x *Tx) Intake(project, text, outcome, source string, priority int) (Request, error) {
	if x.Projects[project].ID == "" || !Clean(text) || !Clean(outcome) || priority < 1 || priority > 5 {
		return Request{}, ErrDenied
	}
	if source != "" {
		for _, r := range x.Requests {
			if r.Source == source {
				return r, nil
			}
		}
	}
	title := []rune(strings.Split(text, "\n")[0])
	r := Request{ID: fmt.Sprintf("R%d", len(x.Requests)+1), Project: project, Raw: text, Title: string(title[:min(90, len(title))]), Outcome: outcome, Source: source, Priority: priority, Status: "intake", Created: x.At}
	x.Put(r)
	x.Put(Word{ID: fmt.Sprintf("W%d", len(x.Words)+1), Request: r.ID, Text: text, At: x.At})
	return r, nil
}

// Only the typed local scheduling preference is eligible. No free text is authority.
func (x *Tx) Ask(t Task, kind, text string, enrolled bool) error {
	if t.ID == "" || t.SHA == "" || x.Tasks[t.ID].SHA != t.SHA || x.Tasks[t.ID].Project != t.Project || !Clean(text) {
		return ErrDenied
	}
	for _, q := range x.Questions {
		if q.Task == t.ID && q.Status == "open" {
			return ErrDenied
		}
	}
	q := Question{ID: fmt.Sprintf("Q%d", len(x.Questions)+1), Task: t.ID, Project: t.Project, Kind: kind, Text: text, SHA: t.SHA, Status: "open", At: x.At, Options: []Option{{"Оставить на паузе", true}, {"Остановить задачу", false}}}
	if kind == "auth" {
		q.Options[0].Text = "Повторить после восстановления доступа"
	}
	if kind == "timer" && text == "Снизить приоритет до 4?" {
		q.Options = []Option{{"Снизить до 4", true}, {"Сохранить", false}}
		q.Reversible = true
		if enrolled {
			at := x.At + 300000
			q.Auto = &at
		}
	}
	t.Status = "waiting_owner"
	x.Put(t)
	x.Put(q)
	return nil
}
func (x *Tx) Answer(id, sha string, choice int, reason string, auto bool) error {
	q := x.Questions[id]
	t := x.Tasks[q.Task]
	if q.Status != "open" || t.Status != "waiting_owner" || q.SHA != sha || sha == "" || t.SHA != sha || choice < 0 || choice >= len(q.Options) || !Clean(reason) {
		return ErrDenied
	}
	d := Decision{ID: fmt.Sprintf("D%d", len(x.Decisions)+1), Task: t.ID, SHA: sha, Question: id, Choice: choice, Reason: reason, At: x.At, Actor: "owner"}
	q.Status = "answered"
	if auto {
		if q.Kind != "timer" || !q.Reversible || q.Auto == nil || *q.Auto > x.At || choice != 0 {
			return ErrDenied
		}
		d.Actor = "default"
		q.Status = "auto_accepted"
	} else {
		x.Put(Word{ID: fmt.Sprintf("W%d", len(x.Words)+1), Request: t.Request, Task: t.ID, Decision: d.ID, Text: reason, At: x.At})
	}
	if q.Reversible {
		if choice == 0 {
			t.Priority = 4
		}
		t.Status = "queued"
	} else if choice == 1 {
		t.Status = "stopped"
	} else if q.Kind == "auth" {
		t.Status = "queued"
	} else {
		t.Status = "failed"
	}
	x.Put(t)
	x.Put(q)
	x.Put(d)
	return nil
}
func (x *Tx) Defaults(project string) error {
	for _, id := range slices.Sorted(maps.Keys(x.Questions)) {
		q := x.Questions[id]
		if q.Project == project && q.Status == "open" && q.Auto != nil && *q.Auto <= x.At {
			if e := x.Answer(q.ID, q.SHA, 0, q.Options[0].Text, true); e != nil {
				return e
			}
		}
	}
	return nil
}
