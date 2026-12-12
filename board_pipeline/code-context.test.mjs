import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { analyzeBlastRadius, diffTestPlan } from './blast-radius.mjs';
import { buildIntakeContext, buildCodeContextMap } from './code-context.mjs';
import { attemptWorkerPrompt } from './run-isolated.mjs';

function makeRepo(t, entries) {
  const root = mkdtempSync(join(tmpdir(), 'code-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [relPath, content] of Object.entries(entries)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

test('rejects path traversal, absolute paths, and invalid options fail-closed', t => {
  const root = makeRepo(t, { 'src/a.mjs': 'export const a = 1;\n' });
  const badPaths = [
    '../outside.js',
    'src/../../outside.js',
    'src/../a.mjs',
    '..\\outside.js',
    '/etc/passwd',
    '\\windows\\path.js',
    'C:\\secret.js',
    'src/a.mjs\0',
  ];
  for (const bad of badPaths) {
    assert.throws(
      () => buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/a.mjs', bad] }),
      err => err.code === 'code_context_path_traversal',
      `expected traversal rejection for ${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => buildCodeContextMap({ repoRoot: join(root, 'missing-root'), allowedPaths: ['../escape.js'] }),
    err => err.code === 'code_context_path_traversal',
  );
  for (const badRoot of [undefined, null, '', '   ', 123, 'bad\0root']) {
    assert.throws(
      () => buildCodeContextMap({ repoRoot: badRoot, allowedPaths: ['src/a.mjs'] }),
      err => err.code === 'code_context_root_invalid',
    );
  }
  for (const badAllowed of ['src/a.mjs', 42, {}, [123]]) {
    assert.throws(
      () => buildCodeContextMap({ repoRoot: root, allowedPaths: badAllowed }),
      err => err.code === 'code_context_allowed_paths_invalid',
    );
  }
  for (const badBound of [-1, 1.5, NaN, Infinity, '10']) {
    assert.throws(() => buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/a.mjs'], maxFiles: badBound }), RangeError);
    assert.throws(() => buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/a.mjs'], maxChars: badBound }), RangeError);
  }
});

test('skips symlink files, symlink directories, and cyclic symlinks without reading outside repoRoot', t => {
  const outside = makeRepo(t, { 'secret.mjs': 'export const TOP_SECRET_TOKEN = 1;\n' });
  const root = makeRepo(t, {
    'src/real.mjs': 'export function keepMe() { return 1; }\n',
  });
  symlinkSync(join(outside, 'secret.mjs'), join(root, 'src/ext-link.mjs'));
  symlinkSync(join(root, 'src/real.mjs'), join(root, 'src/int-link.mjs'));
  symlinkSync(outside, join(root, 'src/ext-dir'));
  symlinkSync('.', join(root, 'src/cycle'));

  const byDir = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/'] });
  assert.deepEqual(byDir.filesIncluded, ['src/real.mjs']);
  assert.equal(byDir.truncated, false);
  assert.doesNotMatch(byDir.summary, /TOP_SECRET_TOKEN|ext-link|int-link|ext-dir|cycle/);

  const directLink = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/ext-link.mjs'] });
  assert.deepEqual(directLink, { summary: '', filesIncluded: [], truncated: false });
});

test('extracts JS/MJS/CJS/TS exports and 1-hop local imports and direct importers', t => {
  const root = makeRepo(t, {
    'src/dep.ts': [
      'export interface User { id: string; }',
      'export type Role = "admin" | "guest";',
      'export enum Kind { A, B }',
      'const quoteRegex = /"|\'|`/g;',
      'export const VERSION = 1;',
      '// export const COMMENTED_OUT = 2;',
      'const s = "export function fakeFromString() {}";',
    ].join('\n'),
    'src/target.mjs': [
      "import { VERSION } from './dep';",
      "import './target.mjs';",
      "import '../../outside';",
      'export async function runTask() { return VERSION; }',
      'export default class Runner {}',
      'export { helper as publicHelper, type LocalType };',
      "export * as cjsNs from './cjs-mod';",
      '/* export function fakeBlock() {} */',
    ].join('\n'),
    'src/cjs-mod.cjs': [
      'exports.alpha = 1;',
      'module.exports.beta = 2;',
      'module.exports = { gamma, delta: 4 };',
    ].join('\n'),
    'src/caller/index.js': "import { runTask } from '../target.mjs';\nexport const start = runTask;\n",
    'src/two-hop.mjs': "import { start } from './caller';\nexport const entry = start;\n",
    'src/unrelated.mjs': 'export const ignored = true;\n',
  });

  const result = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'] });
  assert.equal(result.truncated, false);
  assert.deepEqual(result.filesIncluded, [
    'src/target.mjs',
    'src/caller/index.js',
    'src/cjs-mod.cjs',
    'src/dep.ts',
  ]);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.filesIncluded));

  const lines = result.summary.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(
    lines[0],
    '- src/target.mjs: exports=[LocalType, Runner, cjsNs, publicHelper, runTask] imports=[src/cjs-mod.cjs, src/dep.ts] importedBy=[src/caller/index.js]',
  );
  assert.equal(
    lines[1],
    '- src/caller/index.js: exports=[start] imports=[src/target.mjs] importedBy=[src/two-hop.mjs]',
  );
  assert.equal(
    lines[2],
    '- src/cjs-mod.cjs: exports=[alpha, beta, delta, gamma] imports=[] importedBy=[src/target.mjs]',
  );
  assert.equal(
    lines[3],
    '- src/dep.ts: exports=[Kind, Role, User, VERSION] imports=[] importedBy=[src/target.mjs]',
  );
  assert.doesNotMatch(result.summary, /COMMENTED_OUT|fakeFromString|fakeBlock|unrelated/);

  const repeated = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'] });
  assert.deepEqual(repeated, result);
});

