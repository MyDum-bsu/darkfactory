import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runArchiveCli } from './df-archive.mjs';
import { runDecisionsCli } from './df-decisions.mjs';

const execFileAsync = promisify(execFile);
const OPS_DIR = dirname(fileURLToPath(import.meta.url));
const ARCHIVE_CLI = join(OPS_DIR, 'df-archive.mjs');
const DECISIONS_CLI = join(OPS_DIR, 'df-decisions.mjs');

async function runCli(script, args, env = process.env) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--no-warnings', script, ...args],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

async function runJson(script, args) {
  const result = await runCli(script, args);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

async function writeJsonl(path, rows) {
  await writeFile(path, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`, 'utf8');
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('df-archive end-to-end: agy/pi ingest, idempotence, search, filters, stats, failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-archive-cli-'));
  try {
    const dbPath = join(dir, 'archive.db');
    const agyPath = join(dir, 'agy-transcript.jsonl');
    const piPath = join(dir, 'pi-transcript.jsonl');
    await writeJsonl(agyPath, [
      {
        type: 'user_message',
        content: 'настройка архива базы знаний',
        createdAt: '2025-01-01T10:00:00Z',
      },
      {
        type: 'assistant_message',
        message: { role: 'assistant', content: 'database archive ready with retention checklist' },
        createdAt: '2025-01-01T10:00:05Z',
      },
    ]);
    await writeJsonl(piPath, [
      {
        type: 'user',
        content: 'hello pi archive operator',
        time: '2025-01-02T09:00:00Z',
      },
      {
        type: 'assistant',
        message: { content: 'English archive note from pi' },
        createdAt: '2025-01-02T09:00:05Z',
      },
    ]);

    const agy = await runJson(ARCHIVE_CLI, [
      'ingest', '--db', dbPath, '--file', agyPath, '--harness', 'agy',
      '--host', 'cloud-hub', '--project', 'darkfactory', '--title', 'AGY archive session', '--json',
    ]);
    assert.match(agy.sessionId, /^agy-[a-f0-9]{24}$/);
    assert.equal(agy.insertedMessages, 2);
    assert.equal(agy.messageCount, 2);

    const reingested = await runJson(ARCHIVE_CLI, [
      'ingest', '--db', dbPath, '--file', agyPath, '--harness', 'agy',
      '--host', 'cloud-hub', '--project', 'darkfactory', '--json',
    ]);
    assert.equal(reingested.sessionId, agy.sessionId);
    assert.equal(reingested.insertedMessages, 0);
    assert.equal(reingested.messageCount, 2);

    const pi = await runJson(ARCHIVE_CLI, [
      'ingest', '--db', dbPath, '--file', piPath, '--harness', 'pi',
      '--host', 'edge-worker', '--project', 'operations', '--session-id', 'pi-session', '--json',
    ]);
    assert.equal(pi.sessionId, 'pi-session');
    assert.equal(pi.insertedMessages, 2);
    assert.equal(pi.messageCount, 2);

    const russian = await runJson(ARCHIVE_CLI, [
      'search', '--db', dbPath, '--query', 'настройка архива', '--json',
    ]);
    assert.ok(russian.length >= 1);
    assert.equal(russian[0].sessionId, agy.sessionId);
    assert.equal(russian[0].host, 'cloud-hub');
    assert.match(russian[0].snippet, /«настройка»/);

    const english = await runJson(ARCHIVE_CLI, [
      'search', '--db', dbPath, '--query', 'English archive', '--json',
    ]);
    assert.ok(english.length >= 1);
    assert.ok(english.some(row => row.sessionId === 'pi-session'));
    assert.equal(english[0].harness, 'pi');

    const hostFiltered = await runJson(ARCHIVE_CLI, [
      'search', '--db', dbPath, '--query', 'archive', '--host', 'edge-worker', '--json',
    ]);
    assert.ok(hostFiltered.length >= 1);
    assert.ok(hostFiltered.every(row => row.host === 'edge-worker'));
    assert.ok(hostFiltered.every(row => row.harness === 'pi'));

    const projectFiltered = await runJson(ARCHIVE_CLI, [
      'search', '--db', dbPath, '--query', 'archive', '--project', 'darkfactory', '--json',
    ]);
    assert.ok(projectFiltered.length >= 1);
    assert.ok(projectFiltered.every(row => row.project === 'darkfactory'));
    assert.ok(projectFiltered.every(row => row.harness === 'agy'));

    const harnessFiltered = await runJson(ARCHIVE_CLI, [
      'search', '--db', dbPath, '--query', 'archive', '--harness', 'pi', '--json',
    ]);
    assert.ok(harnessFiltered.length >= 1);
    assert.ok(harnessFiltered.every(row => row.harness === 'pi'));

    const limited = await runJson(ARCHIVE_CLI, [
      'search', '--db', dbPath, '--query', 'archive', '--limit', '1', '--json',
    ]);
    assert.equal(limited.length, 1);

    const stats = await runJson(ARCHIVE_CLI, ['stats', '--db', dbPath, '--json']);
    assert.deepEqual(stats, {
      sessions: 2,
      messages: 4,
      embeddings: 0,
      hosts: 2,
      projects: 2,
      harnesses: 2,
      schemaVersion: 1,
    });

    const directStats = await runArchiveCli(['stats', '--json'], { defaultDbPath: dbPath });
    assert.deepEqual(directStats, stats);

    const unknown = await runCli(ARCHIVE_CLI, ['unknown-command', '--json']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown command: unknown-command/);

    const missingFile = await runCli(ARCHIVE_CLI, [
      'ingest', '--db', dbPath, '--harness', 'agy', '--host', 'cloud-hub',
      '--project', 'darkfactory', '--json',
    ]);
    assert.equal(missingFile.code, 2);
    assert.match(missingFile.stderr, /ingest requires --file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function archiveFixture(t, texts) {
  const dir = await mkdtemp(join(tmpdir(), 'df-archive-embed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'archive.db');
  const file = join(dir, 'transcript.jsonl');
  await writeJsonl(file, texts.map(content => ({ type: 'user_message', content })));
  const run = (args, options) => runArchiveCli(args, { defaultDbPath: dbPath, ...options });
  await run(['ingest', '--file', file, '--harness', 'agy', '--host', 'test', '--project', 'archive']);
  return run;
}

test('df-archive embed persists one pending batch; hybrid and auto combine FTS and query vectors', async t => {
  const run = await archiveFixture(t, ['bicycle', 'pedal']);
  const embedder = t.mock.fn(async texts => texts.map(() => [0, 1]));
  const search = mode => run(['search', '--query', 'bicycle', '--mode', mode], { embedder });
  assert.equal((await search('auto'))[0].matchSource, 'fts');
  assert.equal(embedder.mock.callCount(), 0);

  const index = () => run(['embed', '--batch', '1', '--model', 'offline'], { embedder });
  assert.deepEqual(await index(), { embedded: 1, remaining: 1, model: 'offline' });
  assert.deepEqual(await index(), { embedded: 1, remaining: 0, model: 'offline' });
  assert.deepEqual(await index(), { embedded: 0, remaining: 0, model: 'offline' });
  assert.equal((await run(['stats'])).embeddings, 2);
  assert.deepEqual(embedder.mock.calls.map(call => call.arguments[0]), [['bicycle'], ['pedal']]);

  assert.deepEqual((await search('fts')).map(row => row.matchSource), ['fts']);
  assert.equal(embedder.mock.callCount(), 2);
  for (const mode of ['hybrid', 'auto']) {
    assert.deepEqual((await search(mode)).map(row => row.matchSource), ['both', 'vector']);
  }
  assert.deepEqual(embedder.mock.calls.slice(2).map(call => call.arguments[0]), [['bicycle'], ['bicycle']]);
});

test('df-archive embed skips only unconfigured best-effort runs and rejects invalid flags', async () => {
  const args = ['embed', '--db', ':memory:', '--json'];
  const skipped = await runCli(ARCHIVE_CLI, [...args, '--best-effort'], {});
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.deepEqual(JSON.parse(skipped.stdout), { embedded: 0, skipped: true, reason: 'embedder_unconfigured' });
  const failure = await runCli(ARCHIVE_CLI, args, {});
  assert.equal(failure.code, 2);
  assert.match(failure.stderr, /df_archive_embedder_unconfigured/);
  for (const batch of ['0', '129', '-1', '1.5', '2e1']) {
    await assert.rejects(runArchiveCli([...args, '--batch', batch, '--best-effort']), /--batch/);
  }
  await assert.rejects(runArchiveCli(['search', '--db', ':memory:', '--query', 'q', '--mode', 'vector']), /--mode/);
});

test('df-archive translates AI Studio batches and Vertex predict calls without live HTTP', async t => {
  const texts = Array.from({ length: 128 }, (_, i) => `document ${i}`);
  const run = await archiveFixture(t, texts);
  const originalEnv = process.env;
  process.env = { ...originalEnv, GEMINI_API_KEY: 'test-key', DF_VERTEX_PROJECT: 'project',
    DF_VERTEX_LOCATION: 'us-central1', DF_VERTEX_ACCESS_TOKEN: 'test-token' };
  t.after(() => { process.env = originalEnv; });
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'POST');
    const { requests } = JSON.parse(options.body);
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/test-model:batchEmbedContents');
    assert.equal(options.headers['x-goog-api-key'], 'test-key');
    for (const request of requests) {
      assert.equal(request.model, 'models/test-model');
      assert.equal(request.taskType, 'RETRIEVAL_DOCUMENT');
    }
    return Response.json({ embeddings: requests.map(() => ({ values: [1, 2] })) });
  });
  assert.equal((await run(['embed', '--batch', '128', '--model', 'test-model'])).embedded, 128);
  const batches = fetchMock.mock.calls.map(call => JSON.parse(call.arguments[1].body).requests);
  assert.deepEqual(batches.map(batch => batch.length), [100, 28]);
  assert.deepEqual(batches.flat().map(request => request.content.parts[0].text), texts);

  delete process.env.GEMINI_API_KEY;
  const vertex = await archiveFixture(t, ['first', 'second']);
  const instances = [];
  fetchMock.mock.mockImplementation(async (url, options) => {
    assert.equal(url, 'https://us-central1-aiplatform.googleapis.com/v1/projects/project/locations/us-central1/publishers/google/models/gemini-embedding-001:predict');
    assert.equal(options.headers.authorization, 'Bearer test-token');
    const body = JSON.parse(options.body);
    assert.equal(body.instances.length, 1);
    instances.push(body.instances[0]);
    return Response.json({ predictions: [{ embeddings: { values: [1, 2] } }] });
  });
  assert.equal((await vertex(['embed'])).embedded, 2);
  assert.equal((await vertex(['search', '--query', 'unrelated', '--mode', 'hybrid']))[0].matchSource, 'vector');
  assert.deepEqual(instances, [
    { content: 'first', task_type: 'RETRIEVAL_DOCUMENT' },
    { content: 'second', task_type: 'RETRIEVAL_DOCUMENT' },
    { content: 'unrelated', task_type: 'RETRIEVAL_QUERY' },
  ]);
  const unavailable = await archiveFixture(t, ['pending']);
  fetchMock.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(unavailable(['embed', '--best-effort']), /HTTP 503/);
  assert.equal((await unavailable(['stats'])).embeddings, 0);
});

test('df-decisions end-to-end: approval gate, deterministic export, reject workflow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-decisions-cli-'));
  try {
    const dbPath = join(dir, 'ledger.db');
    const proposal = await runJson(DECISIONS_CLI, [
      'propose', '--db', dbPath, '--scope', 'global', '--topic', 'release gate',
      '--decision', 'Release only after explicit owner approval',
      '--rationale', 'Owner approval is the release invariant',
      '--applicability', 'all releases', '--by', 'cto', '--json',
    ]);
    assert.equal(proposal.status, 'pending');
    assert.equal(proposal.proposed_by, 'cto');
    assert.ok(proposal.proposal_id);

    const beforeApproval = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--json',
    ]);
    assert.deepEqual(beforeApproval, []);

    const missingBy = await runCli(DECISIONS_CLI, [
      'approve', '--db', dbPath, '--id', proposal.proposal_id, '--json',
    ]);
    assert.equal(missingBy.code, 2);
    assert.match(missingBy.stderr, /approve requires --by/);

    const active = await runJson(DECISIONS_CLI, [
      'approve', '--db', dbPath, '--id', proposal.proposal_id, '--by', 'owner', '--json',
    ]);
    assert.equal(active.status, 'active');
    assert.equal(active.approved_by, 'owner');
    assert.equal(active.decision, 'Release only after explicit owner approval');

    const afterApproval = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--json',
    ]);
    assert.equal(afterApproval.length, 1);
    assert.equal(afterApproval[0].id, active.id);
    assert.equal(afterApproval[0].topic, 'release gate');

    const keyword = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--q', 'OWNER APPROVAL', '--json',
    ]);
    assert.equal(keyword.length, 1);
    assert.equal(keyword[0].id, active.id);

    const exported = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--json',
    ]);
    assert.equal(exported.digest, sha256(exported.markdown));
    assert.match(exported.digest, /^[a-f0-9]{64}$/);
    assert.match(exported.markdown, /^# Owner Decision Ledger\n/);
    assert.match(exported.markdown, /Release only after explicit owner approval/);
    assert.equal(exported.truncated, false);
    assert.equal(exported.total, 1);

    const markdownPath = join(dir, 'owner-decisions.md');
    const written = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--out', markdownPath, '--json',
    ]);
    assert.equal(written.digest, exported.digest);
    assert.equal(written.markdown, exported.markdown);
    assert.equal(written.outPath, markdownPath);
    assert.equal(await readFile(markdownPath, 'utf8'), exported.markdown);

    const directRows = await runDecisionsCli(['query', '--json'], { defaultDbPath: dbPath });
    assert.equal(directRows.length, 1);
    assert.equal(directRows[0].id, active.id);

    const rejectedProposal = await runJson(DECISIONS_CLI, [
      'propose', '--db', dbPath, '--scope', 'global', '--topic', 'temporary exception',
      '--decision', 'Allow an unreviewed release', '--by', 'cto', '--json',
    ]);
    const rejected = await runJson(DECISIONS_CLI, [
      'reject', '--db', dbPath, '--id', rejectedProposal.proposal_id,
      '--by', 'owner', '--reason', 'violates the owner gate', '--json',
    ]);
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.rejected_by, 'owner');
    assert.equal(rejected.rejection_reason, 'violates the owner gate');

    const approveRejected = await runCli(DECISIONS_CLI, [
      'approve', '--db', dbPath, '--id', rejectedProposal.proposal_id, '--by', 'owner', '--json',
    ]);
    assert.equal(approveRejected.code, 2);
    assert.match(approveRejected.stderr, /unified_ledger_proposal_not_pending/);

    const finalRows = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--json',
    ]);
    assert.equal(finalRows.length, 1);
    assert.equal(finalRows[0].id, active.id);

    const replacementProposal = await runJson(DECISIONS_CLI, [
      'propose', '--db', dbPath, '--scope', 'global', '--topic', 'release gate',
      '--decision', 'Release after owner approval and a clean verification record',
      '--by', 'cto', '--json',
    ]);
    const replacement = await runJson(DECISIONS_CLI, [
      'approve', '--db', dbPath, '--id', replacementProposal.proposal_id,
      '--by', 'owner', '--supersedes', active.id, '--json',
    ]);
    assert.equal(replacement.status, 'active');
    const supersededRows = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--json',
    ]);
    assert.equal(supersededRows.length, 1);
    assert.equal(supersededRows[0].id, replacement.id);
    assert.equal(supersededRows[0].decision, 'Release after owner approval and a clean verification record');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('df-decisions: repeatable --area фильтрует query и export, --project валидируется', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-decisions-area-'));
  try {
    const dbPath = join(dir, 'ledger.db');
    const activate = async (scope, topic, decision) => {
      const proposal = await runJson(DECISIONS_CLI, [
        'propose', '--db', dbPath, '--scope', scope, '--topic', topic,
        '--decision', decision, '--by', 'cto', '--json',
      ]);
      const active = await runJson(DECISIONS_CLI, [
        'approve', '--db', dbPath, '--id', proposal.proposal_id, '--by', 'owner', '--json',
      ]);
      return active.id;
    };
    const globalId = await activate('global', 'global gate', 'Global owner gate decision');
    const backendId = await activate('area:backend', 'backend gate', 'Backend area decision');
    const frontendId = await activate('area:frontend', 'frontend gate', 'Frontend area decision');
    const projectId = await activate('project:demo', 'demo gate', 'Demo project decision');

    const ids = rows => rows.map(row => row.id).sort();
    // Без --area: только global — областные и проектные решения не видны.
    assert.deepEqual(ids(await runJson(DECISIONS_CLI, ['query', '--db', dbPath, '--json'])), [globalId]);
    // Один --area: global + выбранная область.
    const backendOnly = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--area', 'backend', '--json',
    ]);
    assert.deepEqual(ids(backendOnly), [backendId, globalId].sort());
    // Повторяемый --area накапливается: обе области плюс global.
    const bothAreas = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--area', 'backend', '--area', 'frontend', '--json',
    ]);
    assert.deepEqual(ids(bothAreas), [backendId, frontendId, globalId].sort());
    // --area и --project комбинируются.
    const projectArea = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--project', 'demo', '--area', 'backend', '--json',
    ]);
    assert.deepEqual(ids(projectArea), [backendId, globalId, projectId].sort());
    // Форма area:<name> тоже принимается без двойного префикса.
    const prefixed = await runJson(DECISIONS_CLI, [
      'query', '--db', dbPath, '--area', 'area:backend', '--json',
    ]);
    assert.deepEqual(ids(prefixed), [backendId, globalId].sort());

    // --project валидируется: мусорные значения отклоняются до чтения.
    for (const bad of ['bad project', 'UPPER space', 'a/b', 'проект', 'x;drop']) {
      const rejected = await runCli(DECISIONS_CLI, [
        'query', '--db', dbPath, '--project', bad, '--json',
      ]);
      assert.equal(rejected.code, 2, bad);
      assert.match(rejected.stderr, /--project must match/);
      const rejectedExport = await runCli(DECISIONS_CLI, [
        'export', '--db', dbPath, '--project', bad, '--json',
      ]);
      assert.equal(rejectedExport.code, 2, bad);
      assert.match(rejectedExport.stderr, /--project must match/);
    }
    for (const good of ['demo', 'A-1_b']) {
      const accepted = await runJson(DECISIONS_CLI, [
        'query', '--db', dbPath, '--project', good, '--json',
      ]);
      assert.ok(Array.isArray(accepted));
    }

    // export --area: markdown содержит выбранную область и global, но не
    // чужую область и не проектную запись; дайджест совпадает с текстом.
    const exported = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--area', 'backend', '--json',
    ]);
    assert.equal(exported.digest, sha256(exported.markdown));
    assert.match(exported.markdown, /Backend area decision/);
    assert.match(exported.markdown, /Global owner gate decision/);
    assert.doesNotMatch(exported.markdown, /Frontend area decision/);
    assert.doesNotMatch(exported.markdown, /Demo project decision/);
    assert.equal(exported.total, 2);
    // Повторяемый --area в export включает обе области.
    const exportedBoth = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--area', 'backend', '--area', 'frontend', '--json',
    ]);
    assert.match(exportedBoth.markdown, /Backend area decision/);
    assert.match(exportedBoth.markdown, /Frontend area decision/);
    assert.equal(exportedBoth.total, 3);
    // Без --area прежний контракт export сохраняется: global (+ project).
    const exportedPlain = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--project', 'demo', '--json',
    ]);
    assert.match(exportedPlain.markdown, /Global owner gate decision/);
    assert.match(exportedPlain.markdown, /Demo project decision/);
    assert.doesNotMatch(exportedPlain.markdown, /Backend area decision/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('df-decisions: pending перечисляет ожидающие предложения в обоих режимах вывода', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-decisions-pending-'));
  try {
    const dbPath = join(dir, 'ledger.db');
    // Пустая база: json — пустой массив, человеческий вывод — понятная строка.
    assert.deepEqual(await runJson(DECISIONS_CLI, ['pending', '--db', dbPath, '--json']), []);
    const emptyHuman = await runCli(DECISIONS_CLI, ['pending', '--db', dbPath]);
    assert.equal(emptyHuman.code, 0, emptyHuman.stderr);
    assert.equal(emptyHuman.stdout, 'no pending proposals\n');

    const first = await runJson(DECISIONS_CLI, [
      'propose', '--db', dbPath, '--scope', 'global', '--topic', 'first topic',
      '--decision', 'First pending decision', '--by', 'cto', '--json',
    ]);
    const second = await runJson(DECISIONS_CLI, [
      'propose', '--db', dbPath, '--scope', 'area:backend', '--topic', 'second topic',
      '--decision', 'Second pending decision', '--by', 'cto', '--json',
    ]);

    const rows = await runJson(DECISIONS_CLI, ['pending', '--db', dbPath, '--json']);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.proposal_id), [first.proposal_id, second.proposal_id]);
    assert.ok(rows.every(row => row.status === 'pending'));
    assert.equal(rows[0].topic, 'first topic');
    assert.equal(rows[1].scope, 'area:backend');
    // Утверждённые/отклонённые предложения в выдачу не попадают.
    assert.equal(rows.some(row => row.status !== 'pending'), false);

    const human = await runCli(DECISIONS_CLI, ['pending', '--db', dbPath]);
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /first topic/);
    assert.match(human.stdout, new RegExp(first.proposal_id));
    assert.match(human.stdout, /Second pending decision/);

    // Одобренное предложение исчезает из pending; approved-запись в выдачу
    // не попадает даже после появления активного решения.
    await runJson(DECISIONS_CLI, [
      'approve', '--db', dbPath, '--id', first.proposal_id, '--by', 'owner', '--json',
    ]);
    const remaining = await runJson(DECISIONS_CLI, ['pending', '--db', dbPath, '--json']);
    assert.deepEqual(remaining.map(row => row.proposal_id), [second.proposal_id]);
    // Отклонённое тоже исчезает.
    await runJson(DECISIONS_CLI, [
      'reject', '--db', dbPath, '--id', second.proposal_id, '--by', 'owner', '--json',
    ]);
    assert.deepEqual(await runJson(DECISIONS_CLI, ['pending', '--db', dbPath, '--json']), []);

    // Чужие флаги pending не принимает.
    const unknown = await runCli(DECISIONS_CLI, ['pending', '--db', dbPath, '--q', 'x']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown option --q for command pending/);

    // Прямой вызов runDecisionsCli возвращает тот же типизированный массив.
    const direct = await runDecisionsCli(['pending', '--json'], { defaultDbPath: dbPath });
    assert.deepEqual(direct, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('df-archive: вход ingest обязан быть обычным файлом не более 64 MiB', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-archive-guard-'));
  try {
    const dbPath = join(dir, 'archive.db');
    const ingestArgs = file => [
      'ingest', '--db', dbPath, '--file', file, '--harness', 'agy',
      '--host', 'cloud-hub', '--project', 'darkfactory', '--json',
    ];

    // Каталог отклоняется до чтения содержимого.
    const folder = join(dir, 'transcript-dir');
    await mkdir(folder);
    const asDir = await runCli(ARCHIVE_CLI, ingestArgs(folder));
    assert.equal(asDir.code, 2);
    assert.match(asDir.stderr, /df_archive_transcript_not_file/);

    // Файл больше 64 MiB отклоняется по lstat до чтения (разреженный
    // файл: проверка размера детерминирована и не зависит от содержимого).
    const oversized = join(dir, 'oversized.jsonl');
    await writeFile(oversized, '');
    await truncate(oversized, 64 * 1024 * 1024 + 1);
    const tooLarge = await runCli(ARCHIVE_CLI, ingestArgs(oversized));
    assert.equal(tooLarge.code, 2);
    assert.match(tooLarge.stderr, /df_archive_transcript_too_large/);

    // Симлинк на валидный транскрипт — не regular file по lstat: контракт
    // проверки входа отклоняет его до realpath.
    const realTranscript = join(dir, 'real.jsonl');
    await writeJsonl(realTranscript, [
      { type: 'user_message', content: 'guard rail session', createdAt: '2025-01-01T10:00:00Z' },
    ]);
    const link = join(dir, 'linked.jsonl');
    await symlink(realTranscript, link);
    const asLink = await runCli(ARCHIVE_CLI, ingestArgs(link));
    assert.equal(asLink.code, 2);
    assert.match(asLink.stderr, /df_archive_transcript_not_file/);

    // Граничный валидный файл по-прежнему принимается.
    const ingested = await runJson(ARCHIVE_CLI, ingestArgs(realTranscript));
    assert.equal(ingested.insertedMessages, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('df-decisions: export --area delegates to the ledger renderer — entry-boundary truncation, ids, no mid-sentence slicing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-decisions-export-ledger-'));
  try {
    const dbPath = join(dir, 'ledger.db');
    const activate = async (scope, topic, decision, rationale) => {
      const proposal = await runJson(DECISIONS_CLI, [
        'propose', '--db', dbPath, '--scope', scope, '--topic', topic,
        '--decision', decision, ...(rationale ? ['--rationale', rationale] : []),
        '--by', 'cto', '--json',
      ]);
      const active = await runJson(DECISIONS_CLI, [
        'approve', '--db', dbPath, '--id', proposal.proposal_id, '--by', 'owner', '--json',
      ]);
      return active.id;
    };

    // Small ledger: export carries the ledger-native `ids` contract — the
    // retired secondary renderer never emitted it.
    const globalId = await activate('global', 'global gate', 'Global decision text');
    const backendId = await activate('area:backend', 'backend gate', 'Backend decision text');
    const small = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--area', 'backend', '--json',
    ]);
    assert.equal(small.digest, sha256(small.markdown));
    assert.equal(small.truncated, false);
    assert.equal(small.total, 2);
    assert.deepEqual(small.ids.sort(), [globalId, backendId].sort());
    assert.match(small.markdown, /^# Owner Decision Ledger\n/);

    // Large ledger: enough long entries to exceed the 4000-char export
    // budget. Truncation must happen strictly on whole decision-entry
    // boundaries — an entry is either complete in the output or absent,
    // never sliced mid-sentence.
    const filler = 'x'.repeat(1500);
    for (let i = 0; i < 6; i += 1) {
      await activate('area:backend', `bulk topic ${i}`,
        `Bulk decision ${i} body`, `rationale ${i} ${filler}`);
    }
    const exported = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--area', 'backend', '--json',
    ]);
    assert.equal(exported.digest, sha256(exported.markdown));
    assert.equal(exported.truncated, true);
    assert.equal(exported.total, 8);
    assert.ok(exported.markdown.length <= 4000,
      `markdown length ${exported.markdown.length} must respect the export budget`);
    // Ledger-native truncation notice counts decision entries, never scope
    // sections, and the output ends with that notice — not a sliced entry.
    assert.match(exported.markdown, /_Truncated: showing \d+ of 8 decision entries\._\n$/);
    assert.equal(exported.markdown.includes('scope sections'), false);
    // ids pin exactly the entries present in the emitted markdown.
    assert.ok(Array.isArray(exported.ids));
    assert.ok(exported.ids.length < exported.total);
    for (const id of exported.ids) {
      assert.ok(exported.markdown.includes(`\`${id}\``), `id ${id} must appear in markdown`);
    }
    // Every entry that starts in the output is complete: each bullet header
    // is matched by its ID line, so no entry is cut mid-sentence.
    const entryHeaders = exported.markdown.match(/^- \*\*/gm) ?? [];
    const idLines = exported.markdown.match(/^  - ID: `/gm) ?? [];
    assert.equal(entryHeaders.length, idLines.length);
    assert.equal(idLines.length, exported.ids.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('package.json: v1.2.0 release version, test suites and operator scripts are registered', async () => {
  const pkg = JSON.parse(await readFile(join(OPS_DIR, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.2.0');
  assert.equal(pkg.scripts['fleet:smoke'], 'node ops/check-fleet.mjs');
  assert.equal(pkg.scripts.graduate, 'node ops/df-graduate.mjs');
  for (const suite of [
    'board_pipeline/pi-guard.test.mjs',
    'ops/df-models.test.mjs',
    'ops/factory-enqueue.test.mjs',
    'ops/factory-run.test.mjs',
    'board_pipeline/fs-safe.test.mjs',
    'board_pipeline/config-compiler.test.mjs',
    'ops/df-map.test.mjs',
    'ops/core-purity.test.mjs',
    'ops/docs-fresh.test.mjs',
    'ops/df-explain.test.mjs',
    'ops/df-sentinel.test.mjs',
    'board_pipeline/field-mode.test.mjs',
    'board_pipeline/baseline-cache.test.mjs',
    'board_pipeline/blast-radius.test.mjs',
    'ops/check-fleet.test.mjs',
    'ops/df-graduate.test.mjs',
    'board_pipeline/english-prompt-invariant.test.mjs',
    'board_pipeline/dispatcher.test.mjs',
    'board_pipeline/review-panel.test.mjs',
    'ops/control-room/action-gate.test.mjs',
    'specs/tla/trace-validate.test.mjs',
  ]) {
    assert.ok(pkg.scripts.test.split(/\s+/).includes(suite),
      `scripts.test must register ${suite}`);
  }
});

test('df-decisions revoke and verify-quote verify exact quotes, reject paraphrases, and fail closed after revocation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-decisions-v17-'));
  try {
    const vault = join(dir, 'vault');
    const worktree = join(dir, 'worktree');
    await mkdir(vault, { mode: 0o700 });
    await mkdir(worktree, { mode: 0o700 });
    const dbPath = join(vault, 'ledger.db');

    const decisionText = 'Keep diagnostic output in JSON lines.';
    const proposal = await runJson(DECISIONS_CLI, [
      'propose', '--db', dbPath, '--scope', 'project:demo', '--topic', 'diagnostics',
      '--decision', decisionText,
      '--rationale', JSON.stringify({
        source: 'owner-portfolio',
        portfolio_id: 'D-20',
        date: '2026-12-01',
        supersedes: null,
        sha256: sha256(decisionText),
      }),
      '--applicability', 'reversible', '--by', 'cto', '--json',
    ]);
    const active = await runJson(DECISIONS_CLI, [
      'approve', '--db', dbPath, '--id', proposal.proposal_id, '--by', 'owner', '--json',
    ]);

    const verified = await runJson(DECISIONS_CLI, [
      'verify-quote', '--db', dbPath, '--id', 'D-20', '--quote', 'JSON lines',
      '--project', 'demo', '--by', 'owner', '--json',
    ]);
    assert.equal(verified.ok, true);
    assert.equal(verified.decisionId, active.id);
    assert.equal(verified.portfolioId, 'D-20');
    assert.equal(verified.matchType, 'substring');

    const paraphrase = await runCli(DECISIONS_CLI, [
      'verify-quote', '--db', dbPath, '--id', active.id, '--quote', 'json lines',
      '--project', 'demo', '--by', 'owner', '--json',
    ]);
    assert.equal(paraphrase.code, 1);
    assert.deepEqual(JSON.parse(paraphrase.stdout), { ok: false, reason: 'quote_not_verbatim' });

    const wrongScope = await runCli(DECISIONS_CLI, [
      'verify-quote', '--db', dbPath, '--id', active.id, '--quote', decisionText,
      '--project', 'other', '--by', 'owner', '--json',
    ]);
    assert.equal(wrongScope.code, 1);
    assert.deepEqual(JSON.parse(wrongScope.stdout), { ok: false, reason: 'scope_mismatch' });

    const revoked = await runJson(DECISIONS_CLI, [
      'revoke', '--db', dbPath, '--id', active.id, '--by', 'owner',
      '--worktree', worktree, '--json',
    ]);
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.revoked_by, 'owner');

    const afterRevoke = await runCli(DECISIONS_CLI, [
      'verify-quote', '--db', dbPath, '--id', active.id, '--quote', decisionText,
      '--project', 'demo', '--by', 'owner', '--json',
    ]);
    assert.equal(afterRevoke.code, 1);
    assert.deepEqual(JSON.parse(afterRevoke.stdout), { ok: false, reason: 'decision_revoked' });

    const repeatRevoke = await runCli(DECISIONS_CLI, [
      'revoke', '--db', dbPath, '--id', active.id, '--by', 'owner',
      '--worktree', worktree, '--json',
    ]);
    assert.equal(repeatRevoke.code, 2);
    assert.match(repeatRevoke.stderr, /owner_twin_decision_not_active/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('L2 P2 regression: df-decisions export --out enforces 0600 permissions and rejects symlinked parent or target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'df-decisions-atomic-'));
  try {
    const dbPath = join(dir, 'ledger.db');
    const proposal = await runJson(DECISIONS_CLI, [
      'propose', '--db', dbPath, '--scope', 'global', '--topic', 'export hardening',
      '--decision', 'Enforce strict atomic permissions on exported markdown.', '--by', 'cto', '--json',
    ]);
    await runJson(DECISIONS_CLI, [
      'approve', '--db', dbPath, '--id', proposal.proposal_id, '--by', 'owner', '--json',
    ]);

    const realOutDir = join(dir, 'out-dir');
    await mkdir(realOutDir, { mode: 0o700 });
    const outPath = join(realOutDir, 'decisions.md');
    const okRes = await runJson(DECISIONS_CLI, [
      'export', '--db', dbPath, '--out', outPath, '--json',
    ]);
    assert.equal(okRes.outPath, outPath);
    const outStat = await stat(outPath);
    assert.equal(outStat.mode & 0o777, 0o600);

    // Symlinked parent directory must be rejected before creating temp files.
    const linkedDir = join(dir, 'linked-out-dir');
    await symlink(realOutDir, linkedDir);
    const parentSym = await runCli(DECISIONS_CLI, [
      'export', '--db', dbPath, '--out', join(linkedDir, 'escaped.md'), '--json',
    ]);
    assert.equal(parentSym.code, 2);
    await assert.rejects(stat(join(realOutDir, 'escaped.md')), { code: 'ENOENT' });

    // Existing symlink target must be rejected without modifying the linked file.
    const victim = join(realOutDir, 'victim.md');
    await writeFile(victim, 'untouched', { mode: 0o600 });
    const targetLink = join(realOutDir, 'link-target.md');
    await symlink(victim, targetLink);
    const targetSym = await runCli(DECISIONS_CLI, [
      'export', '--db', dbPath, '--out', targetLink, '--json',
    ]);
    assert.equal(targetSym.code, 2);
    assert.equal(await readFile(victim, 'utf8'), 'untouched');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
