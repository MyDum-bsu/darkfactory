# Darkfactory v3 · delivery receipt

**2026-12-13 UTC · `feat/darkfactory-v3-autonomous` · scope `v3/**` plus the verbatim owner addendum**

## L2 corrections · 2026-12-13 UTC

**[CODE ONLY — NOT ENABLED LIVE]** The audited base was `ec69d3be854cf800a6d3236ef198cf08ab462963`. Implementation `dc4ddcaef90654a43f0b33b5ddcaf4c6bbee34da` changes only `v3/**`. The receipt follows in a separate documentation commit. Independent L2 re-review remains pending. No production services, live v2 files or remote refs changed.

- P1-1 through P1-3 cover credential and phone detection, explicit HTTPS Origin handling for Mini App assets and authenticated API requests, and quota checks by task role. Admission and execution use the same cross-family worker and critic selection.
- P2-1, 2, 3, 4, 5 and 7 preserve worker failure diagnostics and rate-limit receipts, separate prose checks from the active model allowlist, remove the implicit quota bridge, monitor both output streams and recover Telegram polling. The ASR adapter reserves exit 75 for temporary failures. P2-6 was outside this correction batch.

| Verification on the clean implementation SHA | Result |
| --- | --- |
| Go 1.27.5 | `go vet ./...` and `go test -race -count=1 ./...` passed. A JSON rerun counted 13 tested packages, 66 top-level passes, 16 subtest passes, zero failures and zero skips. |
| Hygiene | `runtime.Inspect` passed from the audited base through the implementation commit. All 45 non-test Go files passed `book.Sensitive`. Synthetic credential and formatted phone fixtures were detected. |
| Binary | `make -C v3 build` produced a stripped static Linux amd64 binary with `vcs.modified=false`. The implementation build was 16,814,240 bytes, SHA-256 `02d1eb69d65c60878bafaa1bcf784006b242209727bf6123c95aa2653e599b8b`. Rebuilding after the receipt changes embedded Git metadata. |
| Web | Node 22.23.5, TypeScript `--noEmit`, Vite, 8 Vitest tests and 3 Node checks passed. The root-level npx commands used `vitest run --root v3/web src` and `tsc --noEmit -p v3/web` because `--prefix` alone leaves the working directory unchanged. |
| Binary smoke | `node v3/web/tests/smoke.mjs` passed 37 replay positions, SSE 37 → 38, Mini App 403/200, snapshot and signed telemetry. |
| Mini App | Chromium headless build 1255 at 390×844 rendered the demo behind a disposable loopback TLS proxy. Both bundled JS and CSS sent the configured HTTPS Origin and received 200. Signed state was read-only. The initialization fragment was cleared. An origin with a path was rejected at startup. |
| Telegram | An isolated transport and temporary Book exercised poll retry, a failed voice transcription, stale callback acknowledgement and the next intake. The durable offset advanced to 14. No external forum traffic was sent. |

## Earlier pilot status

**[LIVE VERIFIED]** One isolated local Git task ran on the worker through real Herdr Core, Codex, an independent Go test and AGY. The same score contract was rechecked from its original base after adding terminal challenge authentication. Both the authenticated Observatory API and the browser read the resulting SQLite Book on loopback port 7313.

**[CODE ONLY — NOT ENABLED LIVE]** Production portfolio scheduling, the production forum, release credentials, remote publication, external CI, deployment, rollback and the v2 selector remain off. No push, public endpoint, real forum send or v2 service control was performed. The local task has an acceptance proof and no publication proof.

## Real pilot

The signed run below used `daaf6db7cfe36ce8cdbdd68396fa0f8874c6dc52`. The request was to clamp an integer to the inclusive range 0–100 in `score.go` without modifying the supplied tests. The pilot repository had no remote. A dedicated Core and two enrolled CLI machines used rootless containers. The pilot used a private registry, a fresh Book and `df3 run --portfolio` with one project, one slot and publication disabled. Herdr Core 0.1.23 ran the actual CLI directly in the worktree. Each CLI used its own ephemeral HMAC-SHA256 capability, never passed in arguments or labels. Each terminal carried the matching `herdr.space=sp-studio` and its own `herdr.tab` at creation.