test('masks JS block and line comments containing slashes after newlines or punctuation without leaking or dropping exports', t => {
  const root = makeRepo(t, {
    'src/multiline-comment.mjs': [
      'const a = 1;',
      '/* src/foo.mjs',
      ' * export function fakeFromComment() {}',
      ' */',
      'export function realFn() {}',
    ].join('\n'),
    'src/inline-comment.mjs': "const a = 1; /* see a/b: don't touch */ export const realFn = 'ok';\n",
    'src/line-comment.mjs': 'const a = 1;\n// path/to/file.mjs\nexport const afterLine = 1;\n',
  });

  const result = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/'] });
  assert.deepEqual(result.summary.split('\n'), [
    "- src/inline-comment.mjs: exports=[realFn] imports=[] importedBy=[]",
    "- src/line-comment.mjs: exports=[afterLine] imports=[] importedBy=[]",
    "- src/multiline-comment.mjs: exports=[realFn] imports=[] importedBy=[]",
  ]);
  assert.doesNotMatch(result.summary, /fakeFromComment/);
});

test('extracts Python exports and 1-hop local relative and package imports including from-imported submodules', t => {
  const root = makeRepo(t, {
    'pkg/__init__.py': 'PKG_VERSION = "1.0"\n',
    'pkg/core.py': [
      '"""',
      'def fake_docstring():',
      '    pass',
      '"""',
      '# def fake_comment(): pass',
      'from . import utils',
      'import pkg.helper as h',
      'MAX_ITEMS: int = 50',
      'DEFAULT_NAME = "demo"',
      'def _private_fn():',
      '    pass',
      'class _PrivateClass:',
      '    pass',
      'async def fetch_data(x):',
      '    return x',
      'class Engine:',
      '    def method(self):',
      '        pass',
    ].join('\n'),
    'pkg/helper.py': 'def assist():\n    pass\n',
    'pkg/utils.py': 'def clean():\n    pass\n',
    'pkg/lib/__init__.py': '',
    'pkg/lib/mod.py': 'def compute():\n    pass\n',
    'pkg/sub/use.py': 'from ..lib import (\n    mod,\n)\ndef run():\n    pass\n',
    'app.py': 'from pkg import core\ndef main():\n    pass\n',
  });

  const result = buildCodeContextMap({ repoRoot: root, allowedPaths: ['pkg/core.py'] });
  assert.equal(result.truncated, false);
  assert.deepEqual(result.filesIncluded, [
    'pkg/core.py',
    'app.py',
    'pkg/__init__.py',
    'pkg/helper.py',
    'pkg/utils.py',
  ]);
  const lines = result.summary.split('\n');
  assert.equal(
    lines[0],
    '- pkg/core.py: exports=[DEFAULT_NAME, Engine, MAX_ITEMS, fetch_data] imports=[pkg/__init__.py, pkg/helper.py, pkg/utils.py] importedBy=[app.py]',
  );
  assert.equal(
    lines[4],
    '- pkg/utils.py: exports=[clean] imports=[] importedBy=[pkg/core.py]',
  );
  assert.doesNotMatch(result.summary, /fake_docstring|fake_comment|_private_fn|_PrivateClass|method/);

  const modResult = buildCodeContextMap({ repoRoot: root, allowedPaths: ['pkg/lib/mod.py'] });
  assert.deepEqual(modResult.filesIncluded, ['pkg/lib/mod.py', 'pkg/sub/use.py']);
  assert.equal(
    modResult.summary.split('\n')[0],
    '- pkg/lib/mod.py: exports=[compute] imports=[] importedBy=[pkg/sub/use.py]',
  );
});

