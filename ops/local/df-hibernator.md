# df-hibernator — conservative hibernation of declarative worker roles

`ops/local/df-hibernator.mjs` is a local, worker-only CLI. It talks only to the
local Herdr Core through the pinned default-session `HC_SOCKET` (by default
`$XDG_RUNTIME_DIR/herdr-core/default.sock`). It has no remote shell path, no
raw PID or process-group fallback, no `hc kill` fallback, and no dependency on
an application server.

## Identity and installation

`--apply`, `list`, `claim`, and `ack` run only when the host is actually
`cloud-worker` or when the pinned `DF_HIBERNATOR_WORKER_ID` equals the trimmed
`/etc/machine-id`. The same machine
identity is rendered into `ConditionHost=` in `df-hibernator.service.in`. The
service and timer templates are installation sources only; tests neither install
nor start units.

The user-facing executable is `~/.local/bin/df-hibernator`, rendered from
`ops/local/df-hibernator.sh.in`. The launcher exports the same pinned
`DF_HUB_HOME`, `HC`, and `DF_HIBERNATOR_WORKER_ID` configuration as the systemd
service because sidebar `hc exec` does not inherit systemd unit environment. It
then execs the repository Node entry point. The sidebar invokes only that fixed
launcher path on machine `cloud-worker`; no user input becomes part of the path
or shell command.

An absolute `DF_HERDR_ROLES_PATH` may override the role registry path in the
same manner as telemetry. Otherwise the registry is
`$XDG_CONFIG_HOME/darkfactory/roles.json`, with `HUB_HOME` taken from
`DF_HUB_HOME` and `WORKER_HOME` from `DF_WORKER_HOME` or the local home.

## What must be proved before SIGTERM

The gate is fail-closed and intentionally conservative. The role must be a
current declarative `cloud-worker` role (never `cto`) with a positive
`hibernateAfterMin`; by production default this is 45 minutes, independent of
the timer polling interval. The terminal must be the sole exact layout leaf for
the current Space and role tab. Non-local addresses, Darkfactory runtime names,
parent/background terminals, task-labelled terminals, ineligible states, pinned
terminals, focused or attached terminals, malformed HC status, and ambiguous or
duplicate panes are rejected before probing process details.

Canonical terminal cwd, foreground cwd, and process cwd must all match the
pinned role/space folder. Terminal PID must equal foreground PID (only a direct
harness is eligible), `/proc/PID/cmdline` must exactly match foreground argv,
and the PID start tick and boot id are reread immediately before signalling.
Every `/proc/PID/task/*/children` file must be present, well formed, and empty.
The socket check runs after the terminal screen read has completed and before
any later fresh HC call: `/proc/net/unix` must contain exactly one listening
unix-stream row for the pinned socket path and no client or other row for that
path.

The visible screen must be a complete exact screen ending in a recognizable
empty harness input marker. Unknown prompts fail closed; approvals, yes/no
questions, selection prompts, streaming, working, and interrupt indicators are
vetoes even if an input marker is also present.

Slot evidence follows the real `reserveWorktree` protocol. Only SHA256-named
reservation JSON files, known `scope-<sha256>.json` daemon records, and lock
files are admitted. Unknown entries are malformed. WAL records are read once per
state directory; active records with unresolved references, references matching
the candidate terminal name/address (after stripping only `cloud-worker/`), or
active records for any folder ancestor veto selection. Missing registry state
is unknown, not eligibility. The full ancestor chain is kernel-locked during
apply and dry-run probes existing locks read-only through an already-open file
descriptor.

AGY is accepted only for an explicit resumable argv or one uniquely open
artifact FD, then only when the owned, regular, non-symlink SQLite file at the
canonical fixed conversation path positively binds the exact id through the real
`trajectory_meta`/`steps` schema. Codex is accepted only through the fixed
rollout JSONL layout whose first `session_meta` record has the exact id and cwd.
A process environment naming a non-default `HOME` or `CODEX_HOME` store vetoes
proof. Missing artifacts are distinct from unreadable or corrupt artifacts; cwd
alone never proves a session.

## State and receipts

Private state is `$XDG_STATE_HOME/darkfactory/hibernator` mode `0700`.
`hibernated-sessions.json` is atomic, mode `0600`, fsynced, and written before
SIGTERM; persistence failure prevents the signal. The receipt stores technical
identity only: ids, ticket, PID/start tick/boot id, timestamps, a folder hash,
harness/session id, the exact AGY skip-permissions posture, and a relative
artifact locator. It never stores resolved
workspace paths, prompts, screen text, environment, or user data.

After publication, all candidate evidence is rechecked once more before
signalling because fsync takes real time. Signalling uses `/usr/bin/python3 -I`
with `pidfd_open`/`pidfd_send_signal` and explicit guard exits; the pinned unix
socket is rechecked inside that guard immediately before the signal. There is no
fallback. A crash after publication still leaves one armed receipt, which is
listed only after lifecycle evidence proves the old harness is no longer
running; a still-running identical process can be retried safely after complete
revalidation.

`list` is read-only and returns only `{spaceId, roleId, tabId, address,
ticket}`. `claim` revalidates registry, route, folder, ticket, artifact path,
and replacement state under the state lock, then creates a 60-second lease so
duplicate clicks cannot launch twice. Positive disk proof returns `resume` with the stored permission posture;
definite absence of the exact artifact leaf inside an accessible store returns
`expired`; a missing/unreadable store, corrupt artifact, or any other
uncertainty is a typed error. `ack` removes
only the matching claimed ticket, leaving retry possible if launch failed.
Duplicate role receipts are rejected when the ledger is written.

## CLI grammar

Exactly one of:

- `[]` or `--dry-run` — read-only report, no state creation, no write lock, no signal;
- `--apply` — evaluate and hibernate eligible roles;
- `list` — print sanitized receipts;
- `claim SPACE ROLE TICKET FOLDER`;
- `ack SPACE ROLE TICKET`.

Output is JSON. Errors use stable typed codes and deliberately omit sensitive
paths, argv, prompts, screen tails, and user data.
