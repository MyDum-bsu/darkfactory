package scorecard

import (
	"context"
	"df3/internal/fault"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"
)

// CLIUsage is the canonical one-line usage banner for dfc scorecard.
const CLIUsage = "dfc scorecard [--book DB] [--window 24h|7d|30d|all] [--json]"

// WindowFlag implements flag.Value for a single, non-repeatable --window flag.
// Omitting --window defaults to Window7d; invalid values or duplicate --window
// flags fail closed with ErrInvalidWindow.
type WindowFlag struct {
	val  Window
	seen bool
	err  error
}

var _ flag.Value = (*WindowFlag)(nil)

// String returns the current window string (defaulting to Window7d when unset).
func (w *WindowFlag) String() string {
	if w == nil || w.val == "" {
		return string(Window7d)
	}
	return string(w.val)
}

// Set validates and records a single --window flag value. Repeated invocations
// or unsupported values fail closed with ErrInvalidWindow.
func (w *WindowFlag) Set(raw string) error {
	if w.seen {
		if w.err == nil {
			w.err = ErrInvalidWindow
		}
		return ErrInvalidWindow
	}
	w.seen = true
	parsed, err := ParseWindow(raw)
	if err != nil {
		w.err = err
		return err
	}
	w.val = parsed
	return nil
}

// Window returns the parsed lookback window, defaulting to Window7d when unset.
func (w *WindowFlag) Window() Window {
	if w == nil || !w.seen || w.val == "" {
		return Window7d
	}
	return w.val
}

// Err returns the first validation or duplicate-flag error recorded by Set.
func (w *WindowFlag) Err() error {
	if w == nil {
		return nil
	}
	return w.err
}

// CLIOptions holds parsed options for the read-only dfc scorecard CLI.
type CLIOptions struct {
	Help     bool
	BookPath string
	Window   Window
	JSON     bool
}

// ParseCLIArgs parses dfc scorecard arguments strictly (read-only, no --write,
// no positional arguments, and at most one valid --window flag).
func ParseCLIArgs(args []string, defaultBook string) (CLIOptions, error) {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		return CLIOptions{Help: true}, nil
	}

	f := flag.NewFlagSet("scorecard", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	bookPath := f.String("book", defaultBook, "private 0600 book.db path (read-only)")
	var winFlag WindowFlag
	f.Var(&winFlag, "window", "lookback window (24h|7d|30d|all)")
	asJSON := f.Bool("json", false, "emit canonical JSON scorecard")

	if err := f.Parse(args); err != nil || f.NArg() != 0 {
		if wErr := winFlag.Err(); wErr != nil {
			return CLIOptions{}, wErr
		}
		return CLIOptions{}, fault.New("SCORECARD_FLAGS", "Use dfc scorecard [--book DB] [--window 24h|7d|30d|all] [--json] without --write")
	}

	if strings.TrimSpace(*bookPath) == "" {
		return CLIOptions{}, fault.New("SCORECARD_BOOK", "Supply an existing 0600 --book path")
	}

	return CLIOptions{
		BookPath: *bookPath,
		Window:   winFlag.Window(),
		JSON:     *asJSON,
	}, nil
}

// RunCLI executes the read-only dfc scorecard command and writes JSON or text to out.
func RunCLI(ctx context.Context, args []string, defaultBook string, out io.Writer) error {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		_, err := fmt.Fprintln(out, CLIUsage)
		return err
	}
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}

	opts, err := ParseCLIArgs(args, defaultBook)
	if err != nil {
		return err
	}

	state, err := LoadReadOnly(ctx, opts.BookPath)
	if err != nil {
		return err
	}

	atMs := time.Now().UnixMilli()
	if state.Last > atMs {
		atMs = state.Last
	}

	rep, err := Compute(state, opts.Window, atMs)
	if err != nil {
		return err
	}

	if opts.JSON {
		return json.NewEncoder(out).Encode(rep)
	}
	return FormatText(out, rep)
}
