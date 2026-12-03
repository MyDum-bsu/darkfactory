// Red-phase tests for ops/df-recall.mjs (implementation pending): weighted
// Reciprocal Rank Fusion owner recall across four local read-only layers
// (unified ledger, memory topics, project memory, session archive).
// The module is loaded through a guarded dynamic import so the red failure
// is an assertion error, never a module-not-found crash.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSessionArchive } from '../board_pipeline/session-archive.mjs';
import { openUnifiedLedger } from '../board_pipeline/unified-ledger.mjs';

const CLI = join(import.meta.dirname, 'df-recall.mjs');

// Distinctive per-layer vocabulary so hits can be attributed to their layer:
// ledger 'kfold', topics 'pronation', memory 'deadlock', archive 'telemetry'.
// Fake secret shapes are concatenated at runtime so no secret-shaped literal
// ever sits in the committed source (the tamper gate scans the diff itself).
const SECRET_SK = `sk-${'TEST1234567890abcdef'}`;
const SECRET_AIza = `AIza${'TEST1234567890abcde'}`;

async function loadRecall() {
  const mod = await import('./df-recall.mjs').catch(() => null);
  assert.ok(mod, 'df-recall module missing');
  return mod;
}

function approve(ledger, { scope, topic, decision, rationale = 'owner correction' }) {
  const proposal = ledger.proposeDecision({ scope, topic, decision, rationale, proposedBy: 'owner' });
  return ledger.approveProposal(proposal.proposal_id, { approvedBy: 'owner' });
}

function memoryDocument(projectId, pitfallText) {
  return {
    schema: 'darkfactory.project-memory.v1',
    project_id: projectId,
    updated_at: '2025-05-01T00:00:00.000Z',
    sections: {
      invariants: [],
      pitfalls: [{ id: 'pitfall-1', text: pitfallText, timestamp: '2025-05-01T00:00:00.000Z' }],
      dead_ends: [],
      conventions: [],
    },
  };
}

function ingestArchiveSession(archive, overrides = {}) {
  archive.ingestSession({
    sessionId: 'sess-recall-1',
    host: 'cloud-hub',
    harness: 'agy',
    project: 'darkfactory',
    title: 'owner telemetry review',
    startedAt: '2025-05-01T09:00:00Z',
    updatedAt: '2025-05-01T10:00:00Z',
    messages: [
      { seq: 0, role: 'user', content: 'telemetry pipeline saturation analysis notes', createdAt: '2025-05-01T09:00:01Z' },
    ],
    ...overrides,
  });
}

// Shared fixture: a temp state dir populated in all four layers. The recall
// contract resolves layer files relative to the state dir, so tests only ever
// pass { paths: { stateDir } } (or DF_RECALL_STATE_DIR to the CLI).
async function recallFixture(t, { memoryProject = 'darkfactory', secrets = false } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'df-recall-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  // Layer 1: unified ledger with a distinctive owner correction.
  const ledger = openUnifiedLedger(join(stateDir, 'unified-ledger.db'));
  approve(ledger, {
    scope: 'project:darkfactory',
    topic: 'evaluation discipline',
    decision: 'never use random kfold splitting for evaluation, always walk-forward',
  });
  ledger.close();

  // Layer 2: memory topic notes.
  await mkdir(join(stateDir, 'memory', 'topics'), { recursive: true });
  const alpha = `# Pronation mechanics\n\npronation drill for supination control${secrets ? `, key ${SECRET_SK}` : ''}\n`;
  await writeFile(join(stateDir, 'memory', 'topics', 'alpha.md'), alpha);
  await writeFile(join(stateDir, 'memory', 'topics', 'beta.md'), '# Ergonomics\n\nplain warmup routine without distinctive tokens\n');

  // Layer 3: project memory with a distinctive pitfall entry.
  const pitfall = `deadlock appears when the gate waits on its own receipt${secrets ? `, token ${SECRET_AIza}` : ''}`;
  await writeFile(join(stateDir, 'project-memory.json'), JSON.stringify(memoryDocument(memoryProject, pitfall), null, 2));

  // Layer 4: session archive with a distinctive interactive session.
  const archive = openSessionArchive(join(stateDir, 'session-archive.db'));
  ingestArchiveSession(archive);
  archive.close();

  return { stateDir };
}

function runCli(args, stateDir) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      env: { ...process.env, DF_RECALL_STATE_DIR: stateDir },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      status: error.status ?? -1,
      stdout: error.stdout?.toString() ?? '',
      stderr: error.stderr?.toString() ?? '',
    };
  }
}

const FUSION_QUERY = 'kfold pronation deadlock telemetry';