| UTC start | Event | Terminal and evidence |
| --- | --- | --- |
| 11:29:01.057 | Plan · T01 | AGY 1.5.30 on `seat-agy/t1`, branch `df3/T01`. Accepted `df3 plan` at sequence 22. |
| 11:29:33.231 | Worker · T02 | Codex CLI 0.177.3 on `seat-codex/t1`, branch `df3/T02`. OpenAI `gpt-6.3-astra` submitted a clean commit via `df3 submit`. Sequence 37. |
| 11:30:05.182 | L1 | Rootless, network-disabled Go race check of `score_test.go`. One pass, zero failures, 15,584 ms elapsed, 40,314 ms CPU, 220 MiB peak. Local execution. Sequence 44. |
| 11:30:20.773 | Blind L2 | AGY on `seat-agy/t2` in `df3/T02`. Google `gemini-4-neon` returned `df3 verdict APPROVE` on the identical SHA. Sequence 53. |
| 11:30:47.677 | Book | R1 done, T01 and T02 done, P1 accepted, zero open questions, zero live terminals after completion. Sequence 54. |

- Main stayed at `3b483d72fd51bff103ee24080cfdbd4cbec570d0`. The only changed path in `58fe6ac45fb872f34b9982f6d62621ad12064015` was `score.go`. Worker, check, critic and proof all refer to that candidate.
- Book chain head `93fe62be4d35bdf601db02bf05b9a5c4ca41ca6df27c8ff28c8dd6454a2b1e5b`. Read-only status reported `accepted=true` and `published=false`. Elapsed time including setup was 116 seconds.
- The earlier development run reached the same acceptance criteria at sequence 50, candidate `e7deb3c370c3ac39990639f1657e8b5d9618589a`, chain head `68caf1fb40827f8e8edc1e285d22acf3908888ca4e8424676d1ee875f9ddfc37`. The old build inherited a provider label for a local check. The signed run fixed that attribution. The Books are separate and unmodified.
- Two setup trials exposed first-run AGY colors and the need to install the Codex code-mode host with the CLI. The pilot harness selected the default color scheme on fresh AGY screens. It supplied no plan, edit or verdict. Native subscriptions were already authorized. First-launch consent and CLI setup belong in provisioning.
- A second verification used the clean implementation binary. `GET /api/state?mode=live` returned 403 without authorization and 200 with the owner key. Replay at the critic start showed `reviewing` and no P1. The head showed P1. Chromium signed in through Settings, displayed R1 and received SSE. The key was absent from URLs and browser storage. Offline export and replay left the head unchanged. Temporary servers were stopped.

## Verification

The clean build of implementation `daaf6db7cfe36ce8cdbdd68396fa0f8874c6dc52` used Go 1.27.5 and Node 22.23.5. Its stripped, statically linked Linux amd64 binary was 16,793,760 bytes with SHA-256 `4d9f978243b4f6eb3d93695d6ea46f150b32de477c35de90dcf95507c469ab7d`, `CGO_ENABLED=0` and clean VCS metadata. Test and documentation commits can change embedded Git metadata. Verify distributed files against the package manifest.

