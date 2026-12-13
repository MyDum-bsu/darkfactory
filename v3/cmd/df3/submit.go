package main

import (
	"context"
	"df3/internal/fault"
	"df3/internal/runtime"
	"flag"
	"io"
	"os"
)

func submission(ctx context.Context, args []string) error {
	cmd := args[0]
	f := flag.NewFlagSet(cmd, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	v := runtime.Submission{Command: cmd}
	f.StringVar(&v.Run, "run", "", "assigned run ID")
	var path string
	switch cmd {
	case "plan":
		f.StringVar(&path, "steps-file", "", "JSON path or - for stdin")
	case "submit":
		f.StringVar(&v.SHA, "sha", "", "full commit ID")
		f.StringVar(&v.Evidence, "evidence", "", "summary of changes and verification")
	case "verdict":
		f.StringVar(&v.Verdict, "verdict", "", "APPROVE, REQUEST_CHANGES, DEADLOCK or LIMIT")
		f.StringVar(&v.Finding, "finding", "", "actionable P0 or P1 issue")
	}
	if err := f.Parse(args[1:]); err != nil || f.NArg() != 0 || v.Run == "" {
		return fault.New("RUN_ARGS", "Use --run and the options for "+cmd)
	}
	if cmd == "plan" {
		input := os.Stdin
		if path != "-" {
			file, err := os.Open(path)
			if err != nil {
				return fault.New("PLAN_INPUT", "Set --steps-file to a readable JSON file or - for stdin")
			}
			defer file.Close()
			input = file
		}
		data, err := io.ReadAll(io.LimitReader(input, (1<<20)+1))
		if err != nil || len(data) > 1<<20 {
			return fault.New("PLAN_INPUT", "Provide a valid plan under 1 MiB")
		}
		v.Steps, err = runtime.ParseSteps(data)
		if err != nil {
			return err
		}
	}
	return runtime.Send(ctx, v, os.Stdout)
}
