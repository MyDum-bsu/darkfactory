package telegram

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"df3/internal/book"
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
	Owner, Chat, Intake, Cockpit, NeedsYou, Shipped, Alerts int64
	Project                                                 string
}
type Button struct {
	Text string `json:"text"`
	Data string `json:"callback_data"`
}
type Post struct {
	Topic   int64
	Text    string
	Buttons []Button
}
type Bridge struct {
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
	return c.Owner > 0 && c.Chat != 0 && c.Project != ""
}
func (c Bridge) Receive(ctx context.Context, u Update) error {
	if !c.Valid() || u.Chat != c.Chat || u.Owner != c.Owner || u.ID < 1 {
		return book.ErrDenied
	}
	if u.Topic == c.Intake && u.Callback == "" {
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
		return c.B.Change(0, "intake", func(x *book.Tx) error {
			_, e := x.Intake(c.Project, text, text, fmt.Sprintf("tg:%d", u.ID), 3)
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
		if n < 0 || n >= len(q.Options) || q.Project != c.Project {
			return book.ErrDenied
		}
		return x.Answer(q.ID, parts[1], n, q.Options[n].Text, false)
	})
}

// A nil cursor starts at the tail. Acknowledge only after delivery.
func (c Bridge) Posts(after int64) ([]Post, int64, error) {
	s, e := c.B.View(0)
	if e != nil || !c.Valid() {
		return nil, after, book.ErrDenied
	}
	var out []Post
	latest := after
	for _, m := range s.History {
		latest = max(latest, m.At)
	}
	if after < 0 || latest == after {
		return nil, latest, nil
	}
	active := 0
	for _, t := range s.Tasks {
		if t.Project == c.Project && t.Status != "done" {
			active++
		}
	}
	changed := false
	for _, v := range s.Changes {
		if v.At > after && s.Tasks[v.ID].Project == c.Project {
			changed = true
		}
	}
	for _, v := range s.Requests {
		if v.Created > after && v.Project == c.Project {
			changed = true
		}
	}
	if changed {
		out = append(out, Post{Topic: c.Cockpit, Text: fmt.Sprintf("В работе и ожидании · %d", active)})
	}
	for _, q := range s.Questions {
		if q.At <= after || q.Status != "open" || q.Project != c.Project {
			continue
		}
		p := Post{Topic: c.NeedsYou, Text: q.ID + " · " + q.Text}
		for n, o := range q.Options {
			p.Buttons = append(p.Buttons, Button{o.Text, fmt.Sprintf("%s:%s:%d", q.ID, q.SHA, n)})
		}
		out = append(out, p)
	}
	for _, p := range s.Proofs {
		if p.At <= after || s.Tasks[p.Task].Project != c.Project {
			continue
		}
		if release.Verified(s, p) {
			out = append(out, Post{Topic: c.Shipped, Text: "Выпуск подтверждён в книге · " + p.SHA[:7] + " · проверки, приёмка и дымовой тест пройдены"})
		} else {
			out = append(out, Post{Topic: c.Alerts, Text: "Сбой выпуска · " + p.Task})
		}
	}
	for _, r := range s.Runs {
		if r.End > after && s.Tasks[r.Task].Project == c.Project && (r.Limit || r.Status == "timeout" || r.Status == "fail") {
			out = append(out, Post{Topic: c.Alerts, Text: "Проверьте запуск · " + r.Task})
		}
	}
	return out, latest, nil
}