test('handles directory prefixes, dot root, new/non-existent paths, and empty inputs safely', t => {
  const root = makeRepo(t, {
    'src/a.mjs': 'export const a = 1;\n',
    'src/sub/b.js': 'export const b = 2;\n',
    'src2/c.mjs': 'export const c = 3;\n',
    'README.md': '# doc\n',
  });

  assert.deepEqual(buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/'] }).filesIncluded, ['src/a.mjs', 'src/sub/b.js']);
  assert.deepEqual(buildCodeContextMap({ repoRoot: root, allowedPaths: ['src'] }).filesIncluded, ['src/a.mjs', 'src/sub/b.js']);
  assert.deepEqual(buildCodeContextMap({ repoRoot: root, allowedPaths: ['.'] }).filesIncluded, ['src/a.mjs', 'src/sub/b.js', 'src2/c.mjs']);
  assert.deepEqual(buildCodeContextMap({ repoRoot: root, allowedPaths: ['./src/a.mjs'] }).filesIncluded, ['src/a.mjs']);

  for (const emptyAllowed of [undefined, null, [], ['   '], ['brand-new.mjs'], ['README.md']]) {
    assert.deepEqual(buildCodeContextMap({ repoRoot: root, allowedPaths: emptyAllowed }), {
      summary: '', filesIncluded: [], truncated: false,
    });
  }
  assert.deepEqual(buildCodeContextMap({ repoRoot: join(root, 'does-not-exist'), allowedPaths: ['src/a.mjs'] }), {
    summary: '', filesIncluded: [], truncated: false,
  });
});

test('skips binary, invalid UTF-8, oversized, and build/cache files; sanitizes non-ASCII paths and caps long symbol lists', t => {
  const manyExports = Array.from({ length: 35 }, (_, i) => `export const sym_${String(i).padStart(2, '0')} = ${i};`).join('\n');
  const exactExports = Array.from({ length: 30 }, (_, i) => `export const ex_${String(i).padStart(2, '0')} = ${i};`).join('\n');
  const maxAllowedFile = 'export const fit = 1;\n' + ' '.repeat(512 * 1024 - 22);
  const overMaxFile = 'export const big = 1;\n' + ' '.repeat(512 * 1024 - 21);
  const root = makeRepo(t, {
    'src/exact30.mjs': exactExports,
    'src/exact-size.mjs': maxAllowedFile,
    'src/good.mjs': manyExports,
    'src/nul-bin.js': Buffer.from([0x65, 0x78, 0x70, 0x00, 0x01, 0x02]),
    'src/bad-utf8.mjs': Buffer.from([0xff, 0xfe, 0x80, 0x81]),
    'src/huge.mjs': overMaxFile,
    'src/caf\u00e9.mjs': 'export const cup = 1;\n',
    'src/dir/index.mjs': "import '..';\nexport const idx = 1;\n",
    'src/dir/sub.mjs': "import '.';\nimport './';\nexport const sub = 1;\n",
    'src/index.mjs': 'export const rootIdx = 1;\n',
    'node_modules/pkg/index.js': 'export const nm = 1;\n',
    '.git/hook.js': 'export const g = 1;\n',
    'dist/out.js': 'export const d = 1;\n',
  });

  const result = buildCodeContextMap({ repoRoot: root, allowedPaths: ['.'] });
  assert.deepEqual(result.filesIncluded, [
    'src/caf\u00e9.mjs',
    'src/dir/index.mjs',
    'src/dir/sub.mjs',
    'src/exact-size.mjs',
    'src/exact30.mjs',
    'src/good.mjs',
    'src/index.mjs',
  ]);
  assert.match(result.summary, /^[\x20-\x7e\n]+$/);
  assert.match(result.summary, /- src\/caf\?\.mjs: exports=\[cup\]/);
  assert.match(result.summary, /- src\/exact-size\.mjs: exports=\[fit\]/);
  assert.match(result.summary, /- src\/exact30\.mjs: exports=\[ex_00, .*ex_29\]/);
  assert.match(result.summary, /- src\/dir\/sub\.mjs: exports=\[sub\] imports=\[src\/dir\/index\.mjs\]/);
  assert.match(result.summary, /- src\/dir\/index\.mjs: exports=\[idx\] imports=\[src\/index\.mjs\]/);
  assert.match(result.summary, /\+5\]/);
  assert.doesNotMatch(result.summary, /\+0\]|nul-bin|bad-utf8|huge|node_modules|dist/);
});

