# Darkfactory Telegram Ops

Node 22, built-in modules only. Start with the [architecture and card gallery](../../docs/TELEGRAM_OPS_OS_V2.md) and [operator runbook](../../docs/TELEGRAM_OPS_OS_V2_CUTOVER.md).

`index.mjs` selects one runtime. The dedicated forum requires version 2 and a private configuration file. It never opens the v1 outbox, handles DMs or starts a terminal. The [v1 runtime](v1/README.md) remains available for rollback. The top-level store, triage and security exports still serve existing v1 integrations.

Run the deterministic offline canary from the repository root.

```sh
node --test ops/telegram-bridge/v2-*.test.mjs
```

The tests use synthetic data, an isolated state directory and loopback HTTP servers. No Telegram credentials or service are needed.
