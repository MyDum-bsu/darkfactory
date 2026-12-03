import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { scanWorkarounds } from './df-workarounds-check.mjs';

const sha = createHash('sha256').update('pin').digest('hex');
const active = { id: 'old-bridge', description: 'Bridge for the old harness', added_date: '2026-11-01',
  added_for_model: 'old', removal_trigger: 'native-bridge-verified', files: { 'bridge.js': sha }, status: 'active' };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'workarounds-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'bridge.js'), 'pin'); return root;
}
const inventory = (...workarounds) => ({ workarounds });

test('requires concrete supersession, a met trigger, nomination, or file drift; retired entries stay silent', t => {
  const root = fixture(t), rows = inventory(active, { ...active, id: 'retired', status: 'retired' });
  const scan = opts => scanWorkarounds({ root, inventory: rows, ...opts }).workarounds;
  assert.deepEqual(scan({ supersededModels: ['unrelated'] }), []);
  for (const [opts, evidence] of [[{ supersededModels: ['old'] }, /old/], [{ metTriggers: ['native-bridge-verified'] }, /native-bridge-verified/]]) {
    const items = scan(opts); assert.equal(items.length, 1); assert.equal(items[0].target, active.id); assert.match(items[0].replacement, evidence);
  }
  writeFileSync(join(root, 'bridge.js'), 'changed'); assert.match(scan()[0].replacement, /changed.*bridge.js/);
  rmSync(join(root, 'bridge.js')); assert.match(scan()[0].replacement, /missing.*bridge.js/);
  writeFileSync(join(root, 'bridge.js'), 'pin');
  const nominated = { ...active, status: 'candidate_for_removal' };
  assert.equal(scan({ inventory: inventory(nominated) }).length, 1);
});

test('rejects malformed schema, unsafe file references and repeated IDs before producing proposals', t => {
  const root = fixture(t); symlinkSync('bridge.js', join(root, 'linked'));
  for (const data of [null, {}, inventory(active, active), ...[{ files: {} }, { files: { 'bridge.js': 'bad' } },
    { files: { '../bridge.js': sha } }, { files: { linked: sha } }, { status: 'maybe' }, { description: '' },
    { added_date: '2026-02-30' }, { removal_trigger: null }].map(patch => inventory({ ...active, ...patch }))]) {
    assert.throws(() => scanWorkarounds({ root, inventory: data }));
  }
});

test('scanner stdout directly feeds weekly audit --inventory and leaves source inventory untouched', t => {
  const root = fixture(t), data = join(root, 'inventory.yaml'), out = join(root, 'candidates.json'), journal = join(root, 'journal');
  const contents = JSON.stringify(inventory(active)); writeFileSync(data, contents); writeFileSync(journal, '');
  const cli = (name, ...args) => execFileSync(process.execPath, [join(import.meta.dirname, name), ...args], { encoding: 'utf8' });
  const run = () => cli('df-workarounds-check.mjs', '--inventory', data, '--root', root, '--superseded-model', 'old');
  const result = run(); assert.equal(result, run()); writeFileSync(out, result);
  const audit = JSON.parse(cli('df-weekly-audit.mjs', '--telemetry', journal, '--inventory', out));
  assert.equal(audit.proposals.length, 1); assert.equal(audit.proposals[0].kind, 'delete_obsolete_workaround');
  assert.equal(audit.proposals[0].target, active.id); assert.equal(audit.proposals[0].status, 'draft');
  assert.equal(readFileSync(data, 'utf8'), contents);
  assert.ok(Array.isArray(JSON.parse(cli('df-workarounds-check.mjs')).workarounds));
});
