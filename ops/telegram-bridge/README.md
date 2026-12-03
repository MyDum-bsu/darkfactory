# Telegram bridge Needs-You sync

The bridge is offline-safe by default. Control Room synchronization is opt-in and is enabled only when both sides are configured deliberately:

- `DF_CONTROL_ROOM_URL`: strict root-only HTTPS origin, or root-only loopback HTTP origin such as `http://127.0.0.1:44110/`.
- `DF_CONTROL_ROOM_WRITE_TOKEN`: optional nonempty ASCII bearer token used only for owner answer writes. Without it, Needs-You cards are read-only and render no action buttons.

These values are read from the same configuration source as the rest of the bridge. When `TELEGRAM_ENV_FILE` is used, ambient process environment values do not leak into the file-based configuration.

## Topic setup

Run `/setup` in the authorized Telegram group as the owner. The standard `#Needs-You` topic is created or reconciled through the existing durable topic binding flow. Cards are sent only to the currently bound authorized `needs-you` route; there is no direct-message or other-topic fallback.

## Verification

The offline gate uses synthetic Telegram and Control Room transports only:

```sh
node --test ops/telegram-bridge/*.test.mjs
git diff --check
```

## Exactly-once boundary

Owner writes are deduplicated transactionally: one callback token claim, one persisted payload hash, and one stable Control Room idempotency key. A transient or ambiguous write is never retried automatically; the owner must explicitly retry the same answer. A different answer after an ambiguous write is blocked rather than replacing the first payload.

Telegram `sendMessage` has no idempotency key. If a card send fails ambiguously, the bridge therefore does not replay it, because replay could duplicate the card. The failed send and ordinary unrelated outbox jobs remain isolated from each other. Terminal card edits target only the recorded Telegram message for the configured Control Room origin.

This implementation and its tests do not activate a live bridge, contact a Board, or use production data.

## Reversible release pilots (disabled by default)

The release pilot uses the **pinned owner's private channel**, not the Control Room topic or a fallback route. A controller-only operator bootstrap can call `installPilotPorts` from `board_pipeline/release-pilot.mjs` before starting the accepted controller. Bind the actual `repoId` and `target`, the normal `createDeployRunner` configuration (mode, effects, repair-ticket and critical-alert ports), `observePreview: store.observePreview` on the same secure bridge database and identity, and the target benchmark port. No bot token belongs in worker state. Do not inject bootstraps via inherited worker environment variables.

The trusted route separately enrolls `deployPilot: {target, mode, reversible: true, protectedBranch, preview_url}`. The `measure({sha,target,stage,run})` port runs the same workload on the requested immutable revision and returns `{sha,elapsedMs,outputDigest}`; `run: 0` is warmup. Do not time different workloads or use candidate-reported timings. Missing ports hold; without an enrolled pilot the existing release flow is unchanged.

An acknowledged Telegram message opens the window (`windowMs`, default 1800000). The bridge serializes callbacks and expiry in its database. A return recorded at the deadline wins; timeout is only final after the deadline. The pinned route defaults `onTimeout` to `hold`. Explicitly enrolling `onTimeout: 'request-signed-approval'` allows a reversible timeout to proceed to the ordinary permission question, not to grant approval. The window ID binds that policy, base, SHA, release plan and target. Neither acceptance nor timeout bypasses the signed, current release approval. Protected targets cannot advance by timeout. An ambiguous send is not confirmation; reconcile rather than resend.
