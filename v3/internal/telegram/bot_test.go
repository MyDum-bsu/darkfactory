package telegram

import (
	"context"
	"df3/internal/book"
	"df3/internal/fault"
	"encoding/json"
	"os/exec"
	"testing"
	"time"
)

func TestPollRecovery(t *testing.T) {
	c := testForum(t)
	if err := c.B.Change(1, "enroll", func(x *book.Tx) error {
		x.Put(book.Project{ID: "index"})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	c.Transcribe = func(ctx context.Context, _ string) (string, error) {
		return "", exec.CommandContext(ctx, "/bin/false").Run()
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	polls, answers := 0, 0
	start := time.Now()
	call := func(_ context.Context, method string, payload any) (json.RawMessage, error) {
		switch method {
		case "getUpdates":
			polls++
			offset := payload.(map[string]any)["offset"].(int64)
			switch polls {
			case 1:
				return nil, fault.New("TELEGRAM_NETWORK", "transient")
			case 2:
				if offset != 0 || time.Since(start) < time.Second {
					t.Fatal("lost offset or busy retry")
				}
				return json.RawMessage(`[
					{"update_id":11,"message":{"chat":{"id":-3},"from":{"id":2},"message_thread_id":4,"voice":{"file_id":"bad"}}},
					{"update_id":12,"callback_query":{"id":"cb","from":{"id":2},"message":{"chat":{"id":-3},"message_thread_id":5},"data":"stale"}},
					{"update_id":13,"message":{"chat":{"id":-3},"from":{"id":2},"message_thread_id":4,"text":"next"}}
				]`), nil
			default:
				if offset != 14 {
					t.Fatalf("wrong offset %d", offset)
				}
				cancel()
				return nil, fault.New("TELEGRAM_NETWORK", "poll cancelled")
			}
		case "answerCallbackQuery":
			answers++
			if payload.(map[string]string)["callback_query_id"] != "cb" {
				t.Fatal("callback binding")
			}
			return nil, fault.New("TELEGRAM_API", "expired callback")
		case "sendMessage":
			return json.RawMessage(`{"message_id":23}`), nil
		}
		return json.RawMessage("true"), nil
	}
	if err := c.poll(ctx, call); err != nil {
		t.Fatal(err)
	}
	s, err := c.B.View(0)
	if err != nil || s.Signals[c.cursor()].Ref != "14" || polls != 3 || answers != 1 || len(s.Requests) != 1 || s.Requests["R1"].Raw != "next" {
		t.Fatal("poll did not recover", polls, answers, err)
	}
}