test('enforces exact maxFiles and maxChars bounds and prioritizes allowedPaths before neighbors', t => {
  const root = makeRepo(t, {
    'src/target.mjs': "import './dep1.mjs';\nimport './dep2.mjs';\nexport const t = 1;\n",
    'src/dep1.mjs': 'export const d1 = 1;\n',
    'src/dep2.mjs': 'export const d2 = 2;\n',
    'src/caller.mjs': "import './target.mjs';\nexport const c = 3;\n",
  });

  const full = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles: 4, maxChars: 4000 });
  assert.equal(full.filesIncluded.length, 4);
  assert.equal(full.truncated, false);
  assert.equal(full.filesIncluded[0], 'src/target.mjs');

  const exactChars = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles: 4, maxChars: full.summary.length });
  assert.equal(exactChars.truncated, false);
  assert.equal(exactChars.summary, full.summary);

  const oneShort = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles: 4, maxChars: full.summary.length - 1 });
  assert.equal(oneShort.truncated, true);
  assert.equal(oneShort.filesIncluded.length, 3);
  assert.ok(oneShort.summary.length <= full.summary.length - 1);

  const firstLine = full.summary.split('\n')[0];
  const exactOneLine = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles: 10, maxChars: firstLine.length });
  assert.equal(exactOneLine.truncated, true);
  assert.deepEqual(exactOneLine.filesIncluded, ['src/target.mjs']);
  assert.equal(exactOneLine.summary, firstLine);

  const tooSmall = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles: 10, maxChars: firstLine.length - 1 });
  assert.deepEqual(tooSmall, { summary: '', filesIncluded: [], truncated: true });

  const zeroFiles = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles: 0, maxChars: 4000 });
  assert.deepEqual(zeroFiles, { summary: '', filesIncluded: [], truncated: true });

  const capTwo = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles: 2, maxChars: 4000 });
  assert.equal(capTwo.truncated, true);
  assert.deepEqual(capTwo.filesIncluded, ['src/target.mjs', 'src/caller.mjs']);

  for (const maxFiles of [0, 1, 2, 3, 4, 10]) {
    for (const maxChars of [0, 10, 50, 120, 250, 500, 4000]) {
      const r = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/target.mjs'], maxFiles, maxChars });
      assert.ok(r.filesIncluded.length <= maxFiles);
      assert.ok(r.summary.length <= maxChars);
      assert.match(r.summary, /^[\x20-\x7e\n]*$/);
      for (const included of r.filesIncluded) {
        assert.ok(r.summary.includes(`- ${included}:`), `summary includes ${included}`);
      }
    }
  }
});

