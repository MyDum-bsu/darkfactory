// Synthetic sources and oracle examples. No fleet identifiers, original
// paths, text, code, embeddings or credentials. Keep the anonymized read
// schedules in reads.json separate from the examples that fill the requests.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import schedules from './reads.json' with { type: 'json' };

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const plans = {
  factory: {
    repo: 'darkfactory', directory: 'board_pipeline', unit: 'lease', noun: 'lease',
    key: 'epoch', bound: 'expiresAt', clock: 'now', comparison: '>', fault: '>=',
    goal: 'Reject stale ownership at the exact lease expiry boundary before publishing a receipt.',
    threat: 'A retry on an expired lease can publish the wrong candidate even if the SHA is otherwise correct.',
    actions: 'claim renew inspect verify stage report review publish complete release retry stop',
    scopes: 'board daemon dispatch handoff proof critic queue receipt release worker operator policy',
  },
  research: {
    repo: 'autoresearcher', directory: 'research', unit: 'window', noun: 'training sample',
    key: 'fold', bound: 'observed_at', clock: 'cutoff', comparison: '<', fault: '<=',
    goal: 'Keep the validation boundary out of training for every fold, including observations exactly at cutoff.',
    threat: 'A boundary sample leaks a future value into the training data and changes the selected run.',
    actions: 'import normalize filter sample train score rank compare checkpoint resume export replay',
    scopes: 'prices volume features labels folds ranking calibration metrics validation bootstrap holdout signals',
  },
  intel: {
    repo: 'personal-intel', directory: 'inbox', unit: 'visibility', noun: 'private item',
    key: 'channel', bound: 'retainUntil', clock: 'asOf', comparison: '>', fault: '>=',
    goal: 'Hide expired items from every digest, even when an exact-boundary item reappears on a different feed.',
    threat: 'A retried digest can surface a private record after retention expires.',
    actions: 'ingest parse filter deduplicate enrich tag group summarize index search deliver replay',
    scopes: 'articles stories quotes sources topics digests highlights notes feeds archives bookmarks clusters',
  },
};

// Table rows exercise different routes, scopes, times, and key conflicts.
// These are the numbers of changed regression vectors, not token weights.
const vectors = {
  'factory-short': [149, 0], 'factory-first': [109, 0], 'factory-rework': [350, 144],
  'research-rework': [198, 31], 'intel-first': [149, 0], 'intel-rework': [112, 59],
};
export const scenarios = Object.keys(schedules);

export function git(tree, ...args) {
  return execFileSync('git', ['--no-replace-objects', '-C', tree, '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'gc.auto=0', ...args],
  { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@invalid', GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@invalid', GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z',
  } }).trimEnd();
}

async function put(root, path, body) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body);
}

