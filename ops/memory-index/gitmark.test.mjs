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

test('gitmark P0/P1/P2: symlink write confinement, block-form typed links, boolean count-by, and safe HTML script JSON', async () => {
  const { symlink, readFile, access } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const put = async (dir, rel, text) => {
    const full = join(dir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text);
  };
  const outer = await mkdtemp(join(tmpdir(), 'gitmark-l2-outer-'));
  const root = join(outer, 'repo');
  const victimDir = join(outer, 'victim-dir');
  const victimFile = join(outer, 'victim.txt');
  await mkdir(root, { recursive: true });
  await mkdir(victimDir, { recursive: true });
  await writeFile(victimFile, 'DO_NOT_TOUCH\n');

  // 1. Block-form YAML typed links + dangerous HTML script title + non-stale doc
  await put(root, 'docs/block-link.md', [
    '---',
    'node_type: decision',
    'title: "Break <!-- <script>alert(1)</script> & line"',
    'service: core',
    'status: active',
    'stale_after: 2099-01-01',
    'links:',
    '  documents:',
    '    - ../src/missing-block.mjs',
    '---',
    '# Block Link Doc',
    '',
    'Body with <!-- <script>tag</script> --> text.',
    '',
  ].join('\n'));
  await put(root, 'docs/stale-doc.md', [
    '---',
    'node_type: runbook',
    'title: Stale One',
    'service: ops',
    'status: active',
    'stale_after: 2020-01-01',
    '---',
    '# Stale One',
    '',
  ].join('\n'));

  // P1 #5: block-form links.documents missing target is caught by lint --ontology
  const lintRes = await run(['lint', root, '--ontology', '--json']);
  assert.equal(lintRes.code, 1);
  const rules = JSON.parse(lintRes.stdout).violations.map(v => `${v.rule}:${v.path}`);
  assert.ok(rules.includes('broken_code_link:docs/block-link.md'));

  // P2 #6: query --count-by stale maps False -> 'false' and True -> 'true' (never '(none)')
  const cntRes = await run(['query', root, '--count-by', 'stale', '--json']);
  assert.equal(cntRes.code, 0);
  const counts = JSON.parse(cntRes.stdout).counts;
  assert.equal(counts.false, 1);
  assert.equal(counts.true, 1);
  assert.equal(counts['(none)'], undefined);

  // P2 #7: map escapes <, >, & inside inline <script> JSON so <!-- <script> cannot break HTML
  const safeOut = join(outer, 'safe-map.html');
  const safeMap = await run(['map', root, '-o', safeOut, '--json']);
  assert.equal(safeMap.code, 0);
  const html = await readFile(safeOut, 'utf8');
  const m = html.match(/const DATA = (\{[\s\S]*?\});\n/);
  assert.ok(m, 'DATA assignment must exist');
  assert.equal(m[1].includes('<!--'), false, 'raw HTML comment opener must be escaped');
  assert.equal(m[1].includes('<script'), false, 'raw script tag must be escaped');
  assert.equal(m[1].includes('</script'), false, 'raw closing script tag must be escaped');
  const parsed = JSON.parse(m[1]);
  assert.ok(parsed.nodes.some(n => n.title === 'Break <!-- <script>alert(1)</script> & line'));

  // P0 #1a: attrs --write refuses symlinked .gitattributes without modifying external target
  await symlink(victimFile, join(root, '.gitattributes'));
  const attrsBad = await run(['attrs', root, '--write', '--json']);
  assert.equal(attrsBad.code, 2);
  assert.match(attrsBad.stdout, /symlink_refused/);
  assert.equal(await readFile(victimFile, 'utf8'), 'DO_NOT_TOUCH\n');

  // P0 #1b: default map refuses symlinked .gitmark directory without writing outside repo
  await symlink(victimDir, join(root, '.gitmark'));
  const mapDirBad = await run(['map', root, '--json']);
  assert.equal(mapDirBad.code, 2);
  assert.match(mapDirBad.stdout, /symlink_refused/);
  await assert.rejects(() => access(join(victimDir, 'docs-map.html')));

  // P0 #1c: default map refuses symlinked .gitmark/docs-map.html leaf without touching external file
  const { unlink } = await import('node:fs/promises');
  await unlink(join(root, '.gitmark'));
  await mkdir(join(root, '.gitmark'), { recursive: true });
  await symlink(victimFile, join(root, '.gitmark', 'docs-map.html'));
  const mapLeafBad = await run(['map', root, '--json']);
  assert.equal(mapLeafBad.code, 2);
  assert.match(mapLeafBad.stdout, /symlink_refused/);
  assert.equal(await readFile(victimFile, 'utf8'), 'DO_NOT_TOUCH\n');

  // P0 #1d: toc --write never modifies an external README via symlink
  const victimReadme = join(outer, 'victim-readme.md');
  await writeFile(victimReadme, '# Victim\n\n<!-- gitmark:toc -->\nold\n<!-- /gitmark:toc -->\n');
  await symlink(victimReadme, join(root, 'docs', 'README.md'));
  await run(['toc', root, '--write', '--json']);
  assert.equal(await readFile(victimReadme, 'utf8'), '# Victim\n\n<!-- gitmark:toc -->\nold\n<!-- /gitmark:toc -->\n');
});

