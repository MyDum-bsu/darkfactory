package telegram

import (
	"bytes"
	"context"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/strict"
	"encoding/json"
	"errors"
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
		ID      string `json:"id"`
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

func (t bot) call(ctx context.Context, method string, payload any) (json.RawMessage, error) {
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
		return nil, fault.New("TELEGRAM_NETWORK", "Check Telegram connectivity and polling timeout")
	}
	defer res.Body.Close()
	if res.StatusCode >= 500 || res.StatusCode == http.StatusTooManyRequests || res.StatusCode == http.StatusRequestTimeout {
		return nil, fault.New("TELEGRAM_NETWORK", fmt.Sprintf("%s returned HTTP %d", method, res.StatusCode))
	}
	var response struct {
		Ok          bool
		Result      json.RawMessage
		Description string
	}
	if strict.Read(res.Body, 4<<20, &response) != nil {
		return nil, fault.New("TELEGRAM_REPLY", "Expected a valid Telegram response")
	}
	if res.StatusCode != http.StatusOK || !response.Ok {
		if res.StatusCode == http.StatusBadRequest && method == "editMessageText" && strings.HasPrefix(response.Description, "Bad Request: message is not modified") {
			return nil, nil
		}
		return nil, fault.New("TELEGRAM_API", fmt.Sprintf("%s returned HTTP %d. Check chat, topic, bot rights and message ID", method, res.StatusCode))
	}
	return response.Result, nil
}
func Serve(ctx context.Context, c Bridge, asr string) error {
	token := bot(os.Getenv("TELEGRAM_BOT_TOKEN"))
	if !c.Valid() || !regexp.MustCompile(`^[1-9][0-9]*:[\w-]+$`).MatchString(string(token)) {
		return fault.New("TELEGRAM_CONFIG", "Check bot credential, owner, chat, distinct topics and project routes")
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
	return c.poll(ctx, token.call)
}

func (c Bridge) poll(ctx context.Context, call transport) error {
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
	if initial := c.cockpit(s); initial.Topic != 0 {
		if e = c.deliver(ctx, call, s, initial); e != nil {
			return e
		}
	}
	backoff := time.Second
	for ctx.Err() == nil {
		raw, e := call(ctx, "getUpdates", map[string]any{"offset": offset, "timeout": 5})
		if e != nil {
			var f *fault.Fault
			if !errors.As(e, &f) || f.Code != "TELEGRAM_NETWORK" {
				return e
			}
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(backoff):
				backoff = min(2*backoff, 30*time.Second)
				continue
			}
		}
		backoff = time.Second
		var updates []event
		if strict.Decode(raw, &updates) != nil {
			return fault.New("TELEGRAM_UPDATES", "Malformed Telegram update batch")
		}
		for _, v := range updates {
			if v.ID < offset || v.ID <= 0 {
				continue
			}
			u := v.update()
			if v.Callback.ID != "" {
				// A stale callback may already have expired. Acknowledging it
				// grants no authority and must never replay a decision.
				_, _ = call(ctx, "answerCallbackQuery", map[string]string{"callback_query_id": v.Callback.ID})
			}
			if u.Owner == c.Owner && u.Chat == c.Chat && (u.Topic == c.Intake || c.TopicProjects[u.Topic] != "" || u.Topic == c.NeedsYou && u.Callback != "") {
				if e = c.Receive(ctx, u); e != nil && e != book.ErrDenied {
					var exit *exec.ExitError
					if u.Voice == "" || !errors.As(e, &exit) || exit.ExitCode() <= 0 || exit.ExitCode() == 75 {
						return e
					}
					fmt.Fprintln(os.Stderr, "TELEGRAM_ASR · Voice transcription failed permanently. Skipping this update")
				}
			}
			offset = v.ID + 1
		}
		s, e = c.B.View(0)
		if e != nil {
			return e
		}
		posts, end, e := c.posts(s, after)
		if e != nil {
			return e
		}
		sort.Slice(posts, func(i, j int) bool { return posts[i].Text < posts[j].Text })
		for _, p := range posts {
			if e = c.deliver(ctx, call, s, p); e != nil {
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
		}
	}
	return nil
}