test('attemptWorkerPrompt forwards codeContextMap into the HC worker intake prompt', async t => {
  const root = makeRepo(t, {
    'src/math.mjs': 'export function add(a, b) { return a + b; }\n',
    'src/use.mjs': "import { add } from './math.mjs';\nexport const total = add(1, 2);\n",
  });
  const ctx = buildCodeContextMap({ repoRoot: root, allowedPaths: ['src/math.mjs'] });
  const specText = 'Keep add pure.';
  const spec_digest = createHash('sha256').update(specText).digest('hex');
  const baseArgs = {
    runtime: 'hc',
    tree: root,
    route: {},
    attempt: { task_id: '99', repo_id: 'demo', epoch: 1, attempt_id: 'att-1', specText, spec_digest },
    currentLessons: async () => [],
    activeProjectMemory: async () => undefined,
    handoffPath: '/private/submission.json',
    handoff: { task_id: '99', epoch: 1, attempt_id: 'att-1', worker_thread_id: 'thr-1', candidate_sha: '<full Git SHA>' },
    allowedPaths: ['src/math.mjs'],
    operatorBrief: 'Ignored in queue mode',
    reviewSpec: 'Review only',
  };

  const withCtx = await attemptWorkerPrompt({ ...baseArgs, codeContextMap: ctx.summary });
  assert.ok(withCtx.includes('Code context map (allowed_paths + 1-hop dependencies):\n' + ctx.summary));
  assert.doesNotMatch(withCtx, /(?=\p{Letter})\P{Script=Latin}/u);

  const withoutCtx = await attemptWorkerPrompt(baseArgs);
  assert.doesNotMatch(withoutCtx, /Code context map \(allowed_paths \+ 1-hop dependencies\):/);
});

test('intake uses one graph for literal lazy calls, CLI guards, impact and the dependency hint', t => {
  const repoRoot = makeRepo(t, {
    'src/guard.cjs': 'exports.check = () => false;',
    'src/lazy.mjs': "export const guard = new URL('./guard.cjs', import.meta.url);",
    'src/a.test.mjs': "await import( /* loader */ './lazy.mjs');",
    'src/b.test.mjs': "const text = \"import('./guard.cjs')\"; loader.import('./guard.cjs');",
    'src/c.test.mjs': "new URL('./guard.cjs', another); import('./guard.cjs' + varName);",
    '.board/job.test.mjs': "import '../src/guard.cjs';",
    '.audit-inputs/sample.test.mjs': "import '../src/guard.cjs';",
  });
  const allowedPaths = ['src/guard.cjs'];
  const { map, blastRadius } = buildIntakeContext({ repoRoot, allowedPaths });
  assert.deepEqual(map, buildCodeContextMap({ repoRoot, allowedPaths, compact: true }));
  assert.deepEqual(map.filesIncluded, allowedPaths);
  assert.match(map.summary, /importedBy=\[src\/lazy\.mjs\]/);
  assert.deepEqual(blastRadius, analyzeBlastRadius({ repoRoot, changedPaths: allowedPaths }));
  assert.deepEqual(blastRadius.affectedTests, ['src/a.test.mjs']);
  assert.equal(blastRadius.truncated, false);
});

test('partial byte and file scans force full proof even when a matching test was found', t => {
  const repoRoot = makeRepo(t, {
    'a.mts': 'export const a = 1;', 'a.test.mjs': "import './a.mts';",
    'payload.js': Buffer.from([0xff, 0xfe]), 'too-large.js': 'x'.repeat(512 * 1024 + 1),
  });
  const { map, blastRadius } = buildIntakeContext({ repoRoot, allowedPaths: ['a.mts'] });
  assert.equal(map.truncated, true);
  for (const report of [blastRadius, analyzeBlastRadius({ repoRoot, changedPaths: ['a.mts'], maxFiles: 2 })]) {
    assert.deepEqual(report.affectedTests, ['a.test.mjs']);
    assert.equal(report.truncated, true);
    assert.equal(report.riskLevel, 'high');
    assert.equal(diffTestPlan(report).suite, 'full');
  }
});
