package telegram

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/release"
	"df3/internal/strict"
	"encoding/hex"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

func mac(key, msg string) []byte {
	m := hmac.New(sha256.New, []byte(key))
	m.Write([]byte(msg))
	return m.Sum(nil)
}
func Init(raw, token string, owner, now int64) bool {
	if len(raw) > 8192 || owner <= 0 || !regexp.MustCompile(`^[1-9][0-9]*:[\w-]+$`).MatchString(token) {
		return false
	}
	seen := map[string]string{}
	var fields []string
	for item := range strings.SplitSeq(raw, "&") {
		k, v, ok := strings.Cut(item, "=")
		value, e := url.QueryUnescape(v)
		_, dup := seen[k]
		if !ok || e != nil || dup || !regexp.MustCompile(`^[a-z][a-z0-9_]*$`).MatchString(k) || strings.ContainsAny(value, "\x00\r\n") {
			return false
		}
		seen[k] = value
		if k != "hash" {
			fields = append(fields, k+"="+value)
		}
	}
	slices.Sort(fields)
	sig, e := hex.DecodeString(seen["hash"])
	if e != nil || !hmac.Equal(sig, mac(string(mac("WebAppData", token)), strings.Join(fields, "\n"))) {
		return false
	}
	at, e := strconv.ParseInt(seen["auth_date"], 10, 64)
	user, ok := strict.Object([]byte(seen["user"]))
	return ok && string(user["id"]) == strconv.FormatInt(owner, 10) && e == nil && seen["auth_date"] == strconv.FormatInt(at, 10) && at > 0 && now >= at && now-at <= 300
}

type Update struct {
	ID, Chat, Owner, Topic int64
	Text, Voice, Callback  string
}
type Config struct {
	TopicProjects                                           map[int64]string  `yaml:"topic_projects"`
	CommitBases                                             map[string]string `yaml:"commit_bases"`
	CockpitMessage                                          int64             `yaml:"cockpit_message_id"`
	Projects                                                []string
	Owner, Chat, Intake, Cockpit, NeedsYou, Shipped, Alerts int64
	Project                                                 string
}
type Button struct {
	Text string `json:"text"`
	Data string `json:"callback_data"`
}
type Post struct {
	Fact    string
	Topic   int64
	Text    string
	Buttons []Button
}
type Bridge struct {
	botID string
	Config
	B          *book.Book
	Transcribe func(context.Context, string) (string, error)
}

func (c Config) Valid() bool {
	seen := map[int64]bool{}
	for _, n := range []int64{c.Intake, c.NeedsYou, c.Shipped, c.Cockpit, c.Alerts} {
		if n <= 0 || seen[n] {
			return false
		}
		seen[n] = true
	}
	valid := regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
	ids := map[string]bool{}
	for _, p := range c.Projects {
		if !valid.MatchString(p) || ids[p] {
			return false
		}
		ids[p] = true
	}
	for topic, p := range c.TopicProjects {
		if topic <= 0 || seen[topic] || !valid.MatchString(p) {
			return false
		}
	}
	for p, base := range c.CommitBases {
		if !c.allows(p) || !release.Allowed(p) || !commitURL.MatchString(base) || strings.Contains(base, "..") || !book.Clean(base) {
			return false
		}
	}
	return c.CockpitMessage >= 0 && c.Owner > 0 && c.Chat != 0 && valid.MatchString(c.Project)
}

var commitURL = regexp.MustCompile(`^https://[a-zA-Z0-9.-]+(?:/[a-zA-Z0-9._-]+)+/?$`)

func (c Config) allows(p string) bool {
	if p == "" {
		return false
	}
	if p == c.Project || slices.Contains(c.Projects, p) {
		return true
	}
	for _, id := range c.TopicProjects {
		if p == id {
			return true
		}
	}
	return false
}
func (c Config) route(raw string) (string, error) {
	text := strings.TrimSpace(raw)
	if !strings.HasPrefix(text, "[") {
		return c.Project, nil
	}
	p, body, ok := strings.Cut(text[1:], "]")
	if !ok || !c.allows(p) || body == "" || !strings.ContainsAny(body[:1], " \t\r\n") || strings.TrimSpace(body) == "" || strings.HasPrefix(strings.TrimSpace(body), "[") {
		return "", book.ErrDenied
	}
	return p, nil
}
func (c Bridge) source() string {
	return fmt.Sprintf("tg:%x", sha256.Sum256([]byte(fmt.Sprintf("%s:%d:%d", c.botID, c.Owner, c.Chat))))
}
func (c Bridge) cursor() string {
	return fmt.Sprintf("forum:%x", sha256.Sum256([]byte(fmt.Sprintf("%s:%d:%d:%d:%d:%d", c.source(), c.Intake, c.Cockpit, c.NeedsYou, c.Shipped, c.Alerts))))
}
func (c Bridge) Receive(ctx context.Context, u Update) error {
	if !c.Valid() || u.Chat != c.Chat || u.Owner != c.Owner || u.ID < 1 {
		return book.ErrDenied
	}
	dedicated := c.TopicProjects[u.Topic]
	if (u.Topic == c.Intake || dedicated != "") && u.Callback == "" {
		text := u.Text
		if u.Voice != "" {
			if c.Transcribe == nil {
				return book.ErrDenied
			}
			var e error
			text, e = c.Transcribe(ctx, u.Voice)
			if e != nil {
				return e
			}
		}
		project, err := c.route(text)
		if err != nil {
			return err
		}
		if dedicated != "" {
			if strings.HasPrefix(strings.TrimSpace(text), "[") && project != dedicated {
				return book.ErrDenied
			}
			project = dedicated
		}
		return c.B.Change(0, "intake", func(x *book.Tx) error {
			r, e := x.Intake(project, text, text, fmt.Sprintf("%s:%d", c.source(), u.ID), 3)
			if e == nil && (r.Project != project || r.Raw != text) {
				return book.ErrDenied
			}
			return e
		})
	}
	if u.Topic != c.NeedsYou {
		return book.ErrDenied
	}
	parts := strings.Split(u.Callback, ":")
	if len(parts) != 3 {
		return book.ErrDenied
	}
	n, e := strconv.Atoi(parts[2])
	if e != nil {
		return book.ErrDenied
	}
	return c.B.Change(0, "answer", func(x *book.Tx) error {
		q := x.Questions[parts[0]]
		if n < 0 || n >= len(q.Options) || strconv.Itoa(n) != parts[2] || !c.allows(q.Project) || x.Tasks[q.Task].Project != q.Project {
			return book.ErrDenied
		}
		return x.Answer(q.ID, parts[1], n, q.Options[n].Text, false)
	})
}

