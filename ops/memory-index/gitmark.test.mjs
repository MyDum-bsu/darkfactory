import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const GITMARK = new URL('./gitmark.py', import.meta.url).pathname;

const run = (args, opts = {}) => exec('python3', [GITMARK, ...args], opts)
  .then(r => ({ code: 0, stdout: r.stdout }))
  .catch(e => ({ code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }));

const put = async (root, rel, text) => {
  const p = join(root, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, text);
};

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-')));
  await put(root, 'memory/decisions.md',
    '# Owner Decisions\n\nOwner approved the controller design in phase review.\n');
  await put(root, 'memory/notes.md',
    '# Notes\n\nВеха V2-3 добавляет шину событий и пульт управления.\n');
  await put(root, 'ops/log.jsonl',
    '{"task":1,"phase":"done","model":"swe-2"}\n{"task":2,"phase":"hold"}\n');
  return root;
}

test('index creates .gitmark/index.db and indexes md+jsonl', async () => {
  const root = await fixture();
  const r = await run(['index', root, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const payload = JSON.parse(r.stdout);
  assert.ok(payload.indexed_chunks >= 3);
  assert.ok(payload.db.endsWith('.gitmark/index.db'));
});

test('search finds RU and EN content', async () => {
  const root = await fixture();
  await run(['index', root]);
  const ru = await run(['search', root, 'веха событий', '--json']);
  assert.equal(ru.code, 0);
  const ruHits = JSON.parse(ru.stdout).results;
  assert.equal(ruHits[0].path, 'memory/notes.md');
  const en = await run(['search', root, 'controller design', '--json']);
  assert.equal(JSON.parse(en.stdout).results[0].path, 'memory/decisions.md');
  const jl = await run(['search', root, 'phase hold', '--json']);
  assert.equal(JSON.parse(jl.stdout).results[0].path, 'ops/log.jsonl');
});

test('search on missing index returns code 2', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-empty-')));
  const r = await run(['search', root, 'x', '--json']);
  assert.equal(r.code, 2);
});

test('lint reports broken link, missing h1, empty file, dup heading', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-lint-')));
  await put(root, 'a.md', '# A\n\nsee [ghost](ghost.md)\n');
  await put(root, 'b.md', 'no heading here\n');
  await put(root, 'c.md', '');
  await put(root, 'd.md', '# D\n\n## Same\n\n## Same\n');
  const r = await run(['lint', root, '--json']);
  assert.equal(r.code, 1);
  const rules = JSON.parse(r.stdout).violations.map(v => `${v.rule}:${v.path}`);
  assert.ok(rules.includes('broken_link:a.md'));
  assert.ok(rules.includes('missing_h1:b.md'));
  assert.ok(rules.includes('empty_file:c.md'));
  assert.ok(rules.includes('duplicate_heading:d.md'));
});

test('lint passes on clean docs', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-clean-')));
  await put(root, 'a.md', '# A\n\nfine [b](b.md)\n');
  await put(root, 'b.md', '# B\n');
  const r = await run(['lint', root, '--json']);
  assert.equal(r.code, 0);
});

test('lint --baseline tolerates old debt, fails on new violations', async () => {
  // git-репозиторий: старое нарушение закоммичено, новое в рабочем дереве.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-git-')));
  await exec('git', ['init', '-q'], { cwd: root });
  await exec('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit',
    '--allow-empty', '-qm', 'init'], { cwd: root });
  await put(root, 'old.md', 'no h1 heading\n');
  await exec('git', ['add', '.'], { cwd: root });
  await exec('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'old debt'],
    { cwd: root });
  // Только старый долг — ratchet пропускает.
  const ok = await run(['lint', root, '--baseline', 'HEAD', '--json']);
  assert.equal(ok.code, 0, ok.stdout);
  // Новое нарушение — 1.
  await put(root, 'new.md', 'also no h1\n');
  const bad = await run(['lint', root, '--baseline', 'HEAD', '--json']);
  assert.equal(bad.code, 1);
  const payload = JSON.parse(bad.stdout);
  assert.equal(payload.new, 1);
  assert.equal(payload.violations[0].path, 'new.md');
});

test('lint --baseline fails closed (2) on git error', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-nogit-')));
  await put(root, 'a.md', '# A\n');
  const r = await run(['lint', root, '--baseline', 'HEAD', '--json'],
    { env: { ...process.env, GITMARK_NO_GIT: '1' } });
  assert.equal(r.code, 2);
});

test('secrets detects key patterns, clean tree exits 0', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-sec-')));
  await put(root, 'ok.md', '# A\n\nnothing here\n');
  const clean = await run(['secrets', root, '--json']);
  assert.equal(clean.code, 0);
  const ghp = 'ghp' + '_' + 'abcdefghijklmnopqrstuvwxyz' + '012345';
  await put(root, 'leak.md', `# A\n\n${ghp}\n`);
  const r = await run(['secrets', root, '--json']);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).secrets[0].rule, 'ghp');
});