test('recall: cross-layer RRF fusion returns shaped, contiguously ranked hits', async t => {
  const mod = await loadRecall();
  const { stateDir } = await recallFixture(t);
  const hits = await mod.recall({ query: FUSION_QUERY, paths: { stateDir } });

  assert.ok(Array.isArray(hits), 'recall must resolve to an array of hits');
  assert.ok(hits.length >= 4, `expected hits across layers, got ${hits.length}`);
  const layers = new Set(hits.map(hit => hit.layer));
  for (const layer of ['ledger', 'topics', 'memory', 'archive']) {
    assert.ok(layers.has(layer), `missing hits from layer ${layer}`);
  }

  // Hit shape: { rank, layer, score, project, id, at, text }.
  assert.deepEqual(hits.map(hit => hit.rank), hits.map((unused, index) => index + 1),
    'ranks must be contiguous 1..N');
  for (const hit of hits) {
    assert.equal(typeof hit.layer, 'string');
    assert.equal(typeof hit.score, 'number');
    assert.ok(hit.score > 0, 'scores must be positive');
    assert.ok(typeof hit.id === 'string' && hit.id.length > 0, 'hit id must be a non-empty string');
    assert.ok(typeof hit.text === 'string' && hit.text.length > 0, 'hit text must be a non-empty string');
    assert.ok(Object.hasOwn(hit, 'project'), 'hit must carry a project field');
    assert.ok(Object.hasOwn(hit, 'at'), 'hit must carry an at timestamp field');
  }
  for (let index = 1; index < hits.length; index += 1) {
    assert.ok(hits[index - 1].score >= hits[index].score, 'scores must be non-increasing in rank order');
  }

  // Determinism: a repeated invocation fuses identically.
  const again = await mod.recall({ query: FUSION_QUERY, paths: { stateDir } });
  assert.deepEqual(again, hits);
});

test('topics rank active entries independently, including entries beyond one MiB', async t => {
  const { stateDir } = await recallFixture(t);
  const file = join(stateDir, 'memory', 'topics', 'large.md');
  const entries = '## mem-000000000001\n> quasar nebula retired\n- superseded_by:mem-000000000002\n' +
    '## mem-000000000002\n> quasar alone\n## mem-000000000003\n> quasar nebula current\n';
  const { recall } = await loadRecall();
  for (const prefix of ['', ' '.repeat(1024 * 1024) + '\n']) {
    await writeFile(file, prefix + entries);
    const hits = await recall({ query: 'quasar nebula', paths: { stateDir } });
    assert.match(hits[0]?.text ?? '', /quasar nebula current/);
    assert.ok(!hits.some(h => h.text.includes('retired')));
    assert.deepEqual(await recall({ query: 'retired', paths: { stateDir } }), []);
  }
});

test('project-memory records with superseded_by are not recalled', async t => {
  const { stateDir } = await recallFixture(t);
  const doc = memoryDocument('darkfactory', 'deadlock archived');
  doc.sections.pitfalls[0].superseded_by = 'current';
  await writeFile(join(stateDir, 'project-memory.json'), JSON.stringify(doc));
  const { recall } = await loadRecall();
  assert.deepEqual(await recall({ query: 'deadlock', paths: { stateDir } }), []);
});

test('recall: layer weights fuse a rank-1 ledger hit ahead of a rank-1 archive hit', async t => {
  const mod = await loadRecall();
  const { stateDir } = await recallFixture(t);
  // Each layer contributes exactly one match, so both hits are rank 1 inside
  // their layer; only the layer weights can separate them in the fusion.
  const hits = await mod.recall({ query: 'kfold telemetry', paths: { stateDir } });
  const ledgerIndex = hits.findIndex(hit => hit.layer === 'ledger');
  const archiveIndex = hits.findIndex(hit => hit.layer === 'archive');
  assert.ok(ledgerIndex !== -1, 'expected a ledger hit');
  assert.ok(archiveIndex !== -1, 'expected an archive hit');
  assert.ok(ledgerIndex < archiveIndex,
    `ledger hit (strongest weight) must fuse ahead of archive hit (weakest): ${ledgerIndex} vs ${archiveIndex}`);
});

