# Control Room · Telegram Ops v2 server

**Offline qualification only.** Keep the bridge read-only until a local policy owner, the Board observer and each downstream gateway are enrolled. This document covers the server side of the Telegram Ops OS v2 contract. The delivery client remains in its own change set.

## Trust boundaries

[The aggregator](../ops/control-room/aggregator.mjs) serves the existing local socket or loopback origin. Restrict the origin and the socket to intended clients. Snapshot data is readable without a write credential. The Telegram service authenticates the owner, chat, topic, shown message and one-shot callback. A stolen service bearer represents that service. Keep credentials in private service configuration, out of client data, logs, worker environments and command lines.

- Set `TELEGRAM_OPS_PORT_TOKEN` for v2. An optional different `HERDR_OPS_PORT_TOKEN` permits human answers and receipt lookup. `DF_CONTROL_ROOM_WRITE_TOKEN` belongs only to the legacy owner API. A collision disables writes. Use high-entropy printable ASCII secrets without spaces.
- Configure `DF_FLEET_CONFIG` or `--fleet-config` with the deployed project to Board channel bindings and a read-only Board observer. Admission requires a fresh successful open-task read for the requested project. The display may also show recent completions. It cannot attest writer availability.
- `DF_TELEGRAM_OPS_DIR` defaults to `telegram-ops` under the first `--state-dir`, otherwise under `$XDG_STATE_HOME/darkfactory` with the usual `~/.local/state` fallback. Provision a local, absolute, canonical directory owned by the service account, mode 0700. Keep the SQLite database, its journal and inputs private. Use 0600 single-link regular files. Never restore a stale database over a running writer.
- The default switch is `$DIR/kill-switch`. For a custom path, set `--kill-switch` or `DF_CONTROL_ROOM_KILL_SWITCH` on the aggregator and pass the same `--kill-switch` to the authority CLI. Missing, symlinked, unsafe, unreadable or malformed means stopped. Only the four bytes `run\n` in a private file open admission. The switch blocks new grants and delivery reservations. It cannot recall an already issued external write. Reads and exact receipt recovery remain possible.

`GET /api/snapshot` always includes `killSwitch` (boolean) and `telegramOps` with `version: 2`, four capability booleans (`answers`, `defaults`, `intake`, `cutover`), `questions`, `incidents`, `incidentsComplete` and `releases`. Missing authority yields empty arrays, incomplete incident coverage and disabled capabilities. With a port configured, `ownerWriteEnabled` reflects Telegram answer readiness, including Board health and the switch. The legacy UI uses `legacyOwnerWriteEnabled`. A legacy-only service retains its older readiness field. The v2 client must also check the capability, Board health, switch, age and local authorization before sending.

## Publish a trusted revision

The local policy owner supplies a **complete** revision. Board comments, unverified task completions, terminal text and legacy signed questions cannot self-enroll. This minimal example starts with all operations closed. Replace the illustrative policy hash with the digest of the actual enrolled policy.

```json
{
  "version": 2,
  "revision": 1,
  "capabilities": { "answers": false, "defaults": false, "intake": false, "cutover": false },
  "projects": [{
    "project": "alpha",
    "policyDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "targets": [],
    "intake": null
  }],
  "questions": [],
  "releases": [],
  "incidents": [],
  "incidentsComplete": false
}
```

```sh
umask 077
install -d -m 700 -- "$DIR"
port=ops/control-room/telegram-authority.mjs
node "$port" publish --directory "$DIR" --input "$REVISION_FILE"
node "$port" unresolved --directory "$DIR"
```

Use a private absolute input path, at most 1 MiB. Validate the result and read back the snapshot before enabling any client. A repeated identical revision is a no-op. A changed document must increase `revision`. Removing a question revokes it. A changed or reintroduced question needs a higher version. A decided question cannot be reused for a new decision. Publish fresh verified records as the source changes. Retain completed rows across polling outages. Use `incidentsComplete: true` only for a complete authoritative set.

[The validators](../ops/control-room/telegram-contract.mjs) and [wire fixtures](../ops/control-room/telegram-ops.test.mjs) specify the exact keys. Each project needs a current `policyDigest` and allowlisted release `targets`. To allow intake, replace `null` with `{routes,tiers,create,maxCostCents,model,allowedPaths,writerAvailable}`. Choose a known model, a finite cap of 0–500 cents and explicit paths. The interactive route requires the current enrolled interactive worker model and an existing project. A new project proposal requires a pre-enrolled binding and cannot start a terminal.

## HTTP and receipt protocol

[HTTP handler](../ops/control-room/telegram-http.mjs) · [transactional store](../ops/control-room/telegram-store.mjs)

| Route under `/api/telegram/` | Operation | Binding and result |
|---|---|---|
| `POST owner-answer-port` | `answers` | Item ID, project, version, question digest, question/task/attempt IDs, epoch, respondent, expiry, checkpoint SHA and turn, choice. One durable `applied` winner per project and question across both ports and both actors. |
| `POST intake` | `intake` | `type=DATA_ONLY`, project, create, scope, priority, tier, route, expiry, proposal hash. One `pending` receipt per proposal and at most one pending writer per project. Backlog has no writer. |
| `POST cutover` | `cutover` | `action=request_cutover`, subject, SHA, target and plan digest. Only a verified completed record with the current canonical plan can reach `awaiting_signature`. |
| `GET receipts/<key>` or `GET receipts?key=<key>` | Lookup | Private bearer. Returns just the bound receipt, or 404 for an absent key. No listing or execution API. |

