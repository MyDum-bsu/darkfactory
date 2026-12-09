import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HOT_CORE_PATHS,
  normalizeScopePattern,
  scopesOverlap,
  touchesHotCore,
  areScopesDisjoint,
  selectDisjointBatch,
} from './scope-disjoint.mjs';

test('DEFAULT_HOT_CORE_PATHS is frozen and contains the exact core paths', () => {
  assert.equal(Object.isFrozen(DEFAULT_HOT_CORE_PATHS), true);
  assert.deepEqual(DEFAULT_HOT_CORE_PATHS, [
    'board_pipeline/controller.mjs',
    'board_pipeline/dispatcher.mjs',
    'board_pipeline/run-isolated.mjs',
    'board_pipeline/acceptance.mjs',
    'board_pipeline/merge-queue.mjs',
    'package.json',
    'package-lock.json',
  ]);
  assert.throws(() => {
    DEFAULT_HOT_CORE_PATHS.push('src/other.mjs');
  }, TypeError);
  for (const entry of DEFAULT_HOT_CORE_PATHS) {
    assert.equal(normalizeScopePattern(entry), entry);
  }
});

test('normalizeScopePattern accepts valid POSIX paths and preserves trailing slash', () => {
  assert.equal(normalizeScopePattern('src/app.mjs'), 'src/app.mjs');
  assert.equal(normalizeScopePattern('README.md'), 'README.md');
  assert.equal(normalizeScopePattern('src/web/'), 'src/web/');
  assert.equal(normalizeScopePattern('  src/web/  '), 'src/web/');
  assert.equal(normalizeScopePattern('  src/app.mjs  '), 'src/app.mjs');
  assert.equal(normalizeScopePattern('src/.gitignore'), 'src/.gitignore');
  assert.equal(normalizeScopePattern('src/..cache/item.json'), 'src/..cache/item.json');
  assert.equal(normalizeScopePattern('__proto__'), '__proto__');
  assert.equal(normalizeScopePattern('__proto__/file.mjs'), '__proto__/file.mjs');
  assert.equal(normalizeScopePattern('constructor/toString'), 'constructor/toString');
});

test('normalizeScopePattern rejects invalid, malformed, traversal, and glob inputs fail-closed', () => {
  const nonStrings = [null, undefined, 0, 42, true, false, {}, [], Symbol('p')];
  for (const value of nonStrings) {
    assert.equal(normalizeScopePattern(value), null, `non-string ${String(value)}`);
  }

  const badStrings = [
    '',
    ' ',
    '   ',
    '\u00a0',
    '/',
    '/etc/passwd',
    ' /abs/path',
    'C:',
    'C:/temp/file.js',
    'c:relative.js',
    'Z:/dir/',
    '\0',
    'src/\0file.js',
    'src/file\n.js',
    'src/file\r.js',
    '\tsrc/file.js',
    'src/file\x1f.js',
    'src/file\x7f.js',
    'src/file\x80.js',
    'src/file\u2028.js',
    'src/file\u2029.js',
    '~',
    '~/secret',
    '~root/file',
    'src/~backup',
    'src\\app.js',
    '\\src\\app.js',
    'src\\',
    '.',
    './',
    './src/app.js',
    'src/.',
    'src/./app.js',
    '..',
    '../',
    '../secret.js',
    'src/..',
    'src/../other.js',
    'src//app.js',
    'src///app.js',
    'src//',
    '*',
    'src/' + '*.js',
    'src/a?.js',
    'src/[ab].js',
    'src/a].js',
    'src/{a,b}.js',
    'src/a}.js',
  ];
  for (const raw of badStrings) {
    assert.equal(normalizeScopePattern(raw), null, `should reject ${JSON.stringify(raw)}`);
  }
});

