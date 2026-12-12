#!/usr/bin/env node
// VS-3 CLI-сводка по приватному JSONL-журналу телеметрии попыток.
// Читает файл журнала или каталог с telemetry.jsonl; печатает
// человекочитаемый отчёт (--json — машиночитаемый агрегат).
// Fail-open: недоступный файл — пустой отчёт, а не сбой.

import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { aggregateTelemetry, formatFactoryScorecard, formatTelemetryReport, readTelemetryLines, TELEMETRY_MAX_ROTATIONS } from './telemetry.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: 'boolean' },
    scorecard: { type: 'boolean' },
    task: { type: 'string' },
    since: { type: 'string' },
    open: { type: 'boolean' },
    closed: { type: 'boolean' },
  },
});

if (!positionals.length) {
  console.error('Usage: node board_pipeline/telemetry-report.mjs <telemetry.jsonl|dir>... ' +
    '[--json|--scorecard] [--task ID] [--since ISO] [--open|--closed]');
  process.exitCode = 1;
} else {
  const files = new Set();
  let unreadable = 0;
  for (const target of new Set(positionals.map(p => resolve(p)))) {
    const stats = await lstat(target).catch(() => null);
    if (!stats?.isDirectory()) { files.add(target); continue; }
    const names = new Set(await readdir(target).catch(() => []));
    let found = false;
    for (const name of ['telemetry.jsonl', 'intake.jsonl']) {
      for (let i = TELEMETRY_MAX_ROTATIONS; i >= 0; i--) {
        const file = i ? `${name}.${i}` : name;
        if (!names.has(file)) continue;
        files.add(join(target, file));
        found = true;
      }
    }
    if (!found) unreadable++;
  }
  const lines = [];
  for (const file of files) {
    try { for (const line of await readTelemetryLines(file)) lines.push(line); }
    catch { unreadable++; }
  }
  const since = typeof values.since === 'string' && values.since ? Date.parse(values.since) : null;
  const open = values.open === true ? true : values.closed === true ? false : null;
  const aggregate = aggregateTelemetry(lines, {
    task: values.task ?? null,
    since: Number.isFinite(since) ? since : null,
    open, unreadable,
  });
  if (values.json) console.log(JSON.stringify(aggregate, null, 2));
  else if (values.scorecard) console.log(formatFactoryScorecard(aggregate));
  else console.log(formatTelemetryReport(aggregate));
}