Use one `Authorization: Bearer …` header. POST takes `Content-Type: application/json`, no content encoding, a single `Idempotency-Key`, no query, and a UTF-8 body of at most 16 KiB. Times are Unix milliseconds on this wire. New requests can be at most 45 seconds old or 5 seconds ahead. `H` is lowercase SHA-256 of compact UTF-8 JSON with recursively sorted object keys in JS order and array order preserved.

```text
request = {schema:"darkfactory.ops.request.v1", operation, actor, requestedAt,
           payload, payloadDigest, idempotencyKey}
payloadDigest  = H({operation, actor, payload})
idempotencyKey = H({key:localCardKey, payloadDigest})
receipt = {schema:"darkfactory.ops.receipt.v1", idempotencyKey,
           payloadDigest, actor, ref, status}
```

The server verifies the payload hash and header/body key equality. It reconstructs `decision:` + `H([project,questionId])` and `shipped:` + `H(subject)`. The intake wire omits the client's local card key and revision. Its proposal hash binds the domain once. The server cannot independently reproduce that local card hash. It rechecks the actual payload against local policy.

- Answers are closed-choice `darkfactory.operational.v1` questions, reversible, pre-admission, without side effects, with a known capped cost and a lifetime of at most one day. Only the enrolled Telegram client can submit `owner_twin`. D-108 with the D-115 five-minute window requires the published recommendation, both capability bits, matching basis and `dueAt = deliveredAt + 300,000` before expiry. The service must hold evidence of a notifying send for this exact version. The server checks the audit fields and time. It cannot observe Telegram delivery directly. The sole immediate exception is an enrolled zero-cost `kind="technical"` question with D-108 delegation and both grants. Its recommendation uses `defaultAudit={policy:"D-115",basis}` without a delivery clock or notification. Leave defaults off until the client receipt canary passes.
- The server independently checks text, paths, Red Stops, enrollment, cost, model, tier, writer availability and expiry. Text grants no authority. Sensitive, destructive, deployment, spending, access or out-of-scope actions require a separate process. A signature-required `darkfactory.question.v1` never enters this port.
- A release subject is `{project,taskId}` or `{project,runId,invocationId}`. Require `planDigest=H({...subject,sha,plan})` for `plan={target,change,smoke,rollback}`. A `source="worker"` receipt also requires the enrolled invocation, successful exit, completed turn, verified artifacts and absence of terminal failure. Even an applied gateway request provides no evidence of a live deployment.

The server checks current authority, time and switch inside `BEGIN IMMEDIATE` and persists the decision and receipt together with SQLite synchronous FULL. A full request replay, including `requestedAt`, returns the stored receipt even while stopped. Same key with a different request yields 409. A valid envelope with a negative domain decision receives a durable `rejected` or `conflict` receipt at HTTP 200. Invalid shape, method, auth, size or encoding is refused before processing. On timeout, transport loss, ambiguous error, 503 or a missing receipt, reconcile by GET only. Compare schema, key, payload digest, actor, status and reference before announcing success.

## Deliver and reconcile locally

[Authority CLI](../ops/control-room/telegram-authority.mjs) · [intake delivery](../ops/control-room/telegram-delivery.mjs)

```sh
node "$port" handoffs --directory "$DIR"
node "$port" deliver-intake --directory "$DIR" --input "$ENROLLMENT" --key "$KEY"
node "$port" unresolved --directory "$DIR"
node "$port" settle --directory "$DIR" --input "$VERIFIED_RESULT"
```

Only a trusted gateway reads private handoffs. These commands are independent operations. Never settle just because delivery was attempted. A handoff rechecks capability, policy digest, expiry and binding. Revoked or expired grants disappear from actionable handoffs. `unresolved` still shows outstanding receipts and delivery markers while stopped.

The intake gateway takes a separate private `{project,policyDigest,channel}` enrollment, adding `space,cwd,codex` for Herdr. Use canonical absolute paths and a registered project Space. Supply `DF_TELEGRAM_BOARD_URL` (HTTPS or local loopback) and `DF_TELEGRAM_BOARD_TOKEN` to this gateway only. Grant read access to the enrolled project channel and read/post only on its separate `tg-intake/<project>` channel. Keep that channel out of automatic dispatch and sync. The gateway checks the open queue again, reserves `dispatching` and posts the exact data under `tg-<key>`. Board creates a task, backlog a message. Herdr records a message, rechecks writer and enrollment, reserves `board-<id>` and creates a fixed read-only interactive session with no user text or prompt. Only the expected live PTY, command, cwd, label set and PID qualify.

A lost Board reply or unconfirmed PTY leaves a pending receipt. Inspect the private journal, exact Board body and idempotency key, and any matching Herdr terminal before manual reconciliation. Never blindly send or launch again. A trusted gateway can record `{idempotencyKey,payloadDigest,status,externalRef}` with `applied`, `rejected` or `conflict` using its own verified evidence. Settlement records evidence even when stopped. The separate release gateway still owns revalidation, signature, deployment and smoke.

## Enable or stop

Keep both clients read-only during enrollment. Publish only the capabilities with working gateways. After approval, replace the switch atomically in its own directory. The following example uses the default path.

```sh
switch_file=$(mktemp "$DIR/.switch.XXXXXXXX") &&
  printf 'run\n' > "$switch_file" &&
  mv -fT -- "$switch_file" "$DIR/kill-switch"
```

Verify a fresh snapshot with `killSwitch=false` and the intended capabilities, a synthetic decision, a competing Herdr answer, exact GET readback and a server restart. Stop by removing the private switch. Check `killSwitch=true`, denied new work, preserved receipt lookup and `unresolved` before rollback. Retain the ledger and reconcile all in-flight actions. After integrating the Telegram client branch, run `node ops/df-map.mjs --write-doc` against the combined tree and repeat the wire and notifying-send canaries.
