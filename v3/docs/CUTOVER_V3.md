# Darkfactory v3 · shadow operation and cutover

Production stays on v2 until the owner authorizes transfer. Keep the supervisor, bot consumer, live repositories and live Board unchanged throughout shadow testing. Use independent working copies, a dedicated Herdr registry, private application state and separate CLI profiles. Run these examples from `v3/` on the Linux worker.

## Build and inspect

Use Go 1.27 or newer, a C toolchain for race tests, Node 22, Pytest and the Chromium revision matching the Playwright lock. Set `PLAYWRIGHT_BROWSERS_PATH` if the browser cache is elsewhere. The static binary embeds the Vite bundle. On a fresh checkout, build the bundle before running individual Go commands.

The controller needs system Git at `/usr/bin/git` with `merge-tree --write-tree` and a Linux kernel with Landlock execution control. Run `go test -count=1 ./internal/runtime -run TestControllerGitCannotRunHelpers` to check the host. Controller Git processes can execute system Git and the dynamic loader. External Git filters, merge drivers and signing tools are unavailable to those processes. Enroll a clean independent clone without those dependencies. The restriction applies only to controller Git. Interactive shells keep normal build tools, tests and skills.

```sh
make deps check
bin/df3 serve --demo
```

Open `http://127.0.0.1:7313/`. This demo has disposable storage and its own timeline. Use a different free loopback port if occupied. The Cloud Build recipe expects a prepared toolchain image. It has no publication step.

## Stage the Book

1. Set `umask 077` and create a private directory outside all checkouts. Set `BOOK` to a new file in it. Use local storage, directory mode 0700, Book mode 0600, WAL and synchronous FULL. Keep the WAL with the database. Back up with SQLite online backup or after stopping all writers.
2. Run `bin/df3 import-fleet --dry-run` against the registered v2 fleet. Include `--board` for a read-only inventory through the configured loopback Board and installed `vb`. Override paths with `--config` and `--registry`. The importer validates project, channel and space identity against a single registry snapshot. `spaces` counts active bindings. `pending` counts projects absent from that snapshot. `HERDR_SPACE_PENDING` gives the one-based YAML position. A missing binding stages a project with an empty space and zero slots in a fresh shadow Book. A conflicting or duplicate binding fails the import. After the registered space returns, repeat the same import to resolve the pending record. Never substitute another project's space.
3. For an authorized shadow database run `bin/df3 import-fleet --board --write --book "$BOOK"` twice. Compare project, dependency and open task counts. Source IDs are hashed. Imported tasks remain ineligible for execution. Only freshly admitted v3 requests can start work. Review input hygiene before importing.
4. Inject a random `DF3_OWNER_KEY` of at least 32 characters into the UI process. Use `bin/df3 serve --demo --book "$BOOK" --addr 127.0.0.1:7313` and select working data in Settings. The owner key stays in memory. Add `--write` only on an authorized private listener that should accept requests and decisions.
5. Check authenticated `GET /api/state?mode=live`, `/api/events`, RFC3339 `at` replay, the default 24-hour diagnostic window, `window=7d` and an explicit `from`. Compare with a known run and a failure. Inspect `runs`, `check_files`, `machine_samples`, `queue_snapshots` and `queue_deviations` through SQLite read-only access. Full events remain chained. The current view keeps the recent sample tail, last observation per machine, latest queue and deviations. Keep a trusted chain head externally to detect wholesale file replacement.

The migration input `fleet-projects.yaml` describes v2. The following v3 execution manifest is a separately protected file. Never run a v3 controller against a live v2 checkout. When using a different pilot clone, register its exact folder and space in the isolated registry and use a fresh pilot Book.

## Enroll one portfolio

Save one YAML document at `$FLEET` with mode 0600. Each project has a unique ID, repository, worktree root and spool. Repeat the project entry for the other repositories. Manifest order supplies the default rank. Global slots and memory per slot govern the entire portfolio, with a smaller per-project concurrency ceiling. A project can use flat policy fields as below or a nested `policy` object. Keep execution settings out of intake text.