// A negative cursor starts at the tail. Acknowledge only after delivery.
func (c Bridge) Posts(after int64) ([]Post, int64, error) {
	s, e := c.B.View(0)
	if e != nil || !c.Valid() {
		return nil, after, book.ErrDenied
	}
	return c.posts(s, after)
}
func (c Bridge) posts(s book.State, after int64) ([]Post, int64, error) {
	var out []Post
	latest := after
	for _, m := range s.History {
		latest = max(latest, m.At)
	}
	if after < 0 || latest == after {
		return nil, latest, nil
	}
	prefix := func(p string) string { return "[" + p + "] " }
	changed := slices.ContainsFunc(s.Changes, func(v book.Transition) bool { return v.At > after && c.allows(s.Tasks[v.ID].Project) })
	for _, r := range s.Requests {
		changed = changed || r.Created > after && c.allows(r.Project)
	}
	for _, m := range s.History {
		changed = changed || m.At > after && (m.Kind == "enroll" || m.Kind == "dispatch")
	}
	if changed {
		if cockpit := c.cockpit(s); cockpit.Topic != 0 && s.Signals[c.panelKey("body")].Ref != cockpit.Fact {
			out = append(out, cockpit)
		}
	}
	for _, q := range s.Questions {
		if q.At <= after || q.Status != "open" || !c.allows(q.Project) || s.Tasks[q.Task].Project != q.Project {
			continue
		}
		p := Post{Fact: "question:" + q.ID + ":" + q.SHA, Topic: c.NeedsYou, Text: prefix(q.Project) + q.ID + " · " + fault.Summary(q.Text, 950) + preview(s, q.Task, q.SHA)}
		for n, o := range q.Options {
			p.Buttons = append(p.Buttons, Button{o.Text, fmt.Sprintf("%s:%s:%d", q.ID, q.SHA, n)})
		}
		out = append(out, p)
	}
	for _, p := range s.Proofs {
		project := s.Tasks[p.Task].Project
		if p.At <= after || !c.allows(project) {
			continue
		}
		if release.Verified(s, p) {
			out = append(out, c.shipped(s, p))
		} else if p.Failed != "" || p.Merge != "" {
			out = append(out, Post{Fact: "proof:" + p.ID, Topic: c.Alerts, Text: prefix(project) + "Сбой выпуска · " + p.Task + " · RELEASE_" + strings.ToUpper(fault.Summary(p.Failed, 40))})
		}
	}
	for _, r := range s.Runs {
		project := s.Tasks[r.Task].Project
		if r.End > after && c.allows(project) && (r.Limit || r.Status == "timeout" || r.Status == "fail") {
			out = append(out, Post{Fact: "run:" + r.ID, Topic: c.Alerts, Text: prefix(project) + strings.TrimSpace(fmt.Sprintf("%s · %s · попытка %d · %s\n%s", r.Task, r.Role, r.Attempt, r.Status, fault.Summary(r.Error, 480)))})
		}
	}
	for id, signal := range s.Signals {
		if signal.At <= after {
			continue
		}
		switch signal.Kind {
		case "intake_error":
			project := strings.TrimPrefix(id, "intake_error:")
			if c.allows(project) {
				out = append(out, Post{Fact: fmt.Sprintf("intake:%s:%d", project, signal.At), Topic: c.Alerts, Text: prefix(project) + fault.Summary(signal.Ref, 300)})
			}
		case "probe_change":
			if signal.Ref == "QUOTA_UNAVAILABLE" {
				out = append(out, Post{Fact: fmt.Sprintf("%s:%d", id, signal.At), Topic: c.Alerts, Text: "QUOTA_UNAVAILABLE · " + strings.TrimPrefix(id, "probe_change:") + " · Проверьте источник квоты и авторизацию подписки"})
			}
		}
	}
	return out, latest, nil
}
