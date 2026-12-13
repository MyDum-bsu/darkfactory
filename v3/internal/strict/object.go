package strict

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"unicode/utf8"
)

// Object rejects duplicate bindings (including case aliases), trailing data and invalid UTF-8.
func Object(raw []byte) (map[string]json.RawMessage, bool) {
	if !utf8.Valid(raw) {
		return nil, false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	start, e := d.Token()
	if e != nil || start != json.Delim('{') {
		return nil, false
	}
	seen := map[string]bool{}
	out := map[string]json.RawMessage{}
	for d.More() {
		v, e := d.Token()
		k, ok := v.(string)
		if !ok || e != nil || seen[strings.ToLower(k)] {
			return nil, false
		}
		seen[strings.ToLower(k)] = true
		var value json.RawMessage
		if d.Decode(&value) != nil {
			return nil, false
		}
		out[k] = value
	}
	end, e := d.Token()
	if e != nil || end != json.Delim('}') {
		return nil, false
	}
	_, e = d.Token()
	return out, e == io.EOF
}