```yaml
slots: 6
memory_per_slot_mib: 1536
killfile: /srv/df3/STOP
projects:
  - project: studio
    name: studio
    rank: 1
    slots: 2
    repo: /srv/df3/repos/studio
    root: /srv/df3/trees/studio
    home: /srv/df3/cli/studio
    machine: cloud-worker
    branch: main
    spool: /srv/df3/spools/studio
    runner: interactive
    terminalroot: /run/df3/studio
    terminal_bin: /usr/local/bin/df3
    terminal_machines: {codex: studio-codex, agy: studio-agy, devin: studio-devin}
    trustcodex: true
    external_sandbox: true
    wallseconds: 2700
    idleseconds: 450
    scope: [src/, tests/]
    scope_mode: strict
    l1_cmd: go test ./... && go vet ./...
    check_timeout_seconds: 480
    seats:
      - {provider: codex, family: openai, model: gpt-6.3-astra}
      - {provider: agy, family: google, model: gemini-4-neon}
      - {provider: devin, family: devin, model: swe-2.1}
    role_providers:
      teamlead: [agy]
      worker: [codex, devin]
      critic: [agy, devin]
      arbiter: [devin, agy, codex]
    defaults: false
    publish: false
    capmicro: 0
```

Create real directories for `repo`, `root`, `home` in advance. Provision Git, the native CLIs, Go tools and project dependencies. The registry must have one matching folder and name with a unique space ID. Optional `space` pins that ID. Use `main` or explicitly `master`. Confirm the base exists, the working copy is clean, there are no credential-bearing remotes or helpers and the pilot has no remote. The manifest above uses Bubblewrap for independent checks. On hosts without working user and network namespaces, set each project's `image` to an installed rootless Docker image ID (`sha256:` followed by 64 lowercase hex digits). Validate this boundary before starting work.

### Real Herdr sessions

- Provision each enrolled Core with an isolated account or rootless container. Mount only the project repository, task root, per-project socket directory and the appropriate CLI profile at identical absolute paths. Unix sockets require the same kernel and a socket-capable shared mount. Match UIDs. Do not mount the controller Book, spool, Git credentials, bot key, Docker socket, owner home or unrelated repositories. A worktree shares its Git object database. Use a disposable independent project clone with no privileged hooks or background processes as the source.
- `external_sandbox: true` delegates confinement to the enrolled machine. Use it only with an actual external isolation boundary. It requires a named machine for every seat. The local mode keeps the Codex workspace sandbox. Publication requires enrolled interactive machines. Do not use a private account's ordinary terminal as an isolation boundary.
- Install the complete CLI distribution, including the Codex code-mode host, native search executable and shell. Finish login, first-launch theme and consent choices in each dedicated profile before admission. Disable paid top-ups. Share the Codex profile's configuration with the controller for exact worktree trust registration. The controller sets trust in that profile only. No credentials belong in a manifest or a Git URL.
- The native CLI is the Herdr terminal process for Codex, AGY, Devin and Pi. `herdr.space` and `herdr.tab` bind at creation. Inspect `hc get` on the enrolled Core to verify executable, PID, cwd, branch and role. Use the real `df3/T…` checkout for repository instructions, tools, shell, builds and tests. Read-only roles must return the same HEAD and a clean tree. Scope covers both sides of renames. `warn` records a deviation, `strict` rejects it. Keep private data and retired models out of all submitted commits.
- Only the controller has release authority. The CLI receives a limited environment, neutral Git identity and blocked remote protocols. A single-use Unix listener supplies the assignment. Keep `DF3_RUN_ID`, `DF3_RUN_RECEIPT` and `DF3_RUN_PROOF` in the original tool shell. The last value authenticates a fresh challenge and both directions of each exchange with HMAC-SHA256. Never log the socket path or capability. Give independent seats separate process namespaces, CLI homes and Core access so peers cannot inspect each other's environments. Upgrade the controller and every mounted CLI binary together. Bad submissions return actionable errors to the same terminal. The first accepted receipt closes the listener and finishes the exact bound tab. On a lost lease or uncertain terminal identity preserve the spool for reconciliation.

