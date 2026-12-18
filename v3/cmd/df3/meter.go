package main

import (
	"context"
	"df3/internal/fault"
	"df3/internal/telemetry"
	"df3/internal/telemetry/meter"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func sanitizeMachineID(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		case r == '.':
			return b.String()
		default:
			b.WriteByte('-')
		}
		if b.Len() >= 64 {
			break
		}
	}
	return strings.Trim(b.String(), "-_")
}

func normalizeSampleURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "http://127.0.0.1:7313/api/sample"
	}
	raw = strings.TrimSuffix(raw, "/")
	if !strings.HasSuffix(raw, "/api/sample") {
		raw += "/api/sample"
	}
	return raw
}

func resolveMeterSpools(roots []string) ([]string, error) {
	if len(roots) == 0 {
		home, _ := os.UserHomeDir()
		fallback := "/"
		if home != "" {
			if real, err := filepath.EvalSymlinks(home); err == nil {
				if st, err := os.Lstat(real); err == nil && st.IsDir() {
					fallback = real
				}
			}
		}
		return []string{fallback}, nil
	}
	var out []string
	seen := map[string]bool{}
	add := func(dir string) {
		if !seen[dir] {
			seen[dir] = true
			out = append(out, dir)
		}
	}
	for _, raw := range roots {
		abs, err := filepath.Abs(raw)
		if err != nil {
			return nil, fault.New("METER_SPOOLS", "Supply existing real directories for --spools-dir")
		}
		real, err := filepath.EvalSymlinks(abs)
		if err != nil || real != abs {
			return nil, fault.New("METER_SPOOLS", "Supply existing real directories without symlinks for --spools-dir")
		}
		st, err := os.Lstat(real)
		if err != nil || !st.IsDir() {
			return nil, fault.New("METER_SPOOLS", "Supply existing directories for --spools-dir")
		}
		add(real)
		entries, err := os.ReadDir(real)
		if err != nil {
			return nil, fault.New("METER_SPOOLS", "Unable to read --spools-dir")
		}
		for _, entry := range entries {
			if entry.Type().IsDir() && entry.Type()&os.ModeSymlink == 0 {
				sub := filepath.Join(real, entry.Name())
				if subReal, err := filepath.EvalSymlinks(sub); err == nil && subReal == sub {
					add(sub)
				}
			}
		}
	}
	if !meter.ValidSpools(out) {
		return nil, fault.New("METER_SPOOLS", "Invalid spool directory list")
	}
	return out, nil
}

func herdrHeartbeat(path string, at int64) int64 {
	if path == "" {
		return 0
	}
	if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() {
		mt := info.ModTime().UnixMilli()
		if mt > 0 && mt <= at {
			return mt
		}
	}
	return 0
}

func runMeter(ctx context.Context, args []string) error {
	for _, a := range args {
		if a == "-h" || a == "--help" {
			fmt.Fprintln(os.Stdout, `Darkfactory Machine Telemetry Meter
  dfc meter [--url http://127.0.0.1:7313/api/sample] [--machine HOST] [--role worker|hub|brain]
            [--key-file FILE] [--interval 15s] [--once] [--spools-dir DIR]... [--herdr]`)
			return nil
		}
	}
	home, _ := os.UserHomeDir()
	hostDefault, _ := os.Hostname()
	hostDefault = sanitizeMachineID(hostDefault)

	f := flag.NewFlagSet("dfc meter", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	endpoint := f.String("url", "http://127.0.0.1:7313/api/sample", "loopback sample endpoint")
	machine := f.String("machine", hostDefault, "machine name")
	role := f.String("role", "worker", "machine role")
	keyFile := f.String("key-file", "", "0600 machine HMAC key file")
	interval := f.Duration("interval", 15*time.Second, "sampling interval")
	once := f.Bool("once", false, "collect and post a single sample, then exit")
	herdr := f.Bool("herdr", false, "read Herdr registry mtime as fallback heartbeat")
	herdrPath := f.String("herdr-registry", filepath.Join(home, ".local/state/herdr-core/default/docs.json"), "Herdr registry path")
	var spoolRoots []string
	f.Func("spools-dir", "private run spools directory (repeatable)", func(v string) error {
		if strings.TrimSpace(v) != "" {
			spoolRoots = append(spoolRoots, v)
		}
		return nil
	})
	if err := f.Parse(args); err != nil || f.NArg() != 0 {
		return fault.New("METER_FLAGS", "Use dfc meter --help to check supported options")
	}
	visited := map[string]bool{}
	f.Visit(func(fl *flag.Flag) { visited[fl.Name] = true })
	envKeyFile, err := envCompatStrict("DF_METER_KEY_FILE", "DF3_METER_KEY_FILE")
	if err != nil {
		return err
	}
	if !visited["key-file"] {
		*keyFile = envKeyFile
	}
	envMachineKey, err := envCompatStrict("DF_MACHINE_KEY", "DF3_MACHINE_KEY")
	if err != nil {
		return err
	}
	target := normalizeSampleURL(*endpoint)
	if !meter.Endpoint(target) {
		return fault.New("METER_URL", "Use a loopback collector URL http://127.0.0.1:PORT/api/sample")
	}
	if strings.TrimSpace(*machine) == "" || strings.TrimSpace(*role) == "" {
		return fault.New("METER_HOST", "Specify valid --machine and --role identifiers")
	}
	if *interval < time.Second {
		return fault.New("METER_INTERVAL", "Use --interval >= 1s")
	}
	var key string
	if *keyFile != "" {
		key, err = telemetry.LoadMachineKey(*keyFile, *machine)
		if err != nil {
			return err
		}
	} else {
		key = envMachineKey
	}
	if len(key) < 32 {
		return fault.New("METER_KEY", "Provide a >=32-byte machine key via --key-file or DF_MACHINE_KEY")
	}
	spools, err := resolveMeterSpools(spoolRoots)
	if err != nil {
		return err
	}
	var sampler meter.Sampler
	// Prime CPU tick baseline so the first emitted sample has a real CPU delta.
	_, _ = sampler.ScanSpools(*machine, *role, spools)
	if *once {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(120 * time.Millisecond):
		}
		v, ok := sampler.ScanSpools(*machine, *role, spools)
		if !ok {
			return fault.New("METER_SCAN", "Unable to collect Linux CPU/RAM/Disk sample")
		}
		if *herdr && v.Heartbeat == 0 {
			v.Heartbeat = herdrHeartbeat(*herdrPath, v.At)
		}
		if err := meter.Send(ctx, target, key, v); err != nil {
			return fault.Wrap("METER_SEND", "Failed to post signed telemetry sample to collector", err)
		}
		return nil
	}
	ticker := time.NewTicker(*interval)
	defer ticker.Stop()
	// Emit an initial sample shortly after startup so Machines tab lights up immediately.
	first := time.NewTimer(250 * time.Millisecond)
	defer first.Stop()
	sendOne := func() {
		v, ok := sampler.ScanSpools(*machine, *role, spools)
		if !ok {
			return
		}
		if *herdr && v.Heartbeat == 0 {
			v.Heartbeat = herdrHeartbeat(*herdrPath, v.At)
		}
		if err := meter.Send(ctx, target, key, v); err != nil {
			fmt.Fprintln(os.Stderr, "dfc meter: sample delivery unavailable")
		}
		runtime.GC()
	}
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-first.C:
			sendOne()
		case <-ticker.C:
			sendOne()
		}
	}
}