| Check | Result |
| --- | --- |
| Go | `go mod verify`, `go vet ./...`, staticcheck and govulncheck passed. `go test -race -count=1 ./...` reported 55 top-level passes plus 14 subtest passes, zero failing or skipped tests. |
| Release state machine | Five repeated race runs of the two-branch simulation passed. Git worktrees and Node L1 were real. Injected L1 and L2 failures caused separate returns. A deadlock used a third family. Deployment failure rolled back, admitted one recovery task first and either verified or stopped on the second failure. Release effects were doubles. |
| Native runtime | `make herdr-smoke` passed eight direct PTY cases across two Core placements with CLI test peers. The live model pilot above is separate. `make docker-smoke` passed worker, check and critic. Bubblewrap user namespaces were unavailable on the worker. Rootless Docker handled the independent checks. |
| Terminal and Git regressions | Rejected sibling context and verdict requests, replayed signatures and reflected responses. A valid receipt still worked. Controller Git blocked a repository-selected executable. Message headers, color configuration and a later revert could not hide rejected content. Local Git URL rewrite rules did not affect the isolated publication configuration. The URL check was offline. |
| Flexible checks | Real `go test ./... && go vet ./...`, stderr, exit 13, 2-second timeout, desktop and mobile artifact byte comparison, preview URL and per-file proof tests passed. Invalid origins, missing previews and symlink artifacts were rejected. |
| Portfolio | One daemon enrolled nine temporary repos with a three-slot global queue. Four sources refreshed after 121–122 seconds. Codex moved from 25% to 24% remaining. AGY reported 94%. Devin and OpenCode feeds were unavailable on this host. Structured windows, headers, command/file inputs, staleness, limited seats and partial failure were tested independently. Unknown percentages were excluded. |
| Ledger and telemetry | 120,960-sample replay with historical cut points passed. Smoke observed 20,360 KiB server high-water RSS, 7,808 KiB sampler and 8,604 KiB peak in the active two-spool check. These are measured workloads. |
| Observatory | TypeScript strict check, Vite build, 3 Node checks, 8 Vitest tests and 30 Chromium tests passed. All 24 PNGs matched the visually inspected audit by SHA-256. Five views and Pro diagnostics cover both graphite and light at 1440×960 and 390×844. No web or protected core package changed after the live-ops directive. |
| API and Telegram | 37 replay positions, SSE 37 → 38, Mini App 403/200, signed telemetry and script-free offline HTML passed. An isolated TLS peer with external networking disabled exercised five accepted requests, topic routing, voice transcription adapter, duplicate callback denial, shipped proof links, one pin, three edits and restart from offset 22. |
| Compatibility | The v2 suite passed 3,481/3,481 on `34764c76`, `61bf4017` and `f68ba1b4` in clean clones. The initial real read-only fleet inventory returned nine projects and nine spaces. The current v2 registry has five matching spaces. The second shadow inventory below covers this change. No v2 writes. |

At 11:32:08 UTC the Herdr registry on disk showed five entries. The v2 YAML and policies still described nine projects. A second read-only Board inventory and two imports into one fresh private Book found nine projects, five active bindings, four pending bindings, five open items, zero runs and zero publication grants. Both imports left sequence 1 and head `78e4bc775292386013e710625b71f246a1f6c54361b78c779c8c755ff3be1129`. The four pending entries have zero slots. Production enrollment still requires an exact active space. The importer does not edit the registry.

A subsequent independent review identified a Git display-encoding issue. Two tests first reproduced missed synthetic values with UTF-16BE output and a different declared commit encoding. Both passed after switching the controller to raw, length-delimited commit objects. An additional check ran the updated worker and critic gates against both original pilot worktrees. They passed on their recorded SHAs. The package verification manifest records the final build and test counts.

A stress pass on an earlier revision reproduced two intermittent failures. Concurrent `git worktree add` processes could observe a partially initialized `commondir`. A numeric suffix in a Git-generated merge message could resemble a phone number. The controller serializes registration per repository, rechecks the lease and names each dependency in its merge subject. Worker execution stays concurrent. Sixteen consecutive race repetitions passed both branches after these changes, followed by the five repetitions above.

The owner authorized the exact `docs/DARKFACTORY_V3_LIVE_OPS_ADDENDUM.md` file in a separate local commit. The source and committed SHA-256 both equal `a90d2adff01e8480420313e0b79b44f4de00e67ce89cc3ffb3fddf11eb137104`. All other changes are under `v3/`.

Both monitored v2 units were active with successful state at verification. Herdr Core retained its original process. The dispatcher's activation timestamp changed to 09:40:40 UTC, with zero automatic restarts reported. No lifecycle command was issued by this work. Available journal data did not identify the cause.

## Reproduce and operate

Use `make -C v3 deps check` in a fresh checkout with the documented toolchain. Start the disposable story with `v3/bin/df3 serve --demo`. Follow [the cutover runbook](docs/CUTOVER_V3.md) for the private manifest, pre-enrolled CLI machines, read-only status, sampling, forum, release contracts and reversal procedure.

The pilot approval applies to its score change only. Review of the factory itself is a separate read-only process with the reviewed revision and attestations stored outside the candidate. No production acceptance or transfer is implied by these local checks. Operational spools, model sessions, credentials, screenshots, build products and the live pilot database remain outside tracked source.
