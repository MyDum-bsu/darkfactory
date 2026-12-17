package main

import (
	"context"
	"df3/internal/scorecard"
	"io"
	"os"
)

func runScorecard(ctx context.Context, args []string, out io.Writer) error {
	home, _ := os.UserHomeDir()
	return scorecard.RunCLI(ctx, args, scorecard.DefaultBookPath(home), out)
}