test('stamp inserts frontmatter into plain markdown and is idempotent', async () => {
  const { readFile } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-stamp-plain-')));
  const body = '# Plain Guide\n\nBody text.\n\n---\n\nSecond section.\n';
  await put(root, 'docs/plain.md', body);

  const first = await run(['stamp', root, 'docs/plain.md', '--verified', '2026-10-01', '--stale-after', '30d', '--json']);
  assert.equal(first.code, 0, first.stderr || first.stdout);
  const p1 = JSON.parse(first.stdout);
  assert.equal(p1.verified, '2026-10-01');
  assert.equal(p1.stale_after, '2026-10-31');
  assert.equal(p1.dry_run, false);
  assert.deepEqual(p1.changed, ['docs/plain.md']);
  assert.equal(p1.changed_count, 1);

  const stamped = await readFile(join(root, 'docs/plain.md'), 'utf8');
  assert.equal(
    stamped,
    '---\nverified: 2026-10-01\nstale_after: 2026-10-31\n---\n' + body,
  );

  // Second stamp with identical values must be a no-op
  const second = await run(['stamp', root, 'docs/plain.md', '--verified', '2026-10-01', '--stale-after', '30d', '--json']);
  assert.equal(second.code, 0, second.stderr || second.stdout);
  const p2 = JSON.parse(second.stdout);
  assert.deepEqual(p2.changed, []);
  assert.deepEqual(p2.unchanged, ['docs/plain.md']);
  assert.equal(p2.changed_count, 0);
  assert.equal(await readFile(join(root, 'docs/plain.md'), 'utf8'), stamped);
});

test('stamp updates existing frontmatter without corrupting other keys, comments, or body', async () => {
  const { readFile } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-stamp-upd-')));
  await put(root, 'AGENTS.md', '# Agents\n');
  await put(root, 'src/ok.mjs', 'export const ok = 1;\n');
  await put(root, 'docs/existing.md', [
    '---',
    '# preserve this comment',
    'node_type: guide',
    'title: "Keep Title"',
    'verified: 2025-01-01',
    'stale_after: 2025-01-31',
    'tags:',
    '  - reliability',
    'links:',
    '  documents:',
    '    - ../src/ok.mjs',
    '---',
    '# Keep Title',
    '',
    'Body with --- rule and verified: 1999-01-01 text.',
    '',
  ].join('\n'));
  await put(root, 'docs/block.md', [
    '---',
    'node_type: decision',
    'title: Block Verified',
    'verified:',
    '  - { by: human:alice, at: 2025-01-01T00:00:00Z }',
    'stale_after: 2025-02-01',
    '---',
    '# Block Verified',
    '',
    'Decision body.',
    '',
  ].join('\n'));

  const res = await run(['stamp', root, 'docs/existing.md', 'docs/block.md', '--verified', '2029-11-01', '--stale-after', '2w', '--json']);
  assert.equal(res.code, 0, res.stderr || res.stdout);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.stale_after, '2029-11-15');
  assert.deepEqual(payload.changed, ['docs/existing.md', 'docs/block.md']);

  const existingText = await readFile(join(root, 'docs/existing.md'), 'utf8');
  assert.ok(existingText.includes('# preserve this comment'));
  assert.ok(existingText.includes('node_type: guide'));
  assert.ok(existingText.includes('title: "Keep Title"'));
  assert.ok(existingText.includes('verified: 2029-11-01'));
  assert.ok(existingText.includes('stale_after: 2029-11-15'));
  assert.ok(existingText.includes('  - ../src/ok.mjs'));
  assert.ok(existingText.includes('Body with --- rule and verified: 1999-01-01 text.'));

  const blockText = await readFile(join(root, 'docs/block.md'), 'utf8');
  assert.ok(blockText.includes('verified: 2029-11-01'));
  assert.equal(blockText.includes('human:alice'), false);
  assert.ok(blockText.includes('stale_after: 2029-11-15'));
  assert.ok(blockText.includes('Decision body.'));

  const lintRes = await run(['lint', root, '--ontology', '--json']);
  assert.equal(lintRes.code, 0, lintRes.stdout);
});