test('scopesOverlap enforces exact, trailing-slash, segment-prefix, and sibling rules', () => {
  // Exact and disjoint
  assert.equal(scopesOverlap('src/a.mjs', 'src/a.mjs'), true);
  assert.equal(scopesOverlap('src/a.mjs', 'src/b.mjs'), false);
  assert.equal(scopesOverlap(['src/a.mjs', 'docs/guide.md'], ['lib/x.mjs', 'tests/t.mjs']), false);

  // Trailing slash prefixing
  assert.equal(scopesOverlap('src/web/', 'src/web/app.js'), true);
  assert.equal(scopesOverlap('src/web/app.js', 'src/web/'), true);
  assert.equal(scopesOverlap('src/web/', 'src/web/sub/'), true);
  assert.equal(scopesOverlap('src/web/sub/', 'src/web/'), true);
  assert.equal(scopesOverlap('src/web/', 'src/web/'), true);

  // Segment prefix without trailing slash vs sibling names
  assert.equal(scopesOverlap('src/web', 'src/web/app.js'), true);
  assert.equal(scopesOverlap('src/web/app.js', 'src/web'), true);
  assert.equal(scopesOverlap('src/web', 'src/web/'), true);
  assert.equal(scopesOverlap('src/web/', 'src/web'), true);
  assert.equal(scopesOverlap('src/web', 'src/web2'), false);
  assert.equal(scopesOverlap('src/web2', 'src/web'), false);
  assert.equal(scopesOverlap('src/web/', 'src/web2/'), false);
  assert.equal(scopesOverlap('src/web', 'src/web2/app.js'), false);
  assert.equal(scopesOverlap('src/web/', 'src/web2/app.js'), false);

  // CSV, arrays, mixed inputs, deduplication
  assert.equal(scopesOverlap(' src/a.mjs , docs/ ', ['docs/readme.md']), true);
  assert.equal(scopesOverlap('src/a.mjs, src/a.mjs', 'src/b.mjs, src/b.mjs'), false);

  // Prototype-sensitive keys behave as ordinary POSIX paths
  assert.equal(scopesOverlap('__proto__', 'constructor'), false);
  assert.equal(scopesOverlap('__proto__', '__proto__/child.mjs'), true);
  assert.equal(scopesOverlap(['toString', 'valueOf'], ['hasOwnProperty']), false);
});

test('scopesOverlap fails closed (true) on empty, missing, or invalid scopes', () => {
  const sparse = [];
  sparse[1] = 'src/a.mjs';
  const badScopes = [
    null,
    undefined,
    '',
    '   ',
    [],
    sparse,
    42,
    {},
    'src/a.mjs,',
    ',src/a.mjs',
    'src/a.mjs,,src/b.mjs',
    ['src/a.mjs', '../escape'],
    ['src/a.mjs', 'src/' + '*.mjs'],
    ['src/a.mjs', 'src/\0bad'],
    ['src/a.mjs', ''],
    ['src/a.mjs', null],
  ];
  for (const bad of badScopes) {
    assert.equal(scopesOverlap(bad, 'docs/clean.md'), true, `bad A: ${String(bad)}`);
    assert.equal(scopesOverlap('docs/clean.md', bad), true, `bad B: ${String(bad)}`);
  }
});

test('touchesHotCore detects default and custom hot-core paths and fails closed', () => {
  for (const corePath of DEFAULT_HOT_CORE_PATHS) {
    assert.equal(touchesHotCore(corePath), true, `exact ${corePath}`);
    assert.equal(touchesHotCore([corePath]), true, `array ${corePath}`);
  }
  // Directory and segment coverage
  assert.equal(touchesHotCore('board_pipeline/'), true);
  assert.equal(touchesHotCore('board_pipeline'), true);
  assert.equal(touchesHotCore('package.json/nested'), true);
  assert.equal(touchesHotCore('src/a.mjs, package.json'), true);

  // Safe non-hot-core siblings
  assert.equal(touchesHotCore('board_pipeline/scope-disjoint.mjs'), false);
  assert.equal(touchesHotCore('board_pipeline2/controller.mjs'), false);
  assert.equal(touchesHotCore('package.json.bak'), false);
  assert.equal(touchesHotCore('src/package.json'), false);

  // Custom hot-core lists
  assert.equal(touchesHotCore('src/core.mjs', ['src/core.mjs']), true);
  assert.equal(touchesHotCore('src/other.mjs', 'src/core.mjs, Cargo.toml'), false);
  assert.equal(touchesHotCore('Cargo.toml', 'src/core.mjs, Cargo.toml'), true);

  // Fail-closed on empty/invalid scope or empty/invalid hotCorePaths
  assert.equal(touchesHotCore('package.json', []), true);
  assert.equal(touchesHotCore('src/a.mjs', []), true);
  assert.equal(touchesHotCore('', ['src/core.mjs']), true);
  assert.equal(touchesHotCore(null, ['src/core.mjs']), true);
  assert.equal(touchesHotCore('', []), true);
  assert.equal(touchesHotCore(null, []), true);
  assert.equal(touchesHotCore('../package.json'), true);
  assert.equal(touchesHotCore('src/' + '*.mjs'), true);
  assert.equal(touchesHotCore('src/a.mjs', null), true);
  assert.equal(touchesHotCore('src/a.mjs', ''), true);
  assert.equal(touchesHotCore('src/a.mjs', 123), true);
  assert.equal(touchesHotCore('src/a.mjs', ['../bad']), true);
  assert.equal(touchesHotCore('src/a.mjs', ['package.json', '*']), true);
  assert.equal(touchesHotCore('src/a.mjs', undefined), false);
});

