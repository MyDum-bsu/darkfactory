package main

import (
	"context"
	"df3/internal/fault"
	"df3/internal/scorecard"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

func runScorecard(ctx context.Context, args []string, out io.Writer) error {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		_, err := fmt.Fprintln(out, "dfc scorecard [--book DB] [--window 24h|7d|30d|all] [--json]")
		return err
	}
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}

	home, _ := os.UserHomeDir()
	defaultBook := scorecard.DefaultBookPath(home)

	f := flag.NewFlagSet("scorecard", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	bookPath := f.String("book", defaultBook, "private 0600 book.db path (read-only)")
	windowStr := f.String("window", string(scorecard.Window7d), "lookback window (24h|7d|30d|all)")
	asJSON := f.Bool("json", false, "emit canonical JSON scorecard")

	if err := f.Parse(args); err != nil || f.NArg() != 0 {
		return fault.New("SCORECARD_FLAGS", "Use dfc scorecard [--book DB] [--window 24h|7d|30d|all] [--json] without --write")
	}

	win, err := scorecard.ParseWindow(*windowStr)
	if err != nil {
		return err
	}
	if strings.TrimSpace(*bookPath) == "" {
		return fault.New("SCORECARD_BOOK", "Supply an existing 0600 --book path")
	}

	state, err := scorecard.LoadReadOnly(ctx, *bookPath)
	if err != nil {
		return err
	}

	atMs := time.Now().UnixMilli()
	if state.Last > atMs {
		atMs = state.Last
	}

	rep, err := scorecard.Compute(state, win, atMs)
	if err != nil {
		return err
	}

	if *asJSON {
		return json.NewEncoder(out).Encode(rep)
	}
	return scorecard.FormatText(out, rep)
}