function commit(root, message) {
  git(root, 'add', '--', '.');
  git(root, 'commit', '--quiet', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

// A controller, a data pipeline and a private feed each have many callers.
// None of their adapters change. A shared time/key contract is the only
// external dependency needed to decide the boundary cases in these fixtures.
function caller(p, scope) {
  const head = p.py ? `from window import eligible\n` : `import { eligible } from './${p.unit}.mjs';\n`;
  return head + p.actions.map((action, i) => {
    const name = action + '_' + scope;
    const fields = ['priority', 'version', 'sequence', 'partition', 'weight', 'offset'];
    const field = fields[i % fields.length];
    return p.py ? `
def ${name}(records, context, checkpoint):
    selected = {}
    skipped = 0
    for record in records:
        if record.get("scope") != "${scope}" or not eligible(record, context):
            skipped += 1
            continue
        cursor = record["${field}"]
        if cursor < checkpoint:
            continue
        key = (record["${p.key}"], record["id"])
        prior = selected.get(key)
        if prior is None or cursor > prior["cursor"]:
            selected[key] = {"cursor": cursor, "value": record["value"], "stage": "${action}"}
    return sorted(selected.items()), skipped
` : `
export function ${name}(records, context, checkpoint) {
  const selected = new Map();
  let skipped = 0;
  for (const record of records) {
    if (record.scope !== '${scope}' || !eligible(record, context)) {
      skipped++;
      continue;
    }
    const cursor = record.${field};
    if (cursor < checkpoint) continue;
    const key = JSON.stringify([record.${p.key}, record.id]);
    const prior = selected.get(key);
    if (!prior || cursor > prior.cursor) {
      selected.set(key, { cursor, value: record.value, stage: '${action}' });
    }
  }
  return { selected: [...selected.entries()], skipped };
}
`;
  }).join('');
}

function source(p, round) {
  const cmp = round === 1 && p.panels.length > 1 ? p.fault : p.comparison;
  const comparison = p.py ? `record["${p.bound}"] ${cmp} context["${p.clock}"]`
    : `record.${p.bound} ${cmp} context.${p.clock}`;
  const rule = p.py ? `from contract import valid_tick

def eligible(record, context):
    if not isinstance(record, dict) or not isinstance(context, dict):
        return False
    if not valid_tick(record.get("${p.bound}")):
        return False
    if not valid_tick(context.get("${p.clock}")):
        return False
    if record.get("${p.key}") is None:
        return False
    if record["${p.key}"] != context.get("${p.key}"):
        return False
    return ${comparison}
` : `import { validTick } from './contract.mjs';

export function eligible(record, context) {
  if (!record || !context) return false;
  if (!validTick(record.${p.bound})) return false;
  if (!validTick(context.${p.clock})) return false;
  if (record.${p.key} == null) return false;
  if (record.${p.key} !== context.${p.key}) return false;
  return ${comparison};
}
`;
  const old = p.py ? 'def eligible(record, context):\n    return bool(record)\n'
    : 'export function eligible(record, context) {\n  return Boolean(record);\n}\n';
  return { body: round ? rule : old, comparison };
}

function tests(p, round, weak = false) {
  const [ordinary, edge] = vectors[p.name];
  const n = round === 0 ? 1 : ordinary + (round === 2 ? edge : 0);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const scope = p.scopes[i % p.scopes.length];
    const action = p.actions[Math.floor(i / p.scopes.length) % p.actions.length];
    const clock = 5000 + i * 61;
    const offset = i >= ordinary ? 0 : (i % 2 ? 1 : -1) * (1 + i % 83);
    const key = i % 5 ? 42 : 7;
    const expected = round === 0 || (key === 42 && (p.comparison === '>' ? offset > 0 : offset < 0));
    const record = { id: i, scope, action, [p.key]: key, [p.bound]: clock + offset };
    const context = { [p.key]: 42, [p.clock]: clock };
    const text = JSON.stringify([record, context, expected]);
    rows.push('  ' + (p.py ? text.replace(/true|false/g, s => s === 'true' ? 'True' : 'False') : text) + ',');
  }
  if (round && !weak) {
    // Matching keys, invalid ticks, missing keys and absent operands.
    const [item, context] = p.example;
    const valid = { ...item, [p.bound]: p.py ? 4999 : 5001 };
    for (const pair of [[null, context], [valid, null], [{ ...valid, [p.key]: null }, context],
      [{ ...valid, [p.bound]: '5001' }, context], [valid, { ...context, [p.clock]: false }],
      [valid, context, true], [valid, context, true], ...(p.panels.length === 1 || round === 2 ? [[item, context]] : [])]) {
      const text = JSON.stringify([pair[0], pair[1], pair[2] ?? false]);
      rows.push('  ' + (p.py ? text.replace(/true|false|null/g, s => ({ true: 'True', false: 'False', null: 'None' })[s]) : text) + ',');
    }
  }
  return p.py ? `from window import eligible

examples = [
${rows.join('\n')}
]
for item, context, expected in examples:
    if eligible(item, context) != expected:
        raise ValueError(expected)
print(len(examples))
` : `import assert from 'node:assert/strict';
import { eligible } from './${p.unit}.mjs';

const examples = [
${rows.join('\n')}
];
for (const [item, context, expected] of examples) {
  assert.doesNotThrow(() => assert.equal(eligible(item, context), expected, String(item?.id)));
}
console.log(examples.length);
`;
}

export async function fixture(root, name) {
  const tree = join(root, name);
  await mkdir(tree);
  git(tree, 'init', '-q', '-b', 'fixture', '--object-format=sha1');
  const domain = name.split('-')[0];
  const p = { ...plans[domain], tree, name, panels: schedules[name], py: domain === 'research' };
  p.actions = p.actions.split(' ');
  p.scopes = p.scopes.split(' ');
  p.code = p.directory + '/' + p.unit + (p.py ? '.py' : '.mjs');
  p.test = p.directory + '/' + (p.py ? 'test_window.py' : p.unit + '.test.mjs');
  p.dependency = p.directory + '/contract' + (p.py ? '.py' : '.mjs');
  p.allowedPaths = [p.code, p.test];
  p.dependencyText = p.py ? 'def valid_tick(value):\n    return type(value) is int and value >= 0\n'
    : 'export function validTick(value) {\n  return Number.isSafeInteger(value) && value >= 0;\n}\n';
  await put(tree, p.dependency, p.dependencyText);
  for (const scope of p.scopes) {
    await put(tree, p.directory + '/adapter_' + scope + (p.py ? '.py' : '.mjs'), caller(p, scope));
  }
  await put(tree, p.code, source(p, 0).body);
  await put(tree, p.test, tests(p, 0));
  p.base = commit(tree, 'Base');
  p.example = [{ [p.key]: 42, [p.bound]: 5000 }, { [p.key]: 42, [p.clock]: 5000 }];
  p.original = source(p, 0).body + tests(p, 0) + p.dependencyText + caller(p, p.scopes[0]);
  return p;
}

export async function candidate(p, index, weak = false) {
  const { body, comparison } = source(p, index + 1);
  await put(p.tree, p.code, body);
  const examples = tests(p, index + 1, weak);
  await put(p.tree, p.test, examples);
  const sha = commit(p.tree, index ? 'Boundary correction' : 'Change');
  const cwd = join(p.tree, p.directory);
  const run = args => execFileSync(p.py ? 'python3' : process.execPath, args,
    { cwd, encoding: 'utf8', timeout: 10_000 }).trim();
  const count = run(p.py ? ['-B', 'test_window.py'] : [p.unit + '.test.mjs']);
  const example = JSON.stringify(p.example);
  const output = p.py ? run(['-B', '-c', `from window import eligible; print(int(eligible(*${example})))`])
    : run(['--input-type=module', '-e', `import {eligible} from './${p.unit}.mjs'; console.log(+eligible(...${example}));`]);
  const objection = index === 0 && p.panels.length > 1;
  assert.equal(output, objection ? '1' : '0', 'independent equality witness');
  assert.equal(git(p.tree, 'status', '--porcelain'), '');
  assert.match(count, /^[1-9][0-9]*$/);
  return { sha, comparison, objection, check: `${p.test} passed ${count} cases.`,
    current: body + examples + p.dependencyText, body, examples, line: body.split('\n').findIndex(s => s.includes(comparison)) + 1 };
}

// Only the generated JS fixture above runs here. The baseline and v2 gates
// construct the actual operators and preloads. Each variant gets a fresh VM.
export async function mutation(api, p, state) {
  const files = [{ path: p.code, source: state.body, hunks: [[1, state.body.split('\n').length]] }];
  let runs = 0;
  const result = await api.evaluateMutationGate({ files, riskLevel: 'high', concurrency: api.DEFAULT_MUTATION_CONCURRENCY }, async ({ preload }) => {
    const argv = preload ? ['--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64')] : [];
    const run = spawnSync(process.execPath, [...argv, p.test], { cwd: p.tree, encoding: 'utf8', timeout: 10_000 });
    if (preload) runs++;
    const passed = Number(run.stdout.trim());
    if (run.status === 0) return { exit: 0, passed };
    assert.equal(run.status, 1);
    assert.match(run.stderr, /AssertionError/);
    return { exit: 1, assertionFailure: true };
  });
  assert.equal(git(p.tree, 'status', '--porcelain'), '');
  return { result, runs };
}
