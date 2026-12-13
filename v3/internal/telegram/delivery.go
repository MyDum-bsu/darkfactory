package telegram

import (
	"context"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/strict"
	"encoding/json"
	"fmt"
	"strconv"
)

type transport func(context.Context, string, any) (json.RawMessage, error)

func (c Bridge) panelKey(field string) string {
	// The panel remains the same when other forum topics or project routes change.
	return fmt.Sprintf("panel:%x:%s", mac(c.source(), fmt.Sprint(c.Cockpit)), field)
}

func (c Bridge) record(values map[string]string) error {
	return c.B.Change(0, "delivery", func(x *book.Tx) error {
		for key, ref := range values {
			x.Put(book.Signal{ID: key, Kind: "sent", At: x.At, Ref: ref})
		}
		return nil
	})
}

func (c Bridge) deliver(ctx context.Context, call transport, s book.State, p Post) error {
	data := map[string]any{"chat_id": c.Chat, "text": p.Text, "message_thread_id": p.Topic, "link_preview_options": map[string]bool{"is_disabled": true}}
	if p.Topic != c.Cockpit {
		key := fmt.Sprintf("post:%x", mac(c.cursor(), fmt.Sprintf("%d:%s", p.Topic, p.Fact)))
		if s.Signals[key].ID != "" {
			return nil
		}
		if len(p.Buttons) > 0 {
			data["reply_markup"] = map[string]any{"inline_keyboard": [][]Button{p.Buttons}}
		}
		if _, err := call(ctx, "sendMessage", data); err != nil {
			return err
		}
		return c.record(map[string]string{key: ""})
	}
	message, body, pinned := c.panelKey("id"), c.panelKey("body"), c.panelKey("pin")
	id, err := strconv.ParseInt(s.Signals[message].Ref, 10, 64)
	if err != nil && s.Signals[message].ID != "" {
		return fault.New("TELEGRAM_PANEL", "Check the stored cockpit message ID")
	}
	if c.CockpitMessage > 0 {
		id = c.CockpitMessage
	}
	if id == 0 {
		raw, err := call(ctx, "sendMessage", data)
		if err != nil {
			return err
		}
		var reply struct {
			ID int64 `json:"message_id"`
		}
		if strict.Decode(raw, &reply) != nil || reply.ID < 1 {
			return fault.New("TELEGRAM_PANEL", "Expected message_id for the cockpit. Set cockpit_message_id before retrying")
		}
		id = reply.ID
		// Persist the address before pinning. A failed pin must never create a
		// second status message on restart.
		if err = c.record(map[string]string{message: fmt.Sprint(id), body: p.Fact}); err != nil {
			return err
		}
	} else if s.Signals[body].Ref != p.Fact || s.Signals[message].Ref != fmt.Sprint(id) {
		delete(data, "message_thread_id")
		data["message_id"] = id
		if _, err = call(ctx, "editMessageText", data); err != nil {
			return err
		}
		if err = c.record(map[string]string{message: fmt.Sprint(id), body: p.Fact}); err != nil {
			return err
		}
	}
	if s.Signals[pinned].Ref == fmt.Sprint(id) {
		return nil
	}
	if _, err = call(ctx, "pinChatMessage", map[string]any{"chat_id": c.Chat, "message_id": id, "disable_notification": true}); err != nil {
		return err
	}
	return c.record(map[string]string{pinned: fmt.Sprint(id)})
}