test('stamp --dry-run reports changes without mutating files', async () => {
  const { readFile } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-stamp-dry-')));
  const orig = '# Dry Run\n\nOriginal content.\n';
  await put(root, 'docs/dry.md', orig);

  const res = await run(['stamp', root, 'docs/dry.md', '--verified', '2026-10-01', '--dry-run', '--json']);
  assert.equal(res.code, 0, res.stderr || res.stdout);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.dry_run, true);
  assert.equal(payload.stale_after, '2026-10-31');
  assert.deepEqual(payload.changed, ['docs/dry.md']);
  assert.equal(await readFile(join(root, 'docs/dry.md'), 'utf8'), orig);
});

test('stamp rejects invalid dates, durations, symlinks, outside-root paths, and missing files with exit code 2', async () => {
  const { readFile } = await import('node:fs/promises');
  const outer = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-stamp-sec-')));
  const root = join(outer, 'repo');
  const victim = join(outer, 'victim.md');
  const victimDir = join(outer, 'victim-dir');
  await mkdir(root, { recursive: true });
  await mkdir(victimDir, { recursive: true });
  await writeFile(victim, '# Victim\n');
  await writeFile(join(victimDir, 'inside.md'), '# Victim Dir\n');
  await put(root, 'docs/good.md', '# Good\n');
  await symlink(victim, join(root, 'docs/link.md'));
  await symlink(victimDir, join(root, 'linkdir'));

  // Invalid dates
  for (const badDate of ['2026-02-30', '2026-13-01', 'not-a-date', '2026-1-1']) {
    const r = await run(['stamp', root, 'docs/good.md', '--verified', badDate, '--json']);
    assert.equal(r.code, 2, `expected exit 2 for bad date ${badDate}`);
  }

  // Missing --verified
  const missingVer = await run(['stamp', root, 'docs/good.md', '--json']);
  assert.equal(missingVer.code, 2);

  // Invalid durations
  for (const badDur of ['0d', '-5d', '30x', '30', 'abc', '2026-02-30']) {
    const r = await run(['stamp', root, 'docs/good.md', '--verified', '2026-10-01', '--stale-after', badDur, '--json']);
    assert.equal(r.code, 2, `expected exit 2 for bad duration ${badDur}`);
  }

  // Outside-root paths
  for (const badPath of ['../victim.md', 'docs/../../victim.md', victim]) {
    const r = await run(['stamp', root, badPath, '--verified', '2026-10-01', '--json']);
    assert.equal(r.code, 2, `expected exit 2 for outside path ${badPath}`);
  }

  // Symlink leaf
  const linkRes = await run(['stamp', root, 'docs/link.md', '--verified', '2026-10-01', '--json']);
  assert.equal(linkRes.code, 2);
  assert.match(linkRes.stdout, /symlink_refused/);

  // Symlink parent directory
  const dirLinkRes = await run(['stamp', root, 'linkdir/inside.md', '--verified', '2026-10-01', '--json']);
  assert.equal(dirLinkRes.code, 2);
  assert.match(dirLinkRes.stdout, /symlink_refused/);

  // Missing file
  const missingFile = await run(['stamp', root, 'docs/missing.md', '--verified', '2026-10-01', '--json']);
  assert.equal(missingFile.code, 2);

  // Batch atomicity: failure on second file does not partially mutate first file
  const batchFail = await run(['stamp', root, 'docs/good.md', 'docs/link.md', '--verified', '2026-10-01', '--json']);
  assert.equal(batchFail.code, 2);
  assert.equal(await readFile(join(root, 'docs/good.md'), 'utf8'), '# Good\n');
  assert.equal(await readFile(victim, 'utf8'), '# Victim\n');
  assert.equal(await readFile(join(victimDir, 'inside.md'), 'utf8'), '# Victim Dir\n');
});

