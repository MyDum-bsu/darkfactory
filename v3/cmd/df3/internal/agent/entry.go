// Package agent is the early Linux sampler entry point for the dfc command.
// The rest of the binary includes the SQLite, template, TLS and SPA stacks.
// Enter this long-running mode as soon as the sampler dependencies are ready,
// without faulting unrelated startup code into memory on small hosts.
package agent

import (
	"context"
	"crypto/subtle"
	"df3/internal/telemetry/meter"
	"flag"
	"os"
	"runtime"
	"strings"
	"time"
)

// IsAgentCommand reports whether arg selects the lightweight agent entry point.
func IsAgentCommand(arg string) bool {
	return arg == "agent" || arg == "df-agent" || arg == "df3-agent"
}

// ResolveMachineKey resolves DF_MACHINE_KEY with 1-release fallback to
// DF3_MACHINE_KEY, failing closed when both are set to distinct values.
func ResolveMachineKey() (string, bool) {
	pv := strings.TrimSpace(os.Getenv("DF_MACHINE_KEY"))
	lv := strings.TrimSpace(os.Getenv("DF3_MACHINE_KEY"))
	if pv != "" && lv != "" {
		if subtle.ConstantTimeCompare([]byte(pv), []byte(lv)) != 1 {
			return "", false
		}
		return pv, true
	}
	if pv != "" {
		return pv, true
	}
	return lv, true
}

func init() {
	if len(os.Args) < 2 || os.Args[0] == "/driver" || !IsAgentCommand(os.Args[1]) {
		return
	}
	runtime.GOMAXPROCS(1)
	f := flag.NewFlagSet("dfc agent", flag.ExitOnError)
	write := f.Bool("write", false, "explicit authority")
	endpoint := f.String("endpoint", "", "loopback collector")
	host := f.String("host", "", "machine")
	role := f.String("role", "worker", "host role")
	var dirs []string
	f.Func("runs", "private run spool (repeat for each project)", func(path string) error { dirs = append(dirs, path); return nil })
	if f.Parse(os.Args[2:]) != nil || f.NArg() != 0 {
		os.Exit(1)
	}
	key, ok := ResolveMachineKey()
	if !ok {
		os.Stderr.WriteString("dfc agent ENV_CONFLICT · Conflicting values set for DF_MACHINE_KEY and DF3_MACHINE_KEY\n")
		os.Exit(1)
	}
	if !*write || !meter.Endpoint(*endpoint) || !meter.ValidSpools(dirs) || *host == "" || len(key) < 32 {
		os.Exit(1)
	}
	var sampler meter.Sampler
	timer := time.NewTicker(15 * time.Second)
	for {
		if v, ok := sampler.ScanSpools(*host, *role, dirs); ok && meter.Send(context.Background(), *endpoint, key, v) != nil {
			os.Stderr.WriteString("sample unavailable\n")
		}
		<-timer.C
		runtime.GC()
	}
}
