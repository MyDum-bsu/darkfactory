package telegram

import (
	"bytes"
	"context"
	"df3/internal/book"
	"df3/internal/strict"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

type identity struct {
	ID int64 `json:"id"`
}
type message struct {
	Chat, From identity
	Text       string
	Topic      int64 `json:"message_thread_id"`
	Voice      struct {
		File string `json:"file_id"`
	}
}
type event struct {
	ID       int64 `json:"update_id"`
	Message  message
	Callback struct {
		From    identity
		Data    string
		Message message
	} `json:"callback_query"`
}

func (v event) update() Update {
	m := v.Message
	if v.Callback.Data != "" {
		m = v.Callback.Message
		m.From = v.Callback.From
	}
	return Update{v.ID, m.Chat.ID, m.From.ID, m.Topic, m.Text, m.Voice.File, v.Callback.Data}
}

type bot string

func (t bot) call(ctx context.Context, method string, payload any) ([]event, error) {
	b, e := json.Marshal(payload)
	if e != nil {
		return nil, e
	}
	req, e := http.NewRequestWithContext(ctx, "POST", "https://api.telegram.org/bot"+string(t)+"/"+method, bytes.NewReader(b))
	if e != nil {
		return nil, book.ErrDenied
	}
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return book.ErrDenied }}
	res, e := client.Do(req)
	if e != nil {
		return nil, book.ErrDenied
	}
	defer res.Body.Close()
	var response struct {
		Ok     bool
		Result json.RawMessage
	}
	if res.StatusCode != http.StatusOK || strict.Read(res.Body, 4<<20, &response) != nil || !response.Ok {
		return nil, book.ErrDenied
	}
	var updates []event
	if method == "getUpdates" && json.Unmarshal(response.Result, &updates) != nil {
		return nil, book.ErrDenied
	}
	return updates, nil
}
func Serve(ctx context.Context, c Bridge, asr string) error {
	token := bot(os.Getenv("TELEGRAM_BOT_TOKEN"))
	if !c.Valid() || !regexp.MustCompile(`^[1-9][0-9]*:[\w-]+$`).MatchString(string(token)) {
		return book.ErrDenied
	}
	if filepath.IsAbs(asr) {
		c.Transcribe = func(ctx context.Context, id string) (string, error) {
			if !regexp.MustCompile(`^[a-zA-Z0-9_-]+$`).MatchString(id) {
				return "", book.ErrDenied
			}
			ctx, cancel := context.WithTimeout(ctx, time.Minute)
			defer cancel()
			cmd := exec.CommandContext(ctx, asr, id)
			cmd.Env = []string{"PATH=/usr/bin:/bin", "TELEGRAM_BOT_TOKEN=" + string(token)}
			b, e := cmd.Output()
			return strings.TrimSuffix(string(b), "\n"), e
		}
	}
	c.botID, _, _ = strings.Cut(string(token), ":")
	cursor := c.cursor()
	offset := int64(0)
	s, e := c.B.View(0)
	if e != nil {
		return e
	}
	after := s.Signals[cursor].At
	if after == 0 {
		if e = c.B.Change(0, "cursor", func(x *book.Tx) error {
			if x.Signals[cursor].ID != "" {
				return book.ErrDenied
			}
			after = x.At
			x.Put(book.Signal{ID: cursor, At: after, Kind: "cursor", Ref: "0"})
			return nil
		}); e != nil {
			return e
		}
	}
	fmt.Sscan(s.Signals[cursor].Ref, &offset)
	for ctx.Err() == nil {
		updates, e := token.call(ctx, "getUpdates", map[string]any{"offset": offset, "timeout": 5})
		if e != nil {
			return e
		}
		for _, v := range updates {
			if v.ID < offset || v.ID <= 0 {
				continue
			}
			u := v.update()
			if u.Owner == c.Owner && u.Chat == c.Chat && (u.Topic == c.Intake || u.Topic == c.NeedsYou && u.Callback != "") {
				if e = c.Receive(ctx, u); e != nil && e != book.ErrDenied {
					return e
				}
			}
			offset = v.ID + 1
		}
		posts, end, e := c.Posts(after)
		if e != nil {
			return e
		}
		sort.Slice(posts, func(i, j int) bool { return posts[i].Text < posts[j].Text })
		for _, p := range posts {
			key := fmt.Sprintf("post:%x", mac(cursor, fmt.Sprintf("%d:%s", p.Topic, p.Fact)))
			if s.Signals[key].ID != "" {
				continue
			}
			data := map[string]any{"chat_id": c.Chat, "message_thread_id": p.Topic, "text": p.Text}
			if len(p.Buttons) > 0 {
				data["reply_markup"] = map[string]any{"inline_keyboard": [][]Button{p.Buttons}}
			}
			if _, e = token.call(ctx, "sendMessage", data); e != nil {
				return e
			}
			if e = c.B.Change(0, "delivery", func(x *book.Tx) error { x.Put(book.Signal{ID: key, At: x.At, Kind: "sent"}); return nil }); e != nil {
				return e
			}
		}
		if len(updates) > 0 || len(posts) > 0 {
			after = end
			if e = c.B.Change(0, "cursor", func(x *book.Tx) error {
				x.Put(book.Signal{ID: cursor, At: end, Ref: fmt.Sprint(offset), Kind: "cursor"})
				return nil
			}); e != nil {
				return e
			}
			s, e = c.B.View(0)
			if e != nil {
				return e
			}
		}
	}
	return nil
}