test('areScopesDisjoint requires both valid, non-empty, non-hot-core, and non-overlapping', () => {
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs'), true);
  assert.equal(areScopesDisjoint(['src/web'], ['src/web2']), true);
  assert.equal(areScopesDisjoint('src/web', 'src/web/app.js'), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/a.mjs'), false);

  // Hot-core rejection on either side
  assert.equal(areScopesDisjoint('package.json', 'src/b.mjs'), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'board_pipeline/dispatcher.mjs'), false);
  assert.equal(areScopesDisjoint('board_pipeline/', 'docs/readme.md'), false);

  // Custom hot-core override
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', { hotCorePaths: ['src/core/'] }), true);
  assert.equal(areScopesDisjoint('src/core/x.mjs', 'src/b.mjs', { hotCorePaths: ['src/core/'] }), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', {}), true);

  // Invalid inputs or options fail closed (including empty hotCorePaths)
  assert.equal(areScopesDisjoint('package.json', 'src/b.mjs', { hotCorePaths: [] }), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', { hotCorePaths: [] }), false);
  assert.equal(areScopesDisjoint('', 'src/b.mjs'), false);
  assert.equal(areScopesDisjoint('src/a.mjs', null), false);
  assert.equal(areScopesDisjoint('src/a.mjs', ['../x']), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', null), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', 'bad'), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', []), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', { hotCorePaths: null }), false);
  assert.equal(areScopesDisjoint('src/a.mjs', 'src/b.mjs', { hotCorePaths: ['../bad'] }), false);
});

test('selectDisjointBatch enforces single-writer exclusivity when maxPerRepo <= 1 or invalid', () => {
  const c1 = { id: 'c1', allowed_paths: 'src/a.mjs' };
  const c2 = { id: 'c2', allowed_paths: 'src/b.mjs' };
  const active = [{ id: 'a1', allowed_paths: 'docs/x.md' }];

  // Default maxPerRepo = 1
  assert.deepEqual(selectDisjointBatch([c1, c2]), [c1]);
  assert.deepEqual(selectDisjointBatch([c1, c2], active), []);
  assert.deepEqual(selectDisjointBatch([], []), []);

  for (const badMax of [1, 0, -1, -50, NaN, Infinity, -Infinity, 1.5, '2', null, false, {}]) {
    assert.deepEqual(selectDisjointBatch([c1, c2], [], { maxPerRepo: badMax }), [c1], `idle max=${String(badMax)}`);
    assert.deepEqual(selectDisjointBatch([c1, c2], active, { maxPerRepo: badMax }), [], `busy max=${String(badMax)}`);
  }
});

test('selectDisjointBatch handles invalid container arguments fail-closed', () => {
  const c1 = { id: 'c1', allowed_paths: 'src/a.mjs' };
  assert.deepEqual(selectDisjointBatch(null, [], { maxPerRepo: 2 }), []);
  assert.deepEqual(selectDisjointBatch('src/a.mjs', [], { maxPerRepo: 2 }), []);
  assert.deepEqual(selectDisjointBatch([c1], null, { maxPerRepo: 2 }), []);
  assert.deepEqual(selectDisjointBatch([c1], 'src/b.mjs', { maxPerRepo: 2 }), []);
  assert.deepEqual(selectDisjointBatch([c1], [], null), []);
  assert.deepEqual(selectDisjointBatch([c1], [], 'bad'), []);
  assert.deepEqual(selectDisjointBatch([c1], [], []), []);
});

