package main

import (
	"context"
	"df3/internal/api"
	"df3/internal/book"
	"df3/internal/demo"
	"df3/internal/fleet"
	"df3/internal/htmlsnap"
	"df3/internal/runtime"
	"df3/internal/telemetry"
	"df3/web"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	goruntime "runtime"
	"runtime/debug"
	"strconv"
	"syscall"
	"time"
)

func main() {
	if os.Args[0] == "/driver" {
		if runtime.Driver(context.Background(), os.Stdin, os.Stdout, "/provider.sock") != nil {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		if os.Getenv("GOMAXPROCS") == "" {
			goruntime.GOMAXPROCS(2)
		}
		if os.Getenv("GOMEMLIMIT") == "" {
			debug.SetMemoryLimit(9 << 20)
		}
	}
	if len(os.Args) > 1 && (os.Args[1] == "agent" || os.Args[1] == "df3-agent") {
		goruntime.GOMAXPROCS(1)
		// The sampler owns no persistent state or children. Default signal handling
		// avoids a second goroutine and signal dispatcher on constrained hosts.
		if run(context.Background(), os.Args[1:]) != nil {
			os.Exit(1)
		}
		return
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "df3: operation refused or unavailable")
		os.Exit(1)
	}
}
func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return book.ErrDenied
	}
	if args[0] == "file-check" {
		return runtime.FileCheck(args[1:], os.Stdout)
	}
	if args[0] == "tab" && len(args) == 2 {
		return runtime.Tab(args[1])
	}
	home, _ := os.UserHomeDir()
	f := flag.NewFlagSet("df3", flag.ContinueOnError)
	db := f.String("book", "", "private database")
	addr := f.String("addr", "127.0.0.1:7313", "loopback")
	seed := f.Bool("demo", false, "temporary demo")
	write := f.Bool("write", false, "explicit authority")
	mini := f.Bool("mini-only", false, "dedicated public router")
	dry := f.Bool("dry-run", false, "no writes")
	board := f.Bool("board", false, "read open Board tasks")
	config := f.String("config", "", "enrollment file")
	registry := f.String("registry", filepath.Join(home, ".local/state/herdr-core/default/docs.json"), "Herdr docs")
	project := f.String("project", "", "project")
	text := f.String("text", "", "request")
	outcome := f.String("outcome", "", "acceptance")
	endpoint := f.String("endpoint", "", "loopback collector")
	host := f.String("host", "", "machine")
	role := f.String("role", "worker", "host role")
	dir := f.String("runs", "", "private run spool")
	if e := f.Parse(args[1:]); e != nil || f.NArg() != 0 {
		return book.ErrDenied
	}
	if args[0] == "import-fleet" {
		if *config == "" {
			*config = filepath.Join(home, ".config/darkfactory/fleet-projects.yaml")
		}
		var source fleet.Source
		if *board {
			source = fleet.Board
		}
		i, e := fleet.Load(*config, *registry, source)
		if e != nil {
			return e
		}
		n := 0
		for _, rows := range i.Rows {
			n += len(rows)
		}
		fmt.Printf("projects=%d spaces=%d board=%t open=%d dry_run=%t\n", len(i.Projects), len(i.Projects), *board, n, *dry)
		if *dry {
			return nil
		}
		if !*write || *db == "" {
			return book.ErrDenied
		}
		b, e := book.Open(*db)
		if e != nil {
			return e
		}
		defer b.Close()
		return b.Change(0, "import", i.Apply)
	}
	if args[0] == "agent" || args[0] == "df3-agent" {
		key := os.Getenv("DF3_MACHINE_KEY")
		if !*write || !telemetry.Endpoint(*endpoint) || *dir == "" || *host == "" || len(key) < 32 {
			return book.ErrDenied
		}
		var sampler telemetry.Sampler
		timer := time.NewTicker(15 * time.Second)
		defer timer.Stop()
		for {
			var hb int64
			if info, e := os.Stat(filepath.Join(*dir, "heartbeat")); e == nil {
				hb = info.ModTime().UnixMilli()
			}
			if v, ok := sampler.Scan(*host, *role, *dir, hb); ok {
				if telemetry.Send(ctx, *endpoint, key, v) != nil {
					fmt.Fprintln(os.Stderr, "sample unavailable")
				}
			}
			select {
			case <-ctx.Done():
				return nil
			case <-timer.C:
			}
		}
	}
	var live, story *book.Book
	var err error
	if *db != "" {
		live, err = book.Open(*db)
		if err != nil {
			return err
		}
		defer live.Close()
	}
	if *seed {
		tmp, e := os.MkdirTemp("", "df3-demo-")
		if e != nil {
			return e
		}
		defer os.RemoveAll(tmp)
		story, e = book.Open(filepath.Join(tmp, "demo.db"))
		if e != nil {
			return e
		}
		defer story.Close()
		if e = demo.Seed(story); e != nil {
			return e
		}
	}
	b := live
	if *seed {
		b = story
	}
	if b == nil {
		return book.ErrDenied
	}
	switch args[0] {
	case "request":
		if !*write {
			return book.ErrDenied
		}
		return b.Change(0, "intake", func(x *book.Tx) error { _, e := x.Intake(*project, *text, *outcome, "", 3); return e })
	case "snapshot":
		s, e := b.View(0)
		if e != nil {
			return e
		}
		return htmlsnap.Render(os.Stdout, s, time.Now().UnixMilli())
	case "serve":
		ip, _, e := net.SplitHostPort(*addr)
		if e != nil || ip != "127.0.0.1" {
			return book.ErrDenied
		}
		owner, _ := strconv.ParseInt(os.Getenv("TELEGRAM_OWNER_USER_ID"), 10, 64)
		app := api.Server{Host: *addr, Assets: web.Assets(), Live: live, Demo: story, Write: *write, Secret: os.Getenv("DF3_OWNER_KEY"), Token: os.Getenv("TELEGRAM_BOT_TOKEN"), Owner: owner, MiniOnly: *mini}
		if *write && os.Getenv("DF3_MACHINE_KEYS") != "" {
			if json.Unmarshal([]byte(os.Getenv("DF3_MACHINE_KEYS")), &app.Keys) != nil {
				return book.ErrDenied
			}
		}
		srv := http.Server{Addr: *addr, Handler: app, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 16384}
		go func() { <-ctx.Done(); srv.Close() }()
		e = srv.ListenAndServe()
		if e == http.ErrServerClosed {
			return nil
		}
		return e
	default:
		if !*write || *seed || *config == "" {
			return book.ErrDenied
		}
		return controller(ctx, args[0], b, *config, *registry)
	}
}
