# Darkfactory v3 · delivery receipt

**2026-12-13 UTC · `feat/darkfactory-v3-autonomous` · scope `v3/**`**

**[LIVE VERIFIED]** One isolated local Git task ran on the worker through real Herdr Core, Codex, an independent Go test and AGY. Both the authenticated Observatory API and the browser read the resulting SQLite Book on loopback port 7313.

**[CODE ONLY — NOT ENABLED LIVE]** Production portfolio scheduling, the production forum, release credentials, remote publication, external CI, deployment, rollback and the v2 selector remain off. No push, public endpoint, real forum send or v2 service control was performed. The local task has an acceptance proof and no publication proof.

## Real pilot

The request was to clamp an integer to the inclusive range 0–100 in `score.go` without modifying the supplied tests. The pilot repository had no remote. A dedicated Core and two enrolled CLI machines used rootless containers. The pilot used a private registry, a fresh Book and `df3 run --portfolio` with one project, one slot and publication disabled. Herdr Core 0.1.23 ran the actual CLI directly in the worktree. Each terminal carried the matching `herdr.space=sp-studio` and its own `herdr.tab` at creation.

| UTC start | Event | Terminal and evidence |
| --- | --- | --- |
| 10:41:06.128 | Plan · T01 | AGY 1.5.30 on `seat-agy/t1`, branch `df3/T01`. Accepted `df3 plan` at sequence 17. |
| 10:41:24.699 | Worker · T02 | Codex CLI 0.177.3 on `seat-codex/t1`, branch `df3/T02`. OpenAI `gpt-6.3-astra` submitted a clean commit via `df3 submit`. Sequence 31. |
| 10:41:57.501 | L1 | Rootless, network-disabled Go race check of `score_test.go`. One pass, zero failures, 14,062 ms elapsed, 38,810 ms CPU, 219 MiB peak. Sequence 37. |
| 10:42:11.571 | Blind L2 | AGY on `seat-agy/t2` in `df3/T02`. Google `gemini-4-neon` returned `df3 verdict APPROVE` on the identical SHA. Sequence 49. |
| 10:42:49.979 | Book | R1 done, T01 and T02 done, P1 accepted, zero open questions, zero live terminals after completion. Sequence 50. |

- Main stayed at `3b483d72fd51bff103ee24080cfdbd4cbec570d0`. The only changed path in `e7deb3c370c3ac39990639f1657e8b5d9618589a` was `score.go`. Worker, check, critic and proof all refer to that candidate.
- Book chain head `68caf1fb40827f8e8edc1e285d22acf3908888ca4e8424676d1ee875f9ddfc37`. Read-only status reported `accepted=true` and `published=false`. Elapsed time including setup was 116 seconds.
- The pilot used a development binary with SHA-256 `e69feca516d00e609cdb55f4940e910a21e1ab765eb95d95639e2e6e5211e992`. In that build the local check inherited the first seat's provider label. Its command, CPU and memory came from the independent container. Later builds label check runs as local. The original Book remains unchanged.
- Two setup trials exposed first-run AGY colors and the need to install the Codex code-mode host with the CLI. The pilot harness selected the default color scheme on fresh AGY screens. It supplied no plan, edit or verdict. Native subscriptions were already authorized. First-launch consent and CLI setup belong in provisioning.
- A second verification used the clean implementation binary. `GET /api/state?mode=live` returned 403 without authorization and 200 with the owner key. Replay at the critic start showed `reviewing` and no P1. The head showed P1. Chromium signed in through Settings, displayed R1 and received SSE. The key was absent from URLs and browser storage. Offline export and replay left the head unchanged. Temporary servers were stopped.

## Verification

The clean build of implementation `27b81ac8b5d540e98dd063f5e505f01834bedc61` used Go 1.27.5 and Node 22.23.5. Its stripped, statically linked Linux amd64 binary was 16,777,376 bytes with SHA-256 `095492224cad9a3379cf44dbea19bc13c5d2961389307acdcb69400027733142`, `CGO_ENABLED=0` and clean VCS metadata. Test and documentation commits can change embedded Git metadata. Verify distributed files against the package manifest.

| Check | Result |
| --- | --- |
| Go | `go mod verify`, `go vet ./...`, staticcheck and govulncheck passed. `go test -race -count=1 ./...` reported 50 top-level passes plus 10 subtest passes, zero failing or skipped tests. |
| Release state machine | Five repeated race runs of the two-branch simulation passed. Git worktrees and Node L1 were real. Injected L1 and L2 failures caused separate returns. A deadlock used a third family. Deployment failure rolled back, admitted one recovery task first and either verified or stopped on the second failure. Release effects were doubles. |
| Native runtime | `make herdr-smoke` passed eight direct PTY cases across two Core placements with CLI test peers. The live model pilot above is separate. `make docker-smoke` passed worker, check and critic. Bubblewrap user namespaces were unavailable on the worker. Rootless Docker handled the independent checks. |
| Flexible checks | Real `go test ./... && go vet ./...`, stderr, exit 13, 2-second timeout, desktop and mobile artifact byte comparison, preview URL and per-file proof tests passed. Invalid origins, missing previews and symlink artifacts were rejected. |
| Portfolio | One daemon enrolled nine temporary repos with a three-slot global queue. Four sources refreshed after 121–122 seconds. Codex moved from 25% to 24% remaining. AGY reported 94%. Devin and OpenCode feeds were unavailable on this host. Structured windows, headers, command/file inputs, staleness, limited seats and partial failure were tested independently. Unknown percentages were excluded. |
| Ledger and telemetry | 120,960-sample replay with historical cut points passed. Smoke observed 20,296 KiB server high-water RSS, 7,804 KiB sampler and 8,416 KiB peak in the active two-spool check. These are measured workloads. |
| Observatory | TypeScript strict check, Vite build, 3 Node checks, 8 Vitest tests and 30 Chromium tests passed. All 24 PNGs matched the visually inspected audit by SHA-256. Five views and Pro diagnostics cover both graphite and light at 1440×960 and 390×844. No web or protected core package changed after the live-ops directive. |
| API and Telegram | 37 replay positions, SSE 37 → 38, Mini App 403/200, signed telemetry and script-free offline HTML passed. An isolated TLS peer with external networking disabled exercised five accepted requests, topic routing, voice transcription adapter, duplicate callback denial, shipped proof links, one pin, three edits and restart from offset 22. |
| Compatibility | The v2 suite passed 3,481/3,481 in a clean clone of `34764c76`. The real read-only fleet inventory returned nine projects and nine spaces. Two imports of five open Board items into the same new shadow database retained sequence 1 and the same head with zero runs. No v2 writes. |

Both monitored v2 units were active with successful state at verification. Herdr Core retained its original process. The dispatcher's activation timestamp changed to 09:40:40 UTC, with zero automatic restarts reported. No lifecycle command was issued by this work. Available journal data did not identify the cause.

## Reproduce and operate

Use `make -C v3 deps check` in a fresh checkout with the documented toolchain. Start the disposable story with `v3/bin/df3 serve --demo`. Follow [the cutover runbook](docs/CUTOVER_V3.md) for the private manifest, pre-enrolled CLI machines, read-only status, sampling, forum, release contracts and reversal procedure.

The pilot approval applies to its score change only. Review of the factory itself is a separate read-only process with the reviewed revision and attestations stored outside the candidate. No production acceptance or transfer is implied by these local checks. Operational spools, model sessions, credentials, screenshots, build products and the live pilot database remain outside tracked source.
