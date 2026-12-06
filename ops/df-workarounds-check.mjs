#!/usr/bin/env node
// --superseded-model MODEL and --met-trigger ID are repeatable, explicit
// operator observations. Do not infer replacement from version ordering.
// Redirect stdout to a file for df-weekly-audit.mjs --inventory FILE.
import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { fileDigest, readRegularFile } from './df-canon-check.mjs';

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = s => typeof s === 'string' && !!s.trim();
const invalid = () => { throw new Error('invalid_workaround_inventory'); };
function checked(row) {
  if (!record(row) || !text(row.id) || !/^[a-z0-9][a-z0-9_.-]*$/.test(row.id) ||
      !text(row.description) || !text(row.added_for_model) || !text(row.removal_trigger) ||
      !['active', 'candidate_for_removal', 'retired'].includes(row.status) ||
      !text(row.added_date) || !/^\d{4}-\d\d-\d\d$/.test(row.added_date) || !Number.isFinite(Date.parse(row.added_date)) ||
      new Date(row.added_date).toISOString().slice(0, 10) !== row.added_date ||
      !record(row.files) || !Object.keys(row.files).length) invalid();
  for (const [path, sha] of Object.entries(row.files)) {
    if (path.split('/').some(s => !s || ['.', '..'].includes(s) || !/^[\w.-]+$/.test(s)) ||
        typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) invalid();
  }
}

function fileEvidence(root, path, expected) {
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return `missing: ${path}`;
    if (stat.isSymbolicLink()) throw new Error('linked_workaround_path');
  }
  return fileDigest(current) === expected ? null : `changed: ${path}`;
}

export function scanWorkarounds({ root, inventory, supersededModels = [], metTriggers = [] }) {
  if (typeof root !== 'string' || !root.length) throw new Error('invalid_root');
  root = resolve(root);
  if (realpathSync(root) !== root) throw new Error('linked_root');
  if (!Array.isArray(inventory?.workarounds) || ![supersededModels, metTriggers].every(a => Array.isArray(a) && a.every(text))) invalid();
  const ids = new Set(), workarounds = [];
  for (const row of inventory.workarounds) {
    checked(row);
    if (ids.has(row.id)) invalid();
    ids.add(row.id);
    if (row.status === 'retired') continue;
    const evidence = [];
    if (supersededModels.includes(row.added_for_model)) evidence.push(`superseded model: ${row.added_for_model}`);
    if (metTriggers.includes(row.removal_trigger)) evidence.push(`met trigger: ${row.removal_trigger}`);
    if (row.status === 'candidate_for_removal') evidence.push('nominated in inventory');
    for (const path of Object.keys(row.files).sort()) {
      const reason = fileEvidence(root, path, row.files[path]);
      if (reason) evidence.push(reason);
    }
    if (evidence.length) workarounds.push({ target: row.id, replacement: evidence.join('; ') });
  }
  workarounds.sort((a, b) => a.target < b.target ? -1 : a.target > b.target ? 1 : 0);
  return { workarounds };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const string = { type: 'string' }, list = { ...string, multiple: true };
    const { values } = parseArgs({ options: { root: string, inventory: string, 'superseded-model': list, 'met-trigger': list } });
    const root = values.root ?? resolve(import.meta.dirname, '..');
    const inventory = parse(readRegularFile(values.inventory ?? join(root, 'ops/workarounds-inventory.yaml')).toString('utf8'));
    console.log(JSON.stringify(scanWorkarounds({ root, inventory, supersededModels: values['superseded-model'], metTriggers: values['met-trigger'] })));
  } catch { console.error('workarounds_check_failed'); process.exitCode = 1; }
}