test('health exposes top-level broken_code_links, stale_docs, and okf_coverage_pct and tracks stamped docs', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-health-okf-')));
  await put(root, 'src/live.mjs', 'export const live = true;\n');
  await put(root, 'README.md', '# Root\n');
  await put(root, 'docs/plain.md', '# Plain\n');
  await put(root, 'docs/fresh.md', [
    '---',
    'node_type: guide',
    'title: Fresh Doc',
    'verified: 2026-10-01',
    'stale_after: 2030-01-01',
    'links:',
    '  documents: [../src/live.mjs]',
    '---',
    '# Fresh Doc',
    '',
  ].join('\n'));
  await put(root, 'docs/stale.md', [
    '---',
    'node_type: runbook',
    'title: Stale Doc',
    'stale_after: 2020-01-01',
    'links:',
    '  documents: [../src/deleted.mjs]',
    '---',
    '# Stale Doc',
    '',
  ].join('\n'));

  const h1 = await run(['health', root, '--json']);
  assert.equal(h1.code, 0, h1.stderr);
  const p1 = JSON.parse(h1.stdout);
  assert.equal(p1.total_docs, 4);
  assert.equal(p1.stale_count, 1);
  assert.deepEqual(p1.stale_docs, ['docs/stale.md']);
  assert.equal(p1.broken_code_links_count, 1);
  assert.deepEqual(p1.broken_code_links, [{ path: 'docs/stale.md', target: '../src/deleted.mjs' }]);
  assert.equal(p1.okf_coverage_pct, 50.0);
  assert.equal(p1.trust_tiers.machine, 1);

  // Stamp docs/plain.md and confirm okf_coverage_pct increases from 50.0 to 75.0
  const st = await run(['stamp', root, 'docs/plain.md', '--verified', '2029-12-01', '--stale-after', '30d', '--json']);
  assert.equal(st.code, 0, st.stderr || st.stdout);

  const h2 = await run(['health', root, '--json']);
  assert.equal(h2.code, 0, h2.stderr);
  const p2 = JSON.parse(h2.stdout);
  assert.equal(p2.okf_coverage_pct, 75.0);
  assert.equal(p2.trust_tiers.machine, 2);
});

test('L2 P0 #1: map refuses .. traversal and intermediate symlinks inside and outside root', async () => {
  const { access } = await import('node:fs/promises');
  const outer = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-map-sec-')));
  const kb = join(outer, 'kb');
  const target = join(outer, 'target');
  await mkdir(kb, { recursive: true });
  await mkdir(target, { recursive: true });
  await put(kb, 'a.md', '# A\n');

  // 1a. Symlink + .. traversal inside root must fail closed with unsafe_path
  await symlink(target, join(kb, 'link'));
  const travOut = `${kb}/link/../escape/map.html`;
  const rTrav = await run(['map', kb, '-o', travOut, '--json']);
  assert.equal(rTrav.code, 2);
  assert.match(rTrav.stdout, /unsafe_path/);
  await assert.rejects(() => access(join(kb, 'escape')));
  await assert.rejects(() => access(join(target, 'escape')));

  // 1b. Outside-root absolute path with intermediate symlink must fail closed without creating subdirs
  await symlink(target, join(outer, 'out_link'));
  const absLinkOut = join(outer, 'out_link', 'sub', 'map.html');
  const rAbsLink = await run(['map', kb, '-o', absLinkOut, '--json']);
  assert.equal(rAbsLink.code, 2);
  assert.match(rAbsLink.stdout, /symlink_refused/);
  await assert.rejects(() => access(join(target, 'sub')));

  // 1c. Outside-root relative path with intermediate symlink must fail closed
  const rRelLink = await run(['map', kb, '-o', 'out_link/relsub/map.html', '--json'], { cwd: outer });
  assert.equal(rRelLink.code, 2);
  assert.match(rRelLink.stdout, /symlink_refused/);
  await assert.rejects(() => access(join(target, 'relsub')));

  // 1d. Relative path with .. traversal must fail closed
  const rRelTrav = await run(['map', kb, '-o', '../escape/map.html', '--json'], { cwd: kb });
  assert.equal(rRelTrav.code, 2);
  assert.match(rRelTrav.stdout, /unsafe_path/);
});

