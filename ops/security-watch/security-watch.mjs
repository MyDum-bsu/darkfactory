#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../telegram-bridge/store.mjs';
import { createSecurityAlertSink } from '../telegram-bridge/security-alerts.mjs';
import { normalizeInventory } from './inventory.mjs';
import { openSecurityAlertStore, runSecurityWatchRadar } from './pipeline.mjs';

const USAGE = `usage:
  node ops/security-watch/security-watch.mjs [--config PATH] [--inventory-json PATH] --db PATH [--telegram-db PATH --bot-id ID --owner-id ID --chat-id ID] [--thread-id ID] [--json]

Read-only fleet CVE radar. Host mutation commands in output are reversible draft text only.
`;

function fail(message) {
  const error = new Error(`security_watch_cli_invalid: ${message}`);
  error.code = 'security_watch_cli_invalid';
  throw error;
}

function integer(value, name) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) fail(`${name} must be an integer`);
  return number;
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      'inventory-json': { type: 'string' },
      db: { type: 'string' },
      'telegram-db': { type: 'string' },
      'bot-id': { type: 'string' },
      'owner-id': { type: 'string' },
      'group-chat-id': { type: 'string' },
      'chat-id': { type: 'string' },
      'thread-id': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values.db) fail('--db is required for deterministic alert deduplication');
  const inventory = values['inventory-json']
    ? normalizeInventory(JSON.parse(await readFile(values['inventory-json'], 'utf8')))
    : undefined;
  const alertStore = openSecurityAlertStore(values.db);
  let telegramStore = null;
  try {
    let alertSink;
    if (values['telegram-db']) {
      for (const required of ['bot-id', 'owner-id', 'chat-id']) {
        if (values[required] === undefined) fail(`--${required} is required with --telegram-db`);
      }
      if (!isAbsolute(values['telegram-db'])) fail('--telegram-db must be absolute');
      telegramStore = openStore(values['telegram-db'], {
        botId: values['bot-id'],
        ownerId: integer(values['owner-id'], 'owner-id'),
        groupChatId: values['group-chat-id'] === undefined ? null : integer(values['group-chat-id'], 'group-chat-id'),
      });
      alertSink = createSecurityAlertSink({
        store: telegramStore,
        chatId: integer(values['chat-id'], 'chat-id'),
        messageThreadId: integer(values['thread-id'], 'thread-id'),
      });
    } else {
      alertSink = async card => {
        console.log(card);
        return 1;
      };
    }
    const result = await runSecurityWatchRadar({
      watchlistPath: values.config,
      inventory,
      alertStore,
      alertSink,
    });
    if (values.json) {
      console.log(JSON.stringify({
        generatedAt: result.generatedAt,
        hits: result.hits.length,
        findings: result.findings.length,
        alerts: result.alerts.length,
        messages: result.messages.length,
        hintErrors: result.hintErrors,
        states: result.findings.map(row => [row.cveId, row.hostId, row.exposureState]),
      }, null, 2));
    } else if (!result.card) {
      console.log('security radar: quiet (no actionable fleet exposure)');
    } else if (values['telegram-db']) {
      console.log(`security radar: enqueued ${result.sinkDeliveries} alert message`);
    }
  } finally {
    telegramStore?.close?.();
    alertStore.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(`${error?.code ?? 'security_watch_failed'}: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