test('selectDisjointBatch selects deterministic greedy disjoint batches in candidate order', () => {
  const c1 = { id: '1', allowed_paths: 'src/web/' };
  const c2 = { id: '2', allowed_paths: 'src/web/app.js' };
  const c3 = { id: '3', allowed_paths: 'src/web2/app.js' };
  const c4 = { id: '4', allowed_paths: 'docs/guide.md' };
  const c5 = { id: '5', allowed_paths: 'tests/unit.mjs' };

  assert.deepEqual(selectDisjointBatch([c1, c2, c3, c4, c5], [], { maxPerRepo: 3 }), [c1, c3, c4]);
  assert.deepEqual(selectDisjointBatch([c1, c2, c3, c4, c5], [], { maxPerRepo: 2 }), [c1, c3]);

  // Respects activeSlots count toward maxPerRepo and avoids overlap with active slots
  const active = [{ id: 'a0', allowed_paths: 'src/web2/' }];
  assert.deepEqual(selectDisjointBatch([c1, c2, c3, c4, c5], active, { maxPerRepo: 3 }), [c1, c4]);
  assert.deepEqual(selectDisjointBatch([c1, c2, c3, c4, c5], active, { maxPerRepo: 2 }), [c1]);
  assert.deepEqual(
    selectDisjointBatch([c1, c4], [active[0], { id: 'a1', allowed_paths: 'lib/a.mjs' }], { maxPerRepo: 2 }),
    [],
  );
});

test('selectDisjointBatch enforces hot-core and invalid exclusivity for active slots and candidates', () => {
  const hot = { id: 'hot', allowed_paths: 'package.json' };
  const bad = { id: 'bad', allowed_paths: '../escape' };
  const missing = { id: 'missing' };
  const a = { id: 'a', allowed_paths: 'src/a.mjs' };
  const b = { id: 'b', allowed_paths: 'src/b.mjs' };

  // Any hot-core or invalid active slot blocks all admissions
  assert.deepEqual(selectDisjointBatch([a, b], [hot], { maxPerRepo: 4 }), []);
  assert.deepEqual(selectDisjointBatch([a, b], [bad], { maxPerRepo: 4 }), []);
  assert.deepEqual(selectDisjointBatch([a, b], [missing], { maxPerRepo: 4 }), []);
  assert.deepEqual(selectDisjointBatch([a, b], [a, hot], { maxPerRepo: 4 }), []);

  // Hot-core or invalid candidate admitted ALONE only when idle and first
  assert.deepEqual(selectDisjointBatch([hot, a, b], [], { maxPerRepo: 4 }), [hot]);
  assert.deepEqual(selectDisjointBatch([bad, a, b], [], { maxPerRepo: 4 }), [bad]);
  assert.deepEqual(selectDisjointBatch([missing, a, b], [], { maxPerRepo: 4 }), [missing]);

  // Hot-core or invalid candidate skipped once another slot is selected or active
  assert.deepEqual(selectDisjointBatch([a, hot, bad, missing, b], [], { maxPerRepo: 4 }), [a, b]);
  assert.deepEqual(selectDisjointBatch([hot, bad, missing, b], [a], { maxPerRepo: 4 }), [b]);

  // Invalid or empty hotCorePaths fails closed to exclusive single-writer mode
  assert.deepEqual(selectDisjointBatch([a, b], [], { maxPerRepo: 3, hotCorePaths: null }), [a]);
  assert.deepEqual(selectDisjointBatch([a, b], [{ allowed_paths: 'docs/x.md' }], { maxPerRepo: 3, hotCorePaths: null }), []);
  assert.deepEqual(selectDisjointBatch([a, b], [], { maxPerRepo: 3, hotCorePaths: ['../bad'] }), [a]);
  assert.deepEqual(selectDisjointBatch([hot, a], [], { maxPerRepo: 2, hotCorePaths: [] }), [hot]);
  assert.deepEqual(selectDisjointBatch([a, b], [], { maxPerRepo: 2, hotCorePaths: '' }), [a]);
  assert.deepEqual(selectDisjointBatch([hot, a], [{ allowed_paths: 'docs/x.md' }], { maxPerRepo: 2, hotCorePaths: [] }), []);

  // Custom non-empty hotCorePaths enforces exclusive lock on matching paths
  const customCore = { id: 'custom-core', allowed_paths: 'src/core.mjs' };
  assert.deepEqual(selectDisjointBatch([customCore, a, b], [], { maxPerRepo: 3, hotCorePaths: ['src/core.mjs'] }), [customCore]);
  assert.deepEqual(selectDisjointBatch([a, customCore, b], [], { maxPerRepo: 3, hotCorePaths: ['src/core.mjs'] }), [a, b]);
});

