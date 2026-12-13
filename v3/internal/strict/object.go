// Package strict rejects ambiguous JSON before it crosses a trust boundary.
package strict

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

var errAmbiguous = errors.New("ambiguous JSON")

func walk(d *json.Decoder, depth int) bool {
	if depth > 64 {
		return false
	}
	v, e := d.Token()
	if e != nil {
		return false
	}
	switch v {
	case json.Delim('{'):
		seen := map[string]bool{}
		for d.More() {
			name, e := d.Token()
			s, ok := name.(string)
			key := strings.ToUpper(s)
			if e != nil || !ok || seen[key] || !walk(d, depth+1) {
				return false
			}
			seen[key] = true
		}
		end, e := d.Token()
		return e == nil && end == json.Delim('}')
	case json.Delim('['):
		for d.More() {
			if !walk(d, depth+1) {
				return false
			}
		}
		end, e := d.Token()
		return e == nil && end == json.Delim(']')
	}
	return true
}
func Decode(raw []byte, to any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if !utf8.Valid(raw) || !walk(d, 0) {
		return errAmbiguous
	}
	if _, e := d.Token(); e != io.EOF {
		return errAmbiguous
	}
	return json.Unmarshal(raw, to)
}
func Read(r io.Reader, limit int64, to any) error {
	b, e := io.ReadAll(io.LimitReader(r, limit+1))
	if e != nil || int64(len(b)) > limit {
		return errAmbiguous
	}
	return Decode(b, to)
}
func Object(raw []byte) (map[string]json.RawMessage, bool) {
	var out map[string]json.RawMessage
	if Decode(raw, &out) != nil || out == nil {
		return nil, false
	}
	return out, true
}