### Agent completion

Run `df3 context --run "$DF3_RUN_ID"` from the checkout root. Use the command for the assigned role.

```sh
df3 plan --run "$DF3_RUN_ID" --steps-file /tmp/steps.json
df3 submit --run "$DF3_RUN_ID" --sha "$(git rev-parse HEAD)" --evidence "$CHECK_SUMMARY"
df3 verdict --run "$DF3_RUN_ID" --verdict APPROVE
df3 verdict --run "$DF3_RUN_ID" --verdict REQUEST_CHANGES --finding "$BLOCKING_FINDING"
```

A plan accepts a JSON array or a `Steps` object. Use `--steps-file -` for stdin. Supply `Title`, `Priority` (1–5), `Field` (brownfield, bluefield or greenfield), `Stack`, an exact worker seat from `Pool` as `Model`, and distinct earlier zero-based `Deps`. Existing Python, ML, LaTeX, Markdown, HTML and other repositories retain their languages. Set `new_service: true` only for a new service. Its stack must be Go, Rust, React 19 (`react19`) or Python with an approved `ML_DSP_EXCEPTION`. Medium, high and persistent are the three policy levels.

Submit a clean full HEAD after local checks. Write new Git commit messages in UTF-8. The controller checks original commit bytes using `git cat-file --batch` and scans added lines separately. An ambiguous message encoding stops submission with `HYGIENE_ENCODING`. The controller checks ancestry, merge tree, scope and hygiene. Independent L1 precedes a blind critic from another family. A P0 or P1 finding triggers bounded rework. `DEADLOCK` requests a third family. `LIMIT` records a rate limit even if a worker has uncommitted edits at the assigned HEAD. Those edits remain unaccepted. Portfolio admission checks the teamlead pool for planning and requires a worker with an available cross-family critic for implementation, release and recovery. Tasks without quota stay queued. If independent review becomes unavailable during a run, the controller opens a question. Local acceptance carries a proof with `accepted=true` and `published=false`.

### Independent checks and visual artifacts

Choose exactly one L1 configuration. Replace `l1_cmd` with `files: [{kind: go, path: src/score_test.go}]` for file-level proof. Other kinds are `pytest`, `node`, `playwright`. The command variant accepts trusted Bash with error and pipeline failure handling, including `pytest -q` and `npm test`. Check timeout applies independently to each invocation. Inspect run exit, elapsed time, CPU milliseconds, MiB and sanitized failure in the drawer.

Optional project settings for a UI hook follow.

```yaml
l3_cmd: npm run capture
artifacts: /srv/df3/artifacts/studio
preview_base: https://preview.example.org/studio
```

Write regular PNG or JPEG files named `desktop.png`, `mobile.png`, `desktop.jpg` or `mobile.jpg` into `$DF3_ARTIFACTS`. The only writable artifact bind is the new private run directory. An optional stdout line `DF3_PREVIEW=https://preview.example.org/studio/build` supplies a URL under the configured base. No credentials, queries or fragments. Serve those artifacts separately behind owner access at the configured base plus run ID and filename. With no base, use the relative evidence references under the private artifact root. The L3 run and related owner question carry the references for the same SHA. The hook cannot publish a release.

Docker checks disable networking and mount the checkout read-only. Install `/usr/bin/timeout`, Bash, dependencies and the relevant toolchain in the pinned image. For Go race tests include gcc and vendored dependencies or an offline module cache. Go and command checks get a separate executable `GOTMPDIR`. For Playwright put the executable on PATH and the test dependency on NODE_PATH. Write ordinary temporary files under `/tmp`. Run `make docker-smoke` with `DF3_TEST_IMAGE` and `make herdr-smoke` in the isolated lab. No automatic package installation takes place during a check.

### Quotas and scheduling

The collector samples on startup and every two minutes. Codex uses its authenticated local app server and AGY uses the Gemini subscription group in `agy usage --json`. For Devin, OpenCode and Pi the collector uses an installed provider usage command (for example `devin-usage --json`) or, when that command is absent, `~/.local/state/darkfactory/<provider>-usage.json`. Native subscription windows take the smallest remaining percentage. If a provider has no supported feed, supply an explicit source under the top-level `quota` mapping.