test('selectDisjointBatch supports all scope-carrying item shapes and resists prototype inheritance', () => {
  const c1 = { id: '1', allowedPaths: ['src/a.mjs'] };
  const c2 = { id: '2', scope: 'src/b.mjs' };
  const c3 = { id: '3', labels: { allowed_paths: 'src/c.mjs' } };
  const c4 = Object.assign(Object.create(null), { id: '4', allowed_paths: 'src/d.mjs' });
  const c5 = 'src/e.mjs';
  const c6 = ['src/f.mjs'];

  assert.deepEqual(
    selectDisjointBatch([c1, c2, c3, c4, c5, c6], ['docs/x.md'], { maxPerRepo: 10 }),
    [c1, c2, c3, c4, c5, c6],
  );

  // Explicit empty direct allowed_paths does not fall through to labels
  const shadowed = { id: 's', allowed_paths: '', labels: { allowed_paths: 'src/x.mjs' } };
  assert.deepEqual(selectDisjointBatch([shadowed], ['docs/x.md'], { maxPerRepo: 3 }), []);

  // Inherited prototype allowed_paths is ignored (fail-closed)
  const inherited = Object.create({ allowed_paths: 'src/inherited.mjs' });
  assert.deepEqual(selectDisjointBatch([inherited], ['docs/x.md'], { maxPerRepo: 3 }), []);

  // Non-object labels or primitive items are treated as invalid scope
  const badLabels = { id: 'bl', labels: ['src/x.mjs'] };
  const nullLabels = { id: 'nl', labels: null };
  assert.deepEqual(selectDisjointBatch([badLabels, nullLabels, null, 42, c1], ['docs/x.md'], { maxPerRepo: 3 }), [c1]);
});

test('pure functions do not mutate frozen inputs and are deterministic on repeated calls', () => {
  const candidates = Object.freeze([
    Object.freeze({ id: '1', allowed_paths: Object.freeze(['src/a.mjs']) }),
    Object.freeze({ id: '2', allowed_paths: Object.freeze(['src/b.mjs']) }),
  ]);
  const active = Object.freeze([Object.freeze({ id: '0', allowed_paths: Object.freeze(['docs/z.md']) })]);
  const opts = Object.freeze({ maxPerRepo: 3, hotCorePaths: DEFAULT_HOT_CORE_PATHS });

  const first = selectDisjointBatch(candidates, active, opts);
  const second = selectDisjointBatch(candidates, active, opts);
  assert.deepEqual(first, [candidates[0], candidates[1]]);
  assert.deepEqual(second, first);
});

// Deterministic PRNG (Mulberry32) for reproducible property-based testing.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRandomScope(rng, atomPool) {
  const kind = Math.floor(rng() * 6);
  const count = 1 + Math.floor(rng() * 3);
  const arr = Array.from({ length: count }, () => atomPool[Math.floor(rng() * atomPool.length)]);
  const variants = [null, undefined, [], arr.join(', '), arr, arr];
  return variants[kind];
}

// Independent oracle for single normalized entry overlap using path segments.
function oracleEntriesOverlap(a, b) {
  const segsA = (a.endsWith('/') ? a.slice(0, -1) : a).split('/');
  const segsB = (b.endsWith('/') ? b.slice(0, -1) : b).split('/');
  const minLen = Math.min(segsA.length, segsB.length);
  return segsA.slice(0, minLen).every((seg, idx) => seg === segsB[idx]);
}

