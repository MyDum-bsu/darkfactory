package book

import (
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"
)

var ErrDenied = errors.New("invalid or stale binding")
var private = sync.OnceValue(func() *regexp.Regexp {
	// Bare numbers are common in telemetry. Require a country prefix or
	// phone groups that cannot be an ISO date followed by a clock time.
	const phone = `\+[1-9](?:[ ()-]*\d){9,14}\b|\b\d{3}[ -]\d{3}[ -](?:\d{4}|\d{2}[ -]\d{2})\b|\(\d{3}\) ?\d{3}[ -]?(?:\d{4}|\d{2}[ -]\d{2})\b`
	const keys = `\b(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza)[\w-]{10,}|\b\d{7,}:[\w-]{20,}|\bbearer[ \t]+[\w.~+/-]{5,}`
	return regexp.MustCompile(`(?i)[\w.+-]+@[\w.-]+\.[a-z]{2,}|-----BEGIN [^-]*PRIVATE KEY|/(home|Users)/[^/\s)"']+|` + keys + "|" + phone)
})

const credentialField = `(?i)(?:password|passwd|api[-_]?key|authorization|secret|token)["']?[ \t]*(?::=?|=)[ \t]*`

var quotedCredential = regexp.MustCompile(credentialField + `(?:"[^"\r\n]{6,}"|'[^'\r\n]{6,}'|\x60[^\x60\r\n]{6,}\x60)(?:$|[\s,;})\]+])`)
var bareCredential = regexp.MustCompile(credentialField + `([^\s"',;{}()\x60]{6,})(?:$|[\s,;})])`)
var sourceReference = regexp.MustCompile(`^(?:string|undefined|\$\w+|process\.env\.\w+|[a-zA-Z_]\w*\.[A-Z]\w*|(?:config|env|this)\.\w+)$`)

func Sensitive(text string) bool {
	if private().MatchString(text) || quotedCredential.MatchString(text) {
		return true
	}
	// The bare form requires a value terminator, so a call such as
	// os.Getenv(...) cannot match on the function name alone.
	for _, match := range bareCredential.FindAllStringSubmatch(text, -1) {
		if !sourceReference.MatchString(match[1]) {
			return true
		}
	}
	return false
}

const DefaultMaxDocumentBytes = 512 * 1024

func Clean(text string) bool {
	return strings.TrimSpace(text) != "" && len(text) <= 16384 && !Sensitive(text) && !strings.ContainsRune(text, 0)
}
func CleanDocument(text string, maxBytes int) bool {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxDocumentBytes
	}
	return len(text) > 0 && len(text) <= maxBytes && utf8.ValidString(text) && strings.TrimSpace(text) != "" && !strings.ContainsRune(text, 0) && !Sensitive(text)
}
func (x *Tx) Intake(project, text, outcome, source string, priority int) (Request, error) {
	return x.IntakeWithProfile(project, text, outcome, source, "", priority)
}
func (x *Tx) IntakeWithProfile(project, text, outcome, source, profile string, priority int) (Request, error) {
	proj := x.Projects[project]
	if proj.ID == "" || !Clean(text) || !Clean(outcome) || priority < 1 || priority > 5 {
		return Request{}, ErrDenied
	}
	if profile != "" {
		if !ValidProfile(profile) {
			return Request{}, ErrDenied
		}
	} else if proj.DefaultProfile != "" {
		if !ValidProfile(proj.DefaultProfile) {
			return Request{}, ErrDenied
		}
		profile = proj.DefaultProfile
	}
	if source != "" {
		for _, r := range x.Requests {
			if r.Source == source {
				return r, nil
			}
		}
	}
	title := []rune(strings.Split(text, "\n")[0])
	r := Request{ID: fmt.Sprintf("R%d", len(x.Requests)+1), Project: project, Raw: text, Title: string(title[:min(90, len(title))]), Outcome: outcome, Source: source, Profile: profile, Priority: priority, Status: "intake", Created: x.At}
	x.Put(r)
	x.Put(Word{ID: fmt.Sprintf("W%d", len(x.Words)+1), Request: r.ID, Text: text, At: x.At})
	return r, nil
}

func isReworkLimitQuestion(kind, text string) bool {
	return kind == "decision" && strings.HasPrefix(text, "REWORK_LIMIT · ")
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
	if isReworkLimitQuestion(kind, text) {
		q.Options[0].Text = "Дать ещё 2 попытки"
	}
	if kind == "auth" {
		q.Options[0].Text = "Повторить после восстановления доступа"
	}
	if kind == "release_confirm" {
		q.Options = []Option{{"Подтвердить push и deploy", true}, {"Остановить выпуск", false}}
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
	d := Decision{ID: x.nextDecisionID(), Task: t.ID, SHA: sha, Question: id, Choice: choice, Reason: reason, At: x.At, Actor: "owner"}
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
	} else if isReworkLimitQuestion(q.Kind, q.Text) && choice == 0 {
		t.Max += 2
		t.Rework++ // The next worker consumes the first of the two granted attempts.
		t.ResumeCheckSHA = ""
		t.Status = "rework"
	} else if q.Kind == "auth" || q.Kind == "release_confirm" {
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