test('L2 P1 #5: stamp cleanly replaces zero-indented and blank-line YAML verified sequences', async () => {
  const { readFile } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-stamp-yaml-')));

  await put(root, 'docs/zero-indent.md', [
    '---',
    'verified:',
    '- {by: human:dmitry, at: 2026-01-01}',
    'status: active',
    '---',
    '# Zero Indent',
    '',
  ].join('\n'));

  await put(root, 'docs/blank-in-seq.md', [
    '---',
    'verified:',
    '  - {by: human:dmitry, at: 2026-01-01}',
    '',
    '  - {by: agent:bot, at: 2026-01-02}',
    '',
    'status: active',
    '---',
    '# Blank In Seq',
    '',
  ].join('\n'));

  const res = await run([
    'stamp', root, 'docs/zero-indent.md', 'docs/blank-in-seq.md',
    '--verified', '2026-12-07', '--stale-after', '30d', '--json',
  ]);
  assert.equal(res.code, 0, res.stderr || res.stdout);

  const zeroText = await readFile(join(root, 'docs/zero-indent.md'), 'utf8');
  assert.equal(
    zeroText,
    [
      '---',
      'verified: 2026-12-07',
      'status: active',
      'stale_after: 2027-01-06',
      '---',
      '# Zero Indent',
      '',
    ].join('\n'),
  );

  const blankText = await readFile(join(root, 'docs/blank-in-seq.md'), 'utf8');
  assert.equal(
    blankText,
    [
      '---',
      'verified: 2026-12-07',
      '',
      'status: active',
      'stale_after: 2027-01-06',
      '---',
      '# Blank In Seq',
      '',
    ].join('\n'),
  );
  assert.equal(blankText.includes('agent:bot'), false);
  assert.equal(blankText.includes('human:dmitry'), false);
});

test('L2 P1 #6: gitmark fails closed (exit 2) on non-existent, file, or empty root', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-badroot-')));
  const filePath = join(dir, 'not-a-dir.txt');
  await writeFile(filePath, 'hello\n');

  const rMissing = await run(['health', join(dir, 'does-not-exist'), '--json']);
  assert.equal(rMissing.code, 2);
  assert.match(rMissing.stdout, /root_not_directory/);

  const rFile = await run(['health', filePath, '--json']);
  assert.equal(rFile.code, 2);
  assert.match(rFile.stdout, /root_not_directory/);

  const rEmpty = await run(['health', '', '--json']);
  assert.equal(rEmpty.code, 2);
  assert.match(rEmpty.stdout, /invalid_root/);
});

test('L2 P2 #10: frontmatter comments, quoted #, block verified by:, and query --count-by generated.by', async () => {
  const { readFile } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitmark-fm-edge-')));
  await put(root, 'ops/a.py', 'print(1)\n');
  await put(root, 'docs/edge.md', [
    '---',
    'node_type: decision',
    'title: Edge Case',
    'description: "Fixes #123"',
    'status: active',
    'generated:',
    '  by: claude-code/opus-5-5 # trailing comment',
    'verified:',
    '  - by: human:dmitry',
    'links:',
    '  documents: # comment',
    '    - ops/a.py # inline link comment',
    '---',
    '# Edge Case',
    '',
  ].join('\n'));

  const h = await run(['health', root, '--json']);
  assert.equal(h.code, 0, h.stderr);
  const hp = JSON.parse(h.stdout);
  assert.equal(hp.broken_code_links_count, 0);
  assert.equal(hp.trust_tiers.human, 1);

  const qHuman = await run(['query', root, 'trust=human', '--json']);
  assert.equal(qHuman.code, 0);
  assert.equal(JSON.parse(qHuman.stdout).total, 1);

  const qCount = await run(['query', root, '--count-by', 'generated.by', '--json']);
  assert.equal(qCount.code, 0);
  const counts = JSON.parse(qCount.stdout).counts;
  assert.equal(counts['claude-code/opus-5-5'], 1);
  assert.equal(counts['(none)'], undefined);

  // Verify quoted description with #123 is preserved intact in map JSON
  const mapOut = join(root, '.gitmark', 'edge-map.html');
  const mRes = await run(['map', root, '-o', mapOut, '--json']);
  assert.equal(mRes.code, 0, mRes.stdout);
  const html = await readFile(mapOut, 'utf8');
  const m = html.match(/const DATA = (\{[\s\S]*?\});\n/);
  assert.ok(m);
  const data = JSON.parse(m[1]);
  assert.equal(data.nodes[0].description, 'Fixes #123');
});