test('secrets detects private key and BOARD_TOKEN', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-sec2-')));
  const boardTok = 'BOARD_' + 'TOKEN' + '=' + 'secret123';
  const privKey = '-----BEGIN ' + 'PRIVATE KEY-----';
  await put(root, 'a.txt', `${boardTok}\n${privKey}\n`);
  const r = await run(['secrets', root, '--json']);
  assert.equal(r.code, 1);
  const rules = JSON.parse(r.stdout).secrets.map(s => s.rule);
  assert.ok(rules.includes('board_token'));
  assert.ok(rules.includes('private_key'));
});

test('lint --baseline starting with - fails closed (2)', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-bref-')));
  await put(root, 'a.md', '# A\n');
  // '--baseline=--all' — argparse видит значение, git отвергает ref.
  const r = await run(['lint', root, '--baseline=--all', '--json']);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).error, 'baseline_invalid');
});

test('symlink escaping root is not indexed nor read', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-link-')));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-out-')));
  await put(outside, 'secret.md', '# Out\n\nfindmeoutside\n');
  await put(root, 'ok.md', '# A\n');
  await symlink(join(outside, 'secret.md'), join(root, 'link.md'));
  const r = await run(['index', root, '--json']);
  assert.equal(r.code, 0);
  const found = await run(['search', root, 'findmeoutside', '--json']);
  assert.equal(JSON.parse(found.stdout).results.length, 0);
  const sec = await run(['secrets', root, '--json']);
  assert.equal(sec.code, 0);
});

test('ontoship OKF frontmatter: query, health, stale_doc, broken_code_link, toc, attrs, and HTML map', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-okf-')));
  await put(root, 'AGENTS.md', '# Agents Entry\n');
  await put(root, 'src/billing.mjs', 'export const ok = true;\n');
  await put(root, 'docs/README.md', '# Docs\n\n<!-- gitmark:toc -->\n<!-- /gitmark:toc -->\n');
  await put(root, 'docs/billing.md', [
    '---',
    'node_type: decision',
    'title: Billing Architecture',
    'description: "Payment invariants and retries"',
    'service: billing',
    'status: active',
    'tags: [payments, security]',
    'generated: { by: claude-code/opus-5-5, at: 2026-10-01T00:00:00Z }',
    'verified:',
    '  - { by: human:dmitry, at: 2026-10-02T00:00:00Z }',
    'stale_after: 2030-01-01',
    'links:',
    '  documents: [../src/billing.mjs]',
    '---',
    '# Billing Architecture',
    '',
    'Verified decision referencing real code.',
    '',
  ].join('\n'));
  await put(root, 'docs/stale-runbook.md', [
    '---',
    'node_type: runbook',
    'title: Old Runbook',
    'service: ops',
    'status: active',
    'stale_after: 2025-01-01',
    'links:',
    '  documents: [../src/missing.mjs]',
    '---',
    '# Old Runbook',
    '',
    'Stale doc pointing to deleted code.',
    '',
  ].join('\n'));

  // 1. query structured OKF filters
  const qHuman = await run(['query', root, 'trust=human', 'type=decision', '--json']);
  assert.equal(qHuman.code, 0);
  assert.equal(JSON.parse(qHuman.stdout).total, 1);
  assert.equal(JSON.parse(qHuman.stdout).results[0].path, 'docs/billing.md');

  const qStale = await run(['query', root, 'stale=true', '--json']);
  assert.equal(qStale.code, 0);
  assert.equal(JSON.parse(qStale.stdout).total, 1);
  assert.equal(JSON.parse(qStale.stdout).results[0].path, 'docs/stale-runbook.md');

  // 2. lint catches stale_doc + broken_code_link
  const l = await run(['lint', root, '--ontology', '--json']);
  assert.equal(l.code, 1);
  const rules = JSON.parse(l.stdout).violations.map(v => `${v.rule}:${v.path}`);
  assert.ok(rules.includes('stale_doc:docs/stale-runbook.md'));
  assert.ok(rules.includes('broken_code_link:docs/stale-runbook.md'));

  // 3. health scorecard
  const h = await run(['health', root, '--json']);
  assert.equal(h.code, 0);
  const hp = JSON.parse(h.stdout);
  assert.equal(hp.trust_tiers.human, 1);
  assert.equal(hp.stale_count, 1);
  assert.equal(hp.broken_code_links_count, 1);

  // 4. toc --write updates README marker
  const tocRes = await run(['toc', root, '--write', '--json']);
  assert.equal(tocRes.code, 0);
  assert.deepEqual(JSON.parse(tocRes.stdout).changed, ['docs/README.md']);

  // 5. attrs --write adds merge=union
  const attrsRes = await run(['attrs', root, '--write', '--json']);
  assert.equal(attrsRes.code, 0);
  assert.equal(JSON.parse(attrsRes.stdout).present, true);

  // 6. map generates self-contained offline HTML (0 external CDN links)
  const outHtml = join(root, '.gitmark', 'map.html');
  const mapRes = await run(['map', root, '-o', outHtml, '--json']);
  assert.equal(mapRes.code, 0);
  assert.ok(JSON.parse(mapRes.stdout).nodes >= 4);
  const { readFile } = await import('node:fs/promises');
  const htmlText = await readFile(outHtml, 'utf8');
  assert.match(htmlText, /Billing Architecture/);
  assert.doesNotMatch(htmlText, /https?:\/\/cdn/i);
});