test('property invariant: simultaneous scopes never overlap, touch hot-core, or admit invalid patterns', () => {
  const rng = mulberry32(0x5eed2101);
  const atomPool = [
    'src/web',
    'src/web/',
    'src/web/app.js',
    'src/web/sub/index.js',
    'src/web2',
    'src/web2/app.js',
    'src/api/routes.mjs',
    'docs/',
    'docs/readme.md',
    'tests/unit.mjs',
    '__proto__',
    '__proto__/mod.mjs',
    'constructor',
    'toString',
    'board_pipeline/controller.mjs',
    'board_pipeline/scope-disjoint.mjs',
    'board_pipeline/',
    'package.json',
    'package-lock.json',
    '../traversal',
    './dot',
    'src/./mid',
    '/abs/path',
    'C:/drive/file',
    '~/home',
    'win\\slash',
    'src//double',
    'src/' + '*.mjs',
    'src/?.mjs',
    'src/[a].mjs',
    'src/{a,b}.mjs',
    'src/\0nul',
    '',
    '   ',
  ];

  const maxChoices = [-1, 0, 1, 2, 3, 4, 5, NaN];
  const TRIALS = 400;

  for (let trial = 0; trial < TRIALS; trial++) {
    const maxPerRepo = maxChoices[Math.floor(rng() * maxChoices.length)];
    const activeCount = Math.floor(rng() * 4);
    const candCount = Math.floor(rng() * 7);
    const activeSlots = Array.from({ length: activeCount }, (_, idx) => ({
      id: `a${idx}`,
      allowed_paths: makeRandomScope(rng, atomPool),
    }));
    const candidates = Array.from({ length: candCount }, (_, idx) => ({
      id: `c${idx}`,
      allowed_paths: makeRandomScope(rng, atomPool),
    }));

    const selected = selectDisjointBatch(candidates, activeSlots, { maxPerRepo });

    // 1. Order preservation: selected must be an increasing subsequence of candidates
    let cursor = -1;
    for (const item of selected) {
      const idx = candidates.indexOf(item);
      assert.ok(idx > cursor, `trial ${trial}: order violated`);
      cursor = idx;
    }

    // 2. Single-writer and capacity bounds
    const parallelCap = Number.isSafeInteger(maxPerRepo) && maxPerRepo >= 2 ? maxPerRepo : 1;
    if (parallelCap === 1) {
      if (activeSlots.length === 0 && candidates.length > 0) {
        assert.deepEqual(selected, [candidates[0]], `trial ${trial}: single-writer idle`);
      } else {
        assert.deepEqual(selected, [], `trial ${trial}: single-writer busy/empty`);
      }
      continue;
    }

    if (activeSlots.length >= parallelCap) {
      assert.deepEqual(selected, [], `trial ${trial}: at or above maxPerRepo must return []`);
      continue;
    }
    assert.ok(activeSlots.length + selected.length <= parallelCap, `trial ${trial}: exceeded maxPerRepo`);

    // 3. Any hot-core or invalid active slot must block all admissions
    const anyActiveExclusive = activeSlots.some(slot => touchesHotCore(slot.allowed_paths));
    if (anyActiveExclusive) {
      assert.deepEqual(selected, [], `trial ${trial}: active hot-core/invalid must return []`);
      continue;
    }

    // 4. Simultaneous safety invariant whenever at least one candidate is admitted
    if (selected.length > 0 && activeSlots.length + selected.length >= 2) {
      for (const slot of activeSlots) {
        assert.equal(touchesHotCore(slot.allowed_paths), false, `trial ${trial}: active hot-core in parallel`);
      }
      for (let i = 0; i < selected.length; i++) {
        const si = selected[i].allowed_paths;
        assert.equal(touchesHotCore(si), false, `trial ${trial}: selected hot-core in parallel`);
        for (const slot of activeSlots) {
          assert.equal(areScopesDisjoint(si, slot.allowed_paths), true, `trial ${trial}: selected vs active disjoint`);
          assert.equal(areScopesDisjoint(slot.allowed_paths, si), true, `trial ${trial}: active vs selected symmetry`);
          assert.equal(scopesOverlap(si, slot.allowed_paths), false, `trial ${trial}: selected vs active overlap`);
        }
        for (let j = i + 1; j < selected.length; j++) {
          const sj = selected[j].allowed_paths;
          assert.equal(areScopesDisjoint(si, sj), true, `trial ${trial}: selected pair disjoint`);
          assert.equal(areScopesDisjoint(sj, si), true, `trial ${trial}: selected pair symmetry`);
          assert.equal(scopesOverlap(si, sj), false, `trial ${trial}: selected pair overlap`);
        }
      }
    } else if (selected.length === 1 && activeSlots.length === 0 && touchesHotCore(selected[0].allowed_paths)) {
      assert.equal(selected[0], candidates[0], `trial ${trial}: exclusive candidate only admitted alone when first`);
    }
  }

  // Cross-check entries overlap symmetry and agreement with segment oracle on all valid atom pairs
  const validAtoms = atomPool.map(normalizeScopePattern).filter(Boolean);
  for (const a of validAtoms) {
    assert.equal(scopesOverlap(a, a), true, `reflexive ${a}`);
    for (const b of validAtoms) {
      const expected = oracleEntriesOverlap(a, b);
      assert.equal(scopesOverlap(a, b), expected, `oracle ${a} vs ${b}`);
      assert.equal(scopesOverlap(b, a), expected, `oracle symmetric ${b} vs ${a}`);
    }
  }
});
