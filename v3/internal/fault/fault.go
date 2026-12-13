// Package fault exposes only operator-safe diagnostics. Native tool output,
// request bodies, payment data, paths and process environments stay private.
package fault

import (
	"context"
	"df3/internal/book"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"unicode"
)

type Fault struct{ Code, Detail string }

func (f *Fault) Error() string { return f.Code + " · " + f.Detail }
func New(code, detail string) error {
	if !book.Clean(code + " " + detail) {
		return &Fault{"REDACTED", "Remove personal data and credentials before retrying"}
	}
	return &Fault{code, detail}
}
func Text(err error, fallback string) string {
	var f *Fault
	if errors.As(err, &f) && book.Clean(f.Error()) {
		return f.Error()
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "TIMEOUT · Check the stage time limit and retry"
	case errors.Is(err, context.Canceled):
		return "CANCELLED · Controller stopped or lease expired"
	case errors.Is(err, fs.ErrNotExist):
		return "FILE_MISSING · Check configured paths and installed tools"
	case errors.Is(err, fs.ErrPermission):
		return "PERMISSION · Check ownership and permissions"
	}
	if !book.Clean(fallback) {
		return "INVALID · Check the supplied parameters"
	}
	return fallback
}
func Wrap(code, detail string, err error) error {
	if err == nil {
		return nil
	}
	return New(code, Text(err, detail))
}

// Summary is for bounded, already public test names and submitted evidence.
// Reject the entire value on a match before truncating it.
func Summary(raw string, n int) string {
	if !book.Clean(raw) || strings.ContainsAny(raw, "\x1b\u202e") {
		return ""
	}
	r := []rune(strings.Join(strings.FieldsFunc(raw, func(c rune) bool { return unicode.IsSpace(c) || unicode.IsControl(c) }), " "))
	if len(r) > n {
		return fmt.Sprintf("%s…", string(r[:n]))
	}
	return string(r)
}