```yaml
quota:
  devin:
    command: /opt/df3/usage
    args: [devin, --json]
  opencode:
    file: /run/df3/opencode-usage.json
```

Use a trusted absolute executable or a fresh regular file. Each may contain a plain integer remaining percentage, JSON `Percent`, per-seat `Remaining`, or `Headers` keyed by `provider/model`. Optional `At` is Unix milliseconds. Headers include `x-codex-secondary-used-percent`, `anthropic-ratelimit-unified-7d-utilization` and `x-remaining-7d-percent`. Structured usage accepts subscription `windows[].usedPercent` and OpenCode rolling, weekly and monthly consumption. No conversion from credits, tokens or VM minutes. Five-minute-old inputs expire. A bounded 15-minute last-observation grace applies per seat and an actual limit suppresses retries for five minutes. Unknown and under-5% seats are ineligible. Check `probes` alongside remaining percentages to spot a stale source.

Interactive seats require subscription access with zero per-call spend. OpenCode and other broker-only routes can use a separate `runner: builtin` enrollment with an absolute Unix `socket`, scoped files and a credential-isolating chat-completions broker. The broker must enforce the per-call ceiling and return exact usage and charge information. `callcosts` is keyed by seat and `capmicro` is the per-request micro-USD cap. Never enable paid paths in shadow.

### Admit work

Only use this on the isolated pilot or following an authorized transfer. A portfolio invocation is a writer. The fleet kill file and each spool's `STOP` (or project `killfile`) pause admission. Run one controller for the whole manifest.

```sh
bin/df3 run --portfolio --fleet "$FLEET" --book "$BOOK" --registry "$REGISTRY"
```

From a second shell inspect the Book or add a clean request. An external CTO bridge can use these same commands. Restrict execution with operating-system permissions. The read-only command verifies the event chain, excludes raw words, worktree paths and lease tokens, and never initializes a missing Book.

```sh
bin/df3 status --book "$BOOK" --json
bin/df3 request --write --book "$BOOK" --project studio --text "$REQUEST" --outcome "$ACCEPTANCE"
```

A single-site `tick` or `run` uses `--write --config "$POLICY" --book "$BOOK"` and a fresh `quotafile` or quota policy. Never run a competing controller on the same spool. A reversible priority preference for a queued task can be enrolled with `defaults: true` and the task ID in `preference`. Issue `bin/df3 preference --write --config "$POLICY" --book "$BOOK"`. The default waits five minutes. A red stop never resumes by timer or free text.

## Telemetry and owner surfaces

Use a separate loopback collector with no owner key. Supply `DF3_MACHINE_KEYS` privately as a mapping from host IDs to distinct random keys. Each host gets only its `DF3_MACHINE_KEY` and a local loopback connection or private tunnel.

```sh
bin/df3 serve --write --book "$BOOK" --addr 127.0.0.1:7314
bin/df3 agent --write --host cloud-worker --role worker --runs "$SPOOL" --endpoint http://127.0.0.1:7314/api/sample
```

Repeat `--runs` for each local project spool in a single agent invocation. For a remote CLI, use its PID root on the machine where those PIDs exist. The first interval primes counters. Signed samples arrive every 15 seconds. Duplicate, invalid, future and stale samples are rejected. Verify the dispatcher heartbeat, gaps and per-run attribution. Leave unavailable measurements as `Нет замера`. Never forward the sampling port publicly.

For Mini App access inject the Telegram credential and numeric owner ID through `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_USER_ID`. Run `bin/df3 serve --mini-only --book "$BOOK" --addr 127.0.0.1:7315 --mini-origin https://mini.example.test` behind a dedicated HTTPS proxy. Replace the example with the exact browser origin or set `DF3_MINI_ORIGIN` instead. Use HTTPS with an optional port and no credentials, path, trailing slash, query or fragment. Forward the original `Origin` and set `Host: 127.0.0.1:7315`. Expose only `/miniapp/`. The configured origin applies only to Mini App assets and API requests. API access still requires signed Telegram initialization data. Keep initialization in the fragment and the TMA authorization header. Disable credential logging. Export offline via `bin/df3 snapshot --book "$BOOK" > "$EXPORT"` and keep the result private.