test('recall: empty state dir resolves to empty hits without throwing', async t => {
  const mod = await loadRecall();
  const stateDir = await mkdtemp(join(tmpdir(), 'df-recall-empty-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  assert.deepEqual(await mod.recall({ query: 'anything', paths: { stateDir } }), []);
});

test('recall CLI: empty state dir exits 0 printing no matches', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'df-recall-empty-cli-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const result = runCli(['--query', 'anything'], stateDir);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.match(result.stdout, /no matches/);
});

test('recall: partial layers fail open — only topics present yields only topics hits', async t => {
  const mod = await loadRecall();
  const stateDir = await mkdtemp(join(tmpdir(), 'df-recall-partial-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await mkdir(join(stateDir, 'memory', 'topics'), { recursive: true });
  await writeFile(join(stateDir, 'memory', 'topics', 'alpha.md'), '# Pronation\n\npronation drill for supination control\n');
  const hits = await mod.recall({ query: 'pronation', paths: { stateDir } });
  assert.ok(hits.length >= 1, 'expected at least one topics hit');
  assert.ok(hits.every(hit => hit.layer === 'topics'), 'hits must come exclusively from the topics layer');
});

test('recall: project filter excludes foreign ledger scopes, archive sessions and memory docs', async t => {
  const mod = await loadRecall();
  const stateDir = await mkdtemp(join(tmpdir(), 'df-recall-filter-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  // Ledger rows in three scopes sharing the query token.
  const ledger = openUnifiedLedger(join(stateDir, 'unified-ledger.db'));
  const own = approve(ledger, { scope: 'project:darkfactory', topic: 'evaluation', decision: 'kfold splitting is forbidden here' });
  const global = approve(ledger, { scope: 'global', topic: 'evaluation', decision: 'kfold caution applies fleet-wide' });
  const foreign = approve(ledger, { scope: 'project:other-project', topic: 'evaluation', decision: 'kfold notes of another project' });
  ledger.close();

  // Archive sessions in two projects sharing the query token.
  const archive = openSessionArchive(join(stateDir, 'session-archive.db'));
  ingestArchiveSession(archive, {
    sessionId: 'sess-own', project: 'darkfactory',
    messages: [{ seq: 0, role: 'user', content: 'telemetry review for our own project', createdAt: '2025-05-01T09:00:01Z' }],
  });
  ingestArchiveSession(archive, {
    sessionId: 'sess-foreign', project: 'other-project',
    messages: [{ seq: 0, role: 'user', content: 'telemetry review for a foreign project', createdAt: '2025-05-01T09:00:01Z' }],
  });
  archive.close();

  // Memory doc pinned to a different project must contribute nothing.
  await writeFile(join(stateDir, 'project-memory.json'),
    JSON.stringify(memoryDocument('other-project', 'deadlock pitfall of a foreign project'), null, 2));

  const hits = await mod.recall({ query: 'kfold telemetry deadlock', project: 'darkfactory', paths: { stateDir } });
  assert.ok(hits.length >= 1, 'expected surviving hits under the project filter');
  const ids = new Set(hits.map(hit => hit.id));
  assert.ok(ids.has(own.id), 'own-project ledger decision must be included');
  assert.ok(ids.has(global.id), 'global-scope ledger decision must be included');
  assert.ok(!ids.has(foreign.id), 'other-project ledger decision must be excluded');
  assert.ok(!hits.some(hit => hit.project === 'other-project'), 'no hit may be tagged with the foreign project');
  assert.ok(!hits.some(hit => hit.layer === 'memory'), 'mismatched project memory must contribute nothing');
  const archiveHits = hits.filter(hit => hit.layer === 'archive');
  assert.ok(archiveHits.length >= 1, 'own archive session must survive the filter');
  assert.ok(archiveHits.every(hit => hit.project === 'darkfactory'), 'foreign archive sessions must be excluded');
});

test('recall: top caps the hit count; invalid --top is a CLI usage error', async t => {
  const mod = await loadRecall();
  const { stateDir } = await recallFixture(t);
  const hits = await mod.recall({ query: FUSION_QUERY, top: 3, paths: { stateDir } });
  assert.ok(hits.length <= 3, `expected at most 3 hits, got ${hits.length}`);
  assert.ok(hits.length >= 1, 'expected at least one hit');

  const cliHits = runCli(['--query', FUSION_QUERY, '--top', '3', '--json'], stateDir);
  assert.equal(cliHits.status, 0, `stderr: ${cliHits.stderr}`);
  assert.ok(JSON.parse(cliHits.stdout).hits.length <= 3, 'CLI --top 3 must cap hits');

  for (const bad of ['0', '-2', 'abc']) {
    const result = runCli(['--query', 'kfold', '--top', bad], stateDir);
    assert.equal(result.status, 2, `--top ${bad} must be a usage error`);
    assert.ok(result.stderr.length > 0, 'usage error must be reported on stderr');
  }
});

test('recall CLI: --json emits a parseable hits array; plain output names the layers', async t => {
  const { stateDir } = await recallFixture(t);
  const json = runCli(['--query', FUSION_QUERY, '--json'], stateDir);
  assert.equal(json.status, 0, `stderr: ${json.stderr}`);
  const parsed = JSON.parse(json.stdout);
  assert.ok(Array.isArray(parsed.hits), 'json output must carry a hits array');
  assert.ok(parsed.hits.length >= 1, 'expected hits in json output');
  for (const hit of parsed.hits) {
    assert.equal(typeof hit.rank, 'number');
    assert.equal(typeof hit.layer, 'string');
    assert.equal(typeof hit.score, 'number');
  }

  const plain = runCli(['--query', FUSION_QUERY], stateDir);
  assert.equal(plain.status, 0, `stderr: ${plain.stderr}`);
  assert.doesNotMatch(plain.stdout, /no matches/);
  // Human-readable output is per-hit lines naming the originating layer.
  assert.match(plain.stdout, /ledger/);
  assert.match(plain.stdout, /archive/);
});

test('recall: secret-shaped strings are redacted in API, plain CLI and --json output', async t => {
  const mod = await loadRecall();
  const { stateDir } = await recallFixture(t, { secrets: true });
  const query = 'pronation deadlock';

  const hits = await mod.recall({ query, paths: { stateDir } });
  assert.ok(hits.length >= 1, 'expected hits for the planted secrets fixture');
  const serialized = JSON.stringify(hits);
  assert.ok(!serialized.includes(SECRET_SK), 'api output must never contain the raw sk- secret');
  assert.ok(!serialized.includes(SECRET_AIza), 'api output must never contain the raw AIza secret');

  for (const extra of [[], ['--json']]) {
    const result = runCli(['--query', query, ...extra], stateDir);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.ok(!result.stdout.includes(SECRET_SK), 'cli output must never contain the raw sk- secret');
    assert.ok(!result.stdout.includes(SECRET_AIza), 'cli output must never contain the raw AIza secret');
    assert.ok(result.stdout.length > 0, 'redacted output must still be produced');
  }
});

test('recall: newer ledger corrections outrank older ones with equal token overlap', async t => {
  const mod = await loadRecall();
  const stateDir = await mkdtemp(join(tmpdir(), 'df-recall-order-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  // Deterministic creation times via the ledger API under mocked time.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2025-06-01T00:00:00Z') });
  const ledger = openUnifiedLedger(join(stateDir, 'unified-ledger.db'));
  const older = approve(ledger, {
    scope: 'project:darkfactory', topic: 'evaluation discipline',
    decision: 'kfold splitting rules: first correction',
  });
  t.mock.timers.tick(60_000);
  const newer = approve(ledger, {
    scope: 'project:darkfactory', topic: 'evaluation discipline',
    decision: 'kfold splitting rules: second correction',
  });
  ledger.close();
  assert.ok(newer.created_at > older.created_at, 'fixture requires distinct creation times');

  const hits = await mod.recall({ query: 'kfold', paths: { stateDir } });
  const positions = new Map(hits.map((hit, index) => [hit.id, index]));
  assert.ok(positions.has(newer.id), 'newer correction must appear in hits');
  assert.ok(positions.has(older.id), 'older correction must appear in hits');
  assert.ok(positions.get(newer.id) < positions.get(older.id),
    'newer correction must rank ahead of the older one within the ledger layer');

  // The same ordering holds through the CLI in --json mode.
  const result = runCli(['--query', 'kfold', '--json'], stateDir);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  const cliPositions = new Map(JSON.parse(result.stdout).hits.map((hit, index) => [hit.id, index]));
  assert.ok(cliPositions.get(newer.id) < cliPositions.get(older.id),
    'cli --json output must preserve newest-corrections-first ordering');
});

test('recall: punctuation-only query yields empty hits and exit 0 without crashing', async t => {
  const mod = await loadRecall();
  const { stateDir } = await recallFixture(t);
  assert.deepEqual(await mod.recall({ query: '!!!', paths: { stateDir } }), []);
  const result = runCli(['--query', '!!!'], stateDir);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
});

test('recall CLI: missing --query or an unknown option is a usage error with exit 2', async t => {
  const { stateDir } = await recallFixture(t);
  const missing = runCli([], stateDir);
  assert.equal(missing.status, 2, 'missing --query must exit 2');
  assert.match(missing.stderr, /usage/i, 'usage error must be reported on stderr');

  const unknown = runCli(['--query', 'kfold', '--bogus', 'x'], stateDir);
  assert.equal(unknown.status, 2, 'unknown option must exit 2');
  assert.match(unknown.stderr, /usage/i, 'usage error must be reported on stderr');
});

test('recall: runRecallCli programmatic wrapper mirrors the CLI contract', async t => {
  const mod = await loadRecall();
  const { stateDir } = await recallFixture(t);
  assert.equal(typeof mod.runRecallCli, 'function', 'runRecallCli export missing');
  let out = '';
  let err = '';
  const code = await mod.runRecallCli(['--query', 'kfold', '--json'], {
    env: { DF_RECALL_STATE_DIR: stateDir },
    stdout: text => { out += text; },
    stderr: text => { err += text; },
  });
  assert.equal(code, 0, `stderr: ${err}`);
  const parsed = JSON.parse(out);
  assert.ok(Array.isArray(parsed.hits) && parsed.hits.length >= 1, 'wrapper must emit the same json hits payload');
});
