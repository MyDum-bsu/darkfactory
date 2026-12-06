import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEcosystemStore } from './store.mjs';

const sha = letter => letter.repeat(64);
const event = (overrides = {}) => ({
  schema: 'df-ecosystem-event.v1',
  trustBoundary: 'DATA_ONLY',
  executable: false,
  sourceId: 'node-releases',
  sourceType: 'github_release',
  component: 'node',
  releaseKey: 'v24.0.0',
  contentSha256: sha('a'),
  title: 'Node 24 release',
  summary: 'release data',
  data: { tag: 'v24.0.0' },
  collectedAt: '2026-01-02T03:04:05.000Z',
  ...overrides,
});

test('SQLite store atomically deduplicates repeated events by source, release key, and content hash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ecosystem-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openEcosystemStore(join(dir, 'watch.db'));
  t.after(() => store.close());

  const first = store.recordRun({ events: [event()] });
  assert.equal(first.insertedCount, 1);
  assert.equal(first.duplicateCount, 0);
  assert.equal(first.insertedEvents.length, 1);

  const repeat = store.recordRun({ events: [event()] });
  assert.equal(repeat.insertedCount, 0);
  assert.equal(repeat.duplicateCount, 1);
  assert.equal(store.listEvents().length, 1);

  const changed = store.recordRun({ events: [event({ contentSha256: sha('b'), summary: 'edited release data' })] });
  assert.equal(changed.insertedCount, 1);
  assert.equal(store.listEvents().length, 2);
  assert.deepEqual(store.listEvents().map(row => row.sourceId), ['node-releases', 'node-releases']);
});

test('concurrent writers atomically split one insert and one duplicate', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ecosystem-store-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'watch.db');
  const first = openEcosystemStore(path);
  const second = openEcosystemStore(path);
  t.after(() => { first.close(); second.close(); });
  const results = await Promise.all([
    Promise.resolve().then(() => first.recordRun({ events: [event()] })),
    Promise.resolve().then(() => second.recordRun({ events: [event()] })),
  ]);
  assert.equal(results.reduce((sum, row) => sum + row.insertedCount, 0), 1);
  assert.equal(results.reduce((sum, row) => sum + row.duplicateCount, 0), 1);
  assert.equal(first.listEvents().length, 1);
});

test('state updates and event inserts share one transaction and corrupt batches write nothing', () => {
  const store = openEcosystemStore(':memory:');
  const state = { snapshot: { version: '1.0.0', symbols: { alpha: 'x' } } };
  const good = event({ releaseKey: 'batch-good', contentSha256: sha('c') });
  const bad = event({ releaseKey: 'batch-bad', contentSha256: 'not-a-sha' });
  assert.throws(() => store.recordRun({
    events: [good, bad],
    stateUpdates: [{ sourceId: 'herdr-local-sdk', state }],
  }), /ecosystem_store_event_invalid/);
  assert.equal(store.listEvents().length, 0);
  assert.equal(store.getState('herdr-local-sdk'), null);

  const clean = store.recordRun({
    events: [good],
    stateUpdates: [{ sourceId: 'herdr-local-sdk', state }],
  });
  assert.equal(clean.insertedCount, 1);
  assert.deepEqual(store.getState('herdr-local-sdk'), state);
  store.close();
});

test('empty runs are valid no-ops and event boundaries are enforced', () => {
  const store = openEcosystemStore(':memory:');
  assert.deepEqual(store.recordRun({ events: [] }), { insertedCount: 0, duplicateCount: 0, insertedEvents: [] });
  for (const bad of [
    event({ sourceId: '' }), event({ releaseKey: '' }), event({ title: 'x'.repeat(300) }),
    event({ collectedAt: 'not-a-date' }), event({ executable: true }),
  ]) assert.throws(() => store.recordRun({ events: [bad] }), /ecosystem_store_event_invalid/);
  store.close();
});