Run one authorized poller only after the old consumer has stopped. Use `bin/df3 telegram --write --book "$BOOK" --config "$FORUM"`. The following numbers are illustrative. Store real IDs in the private configuration only.

```yaml
forum:
  owner: 1
  chat: -2
  project: studio
  projects: [library]
  intake: 3
  cockpit: 4
  needsyou: 5
  shipped: 6
  alerts: 7
  topic_projects:
    8: library
  commit_bases:
    studio: https://github.com/example/studio/commit
```

Give the bot pin and edit rights. Optionally bind an existing bot message with `cockpit_message_id`. The first confirmed message ID is saved before pinning. Later updates edit that message. Keep the topic bindings stable across restarts. `#Intake` accepts an enrolled `[library] ` prefix. Dedicated topics reject conflicting prefixes. Original words are preserved. An optional protected absolute `asr` executable accepts a voice file ID. Use exit 75 for temporary failure. Other positive exit codes mark an untranscribable recording, which the poller logs and skips. Transient polling failures retry with exponential backoff from one to 30 seconds. Only the owner in the correct forum and topic can bind a decision to its exact Q and SHA. First startup tails historical deliveries. Reconcile an interrupted send with unknown outcome before retry. Configure a trusted commit base for every publishing project to include full links in `#Shipped`.

## Release and rollback

Enable `publish: true` only for an authorized repository. Set `lastverified` to the independently verified full base SHA. `personal-intel` and `moml-course` stay locked. Protected executable hooks outside the repository receive a stage and full SHA. Each checks the real effect and prints only that SHA. The stages are `push`, `ci`, `deploy`, `smoke`, `rollback`. Keep credentials separate from the model environment.

Alternatively configure project `native.remote` with an exact pinned HTTPS GitHub or GitLab URL and `native.askpass` with a private executable. Repository slug and project ID may differ. Keep deploy and rollback hooks. Provide `cloudproject` and `trigger` for branch- and SHA-bound Cloud Build or a trusted CI hook. The native path reads the selected objects through a temporary bare repository with fresh Git configuration and reads back the exact remote ref. Local URL rewrites and credential helpers stay outside that operation. Preserve branch protection. Choose one smoke contract.

- `native.probe` checks a loopback HTTP `/version` with a healthy result and matching SHA.
- `native.health_url` checks an explicit loopback HTTP path for exactly 200. The deploy hook must prove the SHA. A health status alone cannot identify a build.
- Leave both URLs empty and provide a trusted `hooks.smoke` executable that verifies the deployed SHA.

No redirects, remote probe hosts or credentials in URLs. On a deployment or smoke failure verify rollback to the previous live SHA, preserve Git history and schedule at most one recovery task ahead of ordinary work. A failed recovery or unverified rollback opens an untimed owner question. Require the full Book proof before announcing a confirmed release.

## Atomic transfer and reversal

1. Obtain owner authorization, verify the reviewed binary digest, inactive manifest, branch checks and space bindings. Keep a single supervisor-level admission lock and a selector on one filesystem outside both repositories.
2. Under the lock block intake, drain the old writer and poller, verify there are no active leases and record Book watermark, repo heads and live SHAs. Back up the private data. Prepare a selector pointing to v3. Use same-filesystem atomic rename to replace the active selector. Start only the selected writer and poller.
3. Verify one reversible request, SSE continuity, measured hosts, receipt order and the first dashboard edit. Reopen intake only after confirming that there is exactly one admission path.
4. For reversal, set the fleet stop file first. Close intake and stop the v3 writer and poller. Wait for terminal receipts or quarantine orphans. Preserve the Book and spools. Under the lock atomically restore the previous selector and intake route. Reconcile effects after the watermark before resuming v2. Do not replay external messages, rewrite refs or remove evidence.
