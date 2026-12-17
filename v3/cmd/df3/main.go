package main

import (
	"context"
	_ "df3/cmd/df3/internal/agent"
	"df3/internal/api"
	"df3/internal/book"
	"df3/internal/bridge"
	"df3/internal/demo"
	"df3/internal/fault"
	"df3/internal/fleet"
	"df3/internal/htmlsnap"
	"df3/internal/runtime"
	"df3/internal/telemetry"
	"df3/web"
	"encoding/json"
	"flag"
	"fmt"
	"io"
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
		var seat runtime.Seat
		if len(os.Args) >= 3 {
			seat, _ = runtime.SeatFor(os.Args[1], os.Args[2])
		}
		if runtime.DriverWithSeat(context.Background(), seat, os.Stdin, os.Stdout, "/provider.sock") != nil {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && (os.Args[1] == "serve" || os.Args[1] == "meter") {
		if os.Getenv("GOMAXPROCS") == "" {
			if os.Args[1] == "meter" {
				goruntime.GOMAXPROCS(1)
			} else {
				goruntime.GOMAXPROCS(2)
			}
		}
		if os.Getenv("GOMEMLIMIT") == "" {
			debug.SetMemoryLimit(9 << 20)
		}
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "dfc", fault.Text(err, "COMMAND_FAILED · Check the selected command, enrollment and private Book permissions"))
		os.Exit(1)
	}
}
func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fault.New("CLI_COMMAND", "Choose a command with dfc --help")
	}
	switch args[0] {
	case "help", "-h", "--help":
		fmt.Fprintln(os.Stdout, `Darkfactory
  dfc run --portfolio --fleet FLEET --book DB [--registry DOCS]
  dfc status --book DB --json
  dfc scorecard [--book DB] [--window 24h|7d|30d|all] [--json]
  dfc request --write --book DB --project ID --text TEXT --outcome TEXT [--profile quick|feature|hardened|research]
  dfc decide --write --book DB --owner-key-file PATH [--expected-env-file PATH] --project ID --kind spec_finding|urgent_fast_track [--case-id CASE] --ref REF --outcome approved|rejected|selected_option [--choice TEXT] --reason TEXT [--ttl 24h] [--json]
  dfc decide --write --book DB --owner-key-file PATH [--expected-env-file PATH] --revoke D_ID --reason TEXT [--json]
  dfc spec-review --book DB [--fleet PATH] --project ID --spec REL_PATH --plan REL_PATH [--tickets REL_PATH] [--case-id CASE_ID] [--previous-id SR_ID] --session-id ID [--session-log PATH] [--min-step N] [--author-family FAMILY] [--write] [--json]
  dfc enqueue --write --book DB [--fleet PATH] --project ID --plan-file PATH [--spec-review-id SR_ID | --fast-track --fast-track-reason TEXT [--urgent-decision-id D_ID]] [--request-id R_ID] [--json]
  dfc serve [--demo] [--book DB] [--addr 127.0.0.1:7313] [--write] [--meter-keys-file FILE] [--mini-only] [--mini-origin HTTPS_ORIGIN] [--public-origin HTTPS_ORIGIN]
  dfc meter [--url http://127.0.0.1:7313/api/sample] [--machine HOST] [--role ROLE] [--key-file FILE] [--interval 15s] [--once] [--spools-dir DIR] [--herdr]
  dfc bridge --book DB [--addr 127.0.0.1:18741] --token-file FILE [--write] [--notify-webhook URL [--notify-webhook-token-file FILE]]
  dfc import-fleet [--config FLEET] [--registry DOCS] [--board] (--dry-run | --write --book DB)
  dfc hygiene-check --repo DIR [--range BASE..HEAD] [--worktree-delta] [--full-tree --allow-baseline-file PATH] [--json]
  dfc snapshot (--demo | --book DB)
  dfc (run | tick | telegram | preference) --write --config CONFIG --book DB
  dfc agent --help

From the assigned Herdr worktree
  dfc context --run ID
  dfc plan --run ID --steps-file FILE   (use - for stdin)
  dfc submit --run ID --sha SHA --evidence TEXT
  dfc verdict --run ID --verdict APPROVE|REQUEST_CHANGES|DEADLOCK|LIMIT [--finding TEXT]`)
		return nil
	case "context", "plan", "submit", "verdict":
		return submission(ctx, args)
	case "meter":
		return runMeter(ctx, args[1:])
	case "hygiene-check":
		return runHygieneCheck(ctx, args[1:], os.Stdout)
	case "decide":
		return runDecide(ctx, args[1:], os.Stdout)
	case "spec-review":
		return runSpecReview(ctx, args[1:], os.Stdout)
	case "enqueue":
		return runEnqueue(ctx, args[1:], os.Stdout)
	case "scorecard":
		return runScorecard(ctx, args[1:], os.Stdout)
	case "file-check", "batch", "status", "run", "request", "import-fleet", "snapshot", "serve", "bridge", "tick", "telegram", "preference":
	default:
		return fault.New("CLI_COMMAND", "Unknown command. Use dfc --help")
	}
	if len(args) == 2 && (args[1] == "--help" || args[1] == "-h") {
		return run(ctx, []string{"help"})
	}
	if args[0] == "file-check" {
		return runtime.FileCheck(args[1:], os.Stdout)
	}
	if args[0] == "batch" && len(args) == 2 {
		return fault.Wrap("BATCH", "Check the run ticket, installed sandbox, tools and resources", runtime.Batch(ctx, args[1]))
	}
	home, _ := os.UserHomeDir()
	f := flag.NewFlagSet("dfc", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	fleetMode := f.Bool("portfolio", false, "shared portfolio scheduler")
	manifest := f.String("fleet", "", "fleet YAML")
	asJSON := f.Bool("json", false, "read-only status as JSON")
	db := f.String("book", "", "private database")
	addr := f.String("addr", "", "loopback")
	tokenFile := f.String("token-file", "", "0600 bearer token file")
	notifyWebhook := f.String("notify-webhook", "", "loopback webhook URL for factory event delivery")
	notifyWebhookTokenFile := f.String("notify-webhook-token-file", "", "0600 RFC 6750 auth file for webhook delivery")
	meterKeysFile := f.String("meter-keys-file", "", "0600 JSON/env machine HMAC keys file")
	seed := f.Bool("demo", false, "temporary demo")
	write := f.Bool("write", false, "explicit authority")
	mini := f.Bool("mini-only", false, "dedicated public router")
	miniOrigin := f.String("mini-origin", os.Getenv("DF3_MINI_ORIGIN"), "public HTTPS origin for /miniapp/ only")
	publicOrigin := f.String("public-origin", os.Getenv("DF3_PUBLIC_ORIGIN"), "public HTTPS origin for Tailscale Serve proxy")
	tailscaleOwner := f.String("tailscale-owner", os.Getenv("DF3_TAILSCALE_OWNER"), "trusted Tailscale-User-Login identity behind loopback Tailscale Serve")
	dry := f.Bool("dry-run", false, "no writes")
	board := f.Bool("board", false, "read open Board tasks")
	config := f.String("config", "", "enrollment file")
	registry := f.String("registry", filepath.Join(home, ".local/state/herdr-core/default/docs.json"), "Herdr docs")
	project := f.String("project", "", "project")
	text := f.String("text", "", "request")
	outcome := f.String("outcome", "", "acceptance")
	profile := f.String("profile", "", "execution profile (quick|feature|hardened|research)")
	if e := f.Parse(args[1:]); e != nil || f.NArg() != 0 {
		return fault.New("CLI_FLAGS", "Unknown option or unexpected positional argument")
	}
	if (*dry || *board) && args[0] != "import-fleet" || *dry && *write {
		return fault.New("CLI_MODE", "Use --dry-run or --board only with import-fleet. Never combine --dry-run and --write")
	}
	if *tokenFile != "" && args[0] != "bridge" {
		return fault.New("CLI_MODE", "Use --token-file only with dfc bridge")
	}
	if (*notifyWebhook != "" || *notifyWebhookTokenFile != "") && args[0] != "bridge" {
		return fault.New("CLI_MODE", "Use --notify-webhook and --notify-webhook-token-file only with dfc bridge")
	}
	if *meterKeysFile != "" && args[0] != "serve" {
		return fault.New("CLI_MODE", "Use --meter-keys-file only with dfc serve")
	}
	if *profile != "" && args[0] != "request" {
		return fault.New("CLI_MODE", "Use --profile only with dfc request")
	}
	if args[0] == "bridge" {
		if *db == "" || *tokenFile == "" || *seed || *fleetMode || *asJSON || *mini || *dry || *board || *config != "" || *project != "" || *text != "" || *outcome != "" {
			return fault.New("BRIDGE_FLAGS", "Use dfc bridge --book DB [--addr 127.0.0.1:18741] --token-file FILE [--write] [--notify-webhook URL [--notify-webhook-token-file FILE]]")
		}
		listenAddr := *addr
		if listenAddr == "" {
			listenAddr = bridge.DefaultAddr
		}
		if err := bridge.ValidateAddr(listenAddr); err != nil {
			return err
		}
		tok, err := bridge.LoadToken(*tokenFile)
		if err != nil {
			return err
		}
		webhookTok, err := bridge.ValidateWebhookOptions(*write, *notifyWebhook, *notifyWebhookTokenFile)
		if err != nil {
			return err
		}
		app := bridge.Server{Token: tok, Host: listenAddr, Write: *write, AuthProbe: telemetry.ProbeLocalAuth, MemProbe: telemetry.Memory}
		var pump *bridge.WebhookPump
		if *write {
			liveBook, err := book.Open(*db)
			if err != nil {
				return fault.Wrap("BOOK_OPEN", "Use a local 0700 directory and a regular 0600 database file", err)
			}
			defer liveBook.Close()
			app.Book = liveBook
			if *notifyWebhook != "" {
				pump, err = bridge.NewWebhookPump(bridge.WebhookConfig{
					Book:      liveBook,
					URL:       *notifyWebhook,
					AuthValue: webhookTok,
				})
				if err != nil {
					return err
				}
			}
		} else {
			if _, _, err := bridge.ReadOnlyState(ctx, *db); err != nil {
				return err
			}
			app.ReadOnlyPath = *db
		}
		ln, err := net.Listen("tcp", listenAddr)
		if err != nil {
			return fault.Wrap("BRIDGE_LISTEN", "Check loopback address and port availability", err)
		}
		pumpCtx, pumpCancel := context.WithCancel(ctx)
		var pumpDone chan struct{}
		if pump != nil {
			pumpDone = make(chan struct{})
			go func() {
				defer close(pumpDone)
				pump.Run(pumpCtx)
			}()
		}
		defer func() {
			pumpCancel()
			if pumpDone != nil {
				<-pumpDone
			}
		}()
		srv := http.Server{
			Handler:           app,
			ReadHeaderTimeout: 4 * time.Second,
			ReadTimeout:       10 * time.Second,
			WriteTimeout:      10 * time.Second,
			IdleTimeout:       45 * time.Second,
			MaxHeaderBytes:    16384,
		}
		go func() {
			<-ctx.Done()
			shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = srv.Shutdown(shutCtx)
		}()
		err = srv.Serve(ln)
		if err == http.ErrServerClosed {
			return nil
		}
		return fault.Wrap("BRIDGE_LISTEN", "Check loopback address and port availability", err)
	}
	if args[0] == "status" {
		if !*asJSON || *write || *seed || *fleetMode || *db == "" {
			return fault.New("STATUS_FLAGS", "Use dfc status --book PATH --json without --write")
		}
		return status(ctx, *db, os.Stdout)
	}
	if *asJSON || *fleetMode && (*manifest == "" || args[0] != "run" || *seed || *db == "" || *config != "") || !*fleetMode && *manifest != "" {
		return fault.New("FLEET_FLAGS", "Use dfc run --portfolio --fleet PATH --book PATH")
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
			return fault.Wrap("FLEET_READ", "Check fleet YAML, Herdr spaces, policy bindings and the optional Board endpoint", e)
		}
		n := 0
		for _, rows := range i.Rows {
			n += len(rows)
		}
		pending := 0
		for _, p := range i.Projects {
			if p.Space == "" {
				pending++
				fmt.Fprintf(os.Stderr, "dfc HERDR_SPACE_PENDING · Fleet entry %d has no active space. Check the registry before enrollment\n", p.Rank)
			}
		}
		fmt.Printf("projects=%d spaces=%d board=%t open=%d dry_run=%t pending=%d\n", len(i.Projects), len(i.Projects)-pending, *board, n, *dry, pending)
		if *dry {
			return nil
		}
		if !*write || *db == "" {
			return fault.New("IMPORT_FLAGS", "Choose --dry-run or use --write and an explicit --book")
		}
		b, e := book.Open(*db)
		if e != nil {
			return e
		}
		defer b.Close()
		return b.Change(0, "import", i.Apply)
	}
	var live, story *book.Book
	var err error
	if *db != "" {
		live, err = book.Open(*db)
		if err != nil {
			return fault.Wrap("BOOK_OPEN", "Use a local 0700 directory and a regular 0600 database file", err)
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
		return fault.New("BOOK_REQUIRED", "Select a private database with --book or use serve --demo")
	}
	if *fleetMode {
		return portfolio(ctx, b, *manifest, *registry)
	}
	switch args[0] {
	case "request":
		if !*write {
			return fault.New("REQUEST_WRITE", "Pass --write to record a new request")
		}
		if *profile != "" && !book.ValidProfile(*profile) {
			return fault.New("REQUEST_PROFILE", "Use --profile quick, feature, hardened or research")
		}
		return fault.Wrap("REQUEST_INTAKE", "Use an enrolled --project and nonempty --text and --outcome without private data", b.Change(0, "intake", func(x *book.Tx) error {
			proj := x.Projects[*project]
			if proj.ID == "" {
				return book.ErrDenied
			}
			prof, pErr := book.ResolveProfile(*profile, proj.DefaultProfile)
			if pErr != nil {
				return pErr
			}
			_, e := x.IntakeWithProfile(*project, *text, *outcome, "", prof, 3)
			return e
		}))
	case "snapshot":
		s, e := b.View(0)
		if e != nil {
			return e
		}
		at := time.Now().UnixMilli()
		if *seed {
			at = s.Last
		}
		return htmlsnap.Render(os.Stdout, s, at)
	case "serve":
		if *addr == "" {
			*addr = "127.0.0.1:7313"
		}
		ip, _, e := net.SplitHostPort(*addr)
		if e != nil || ip != "127.0.0.1" {
			return fault.New("SERVE_LOOPBACK", "Use --addr 127.0.0.1:PORT")
		}
		if *miniOrigin != "" && !api.ValidMiniOrigin(*miniOrigin) {
			return fault.New("MINI_ORIGIN", "Set --mini-origin or DF3_MINI_ORIGIN to https://host with an optional port and no path")
		}
		if *publicOrigin != "" && !api.ValidMiniOrigin(*publicOrigin) {
			return fault.New("PUBLIC_ORIGIN", "Set --public-origin or DF3_PUBLIC_ORIGIN to https://host with an optional port and no path")
		}
		owner, _ := strconv.ParseInt(os.Getenv("TELEGRAM_OWNER_USER_ID"), 10, 64)
		app := api.Server{Host: *addr, Assets: web.Assets(), Live: live, Demo: story, Write: *write, Secret: os.Getenv("DF3_OWNER_KEY"), Token: os.Getenv("TELEGRAM_BOT_TOKEN"), Owner: owner, MiniOnly: *mini, MiniOrigin: *miniOrigin, PublicOrigin: *publicOrigin, TailscaleOwner: *tailscaleOwner}
		if *write {
			keysPath := *meterKeysFile
			if keysPath == "" {
				keysPath = os.Getenv("DF3_METER_KEYS_FILE")
			}
			if keysPath != "" {
				loaded, kErr := telemetry.LoadKeysFile(keysPath)
				if kErr != nil {
					return kErr
				}
				app.Keys = loaded
			}
			if rawKeys := os.Getenv("DF3_MACHINE_KEYS"); rawKeys != "" {
				var envKeys map[string]string
				if json.Unmarshal([]byte(rawKeys), &envKeys) != nil {
					return fault.New("MACHINE_KEYS", "Supply the machine key map as a JSON object")
				}
				if app.Keys == nil {
					app.Keys = envKeys
				} else {
					for k, v := range envKeys {
						app.Keys[k] = v
					}
				}
			}
		}
		srv := http.Server{Addr: *addr, Handler: app, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 16384}
		go func() { <-ctx.Done(); srv.Close() }()
		e = srv.ListenAndServe()
		if e == http.ErrServerClosed {
			return nil
		}
		return fault.Wrap("SERVE_LISTEN", "Check the loopback address and port availability", e)
	default:
		if !*write || *seed || *config == "" {
			return fault.New("CONTROLLER_FLAGS", "Use --write --book DB --config CONFIG for a single controller")
		}
		return controller(ctx, args[0], b, *config, *registry)
	}
}
