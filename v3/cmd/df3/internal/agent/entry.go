// Package agent is the early Linux sampler entry point for the df3 command.
// The rest of the binary includes the SQLite, template, TLS and SPA stacks.
// Enter this long-running mode as soon as the sampler dependencies are ready,
// without faulting unrelated startup code into memory on small hosts.
package agent

import (
	"context"
	"df3/internal/telemetry/meter"
	"flag"
	"os"

	"runtime"
	"time"
)

func init() {
	if len(os.Args) < 2 || os.Args[0] == "/driver" || (os.Args[1] != "agent" && os.Args[1] != "df3-agent") {
		return
	}
	runtime.GOMAXPROCS(1)
	f := flag.NewFlagSet("df3 agent", flag.ExitOnError)
	write := f.Bool("write", false, "explicit authority")
	endpoint := f.String("endpoint", "", "loopback collector")
	host := f.String("host", "", "machine")
	role := f.String("role", "worker", "host role")
	var dirs []string
	f.Func("runs", "private run spool (repeat for each project)", func(path string) error { dirs = append(dirs, path); return nil })
	key := os.Getenv("DF3_MACHINE_KEY")
	if f.Parse(os.Args[2:]) != nil || f.NArg() != 0 || !*write || !meter.Endpoint(*endpoint) || !meter.ValidSpools(dirs) || *host == "" || len(key) < 32 {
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
