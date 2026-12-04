import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureHerdrSnapshot, createHerdrDiffEvent, diffHerdrSnapshots, extractApiSymbols, extractCliSurface } from './herdr-local-adapter.mjs';

const source = root => ({
  id: 'herdr-local-sdk',
  type: 'local_sdk_diff',
  component: 'herdr-core',
  root,
  files: ['updates/notes', 'herdr.d.ts', 'AGENTS.md'],
  cli: { command: 'hc', version_args: ['--version'], help_args: ['--help'] },
});

async function fixture(t, declaration) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-sdk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'updates/notes'), { recursive: true });
  await writeFile(join(root, 'updates/notes/0.1.0.md'), 'initial release notes\n');
  await writeFile(join(root, 'herdr.d.ts'), declaration);
  await writeFile(join(root, 'AGENTS.md'), '# Herdr local rules\n');
  return root;
}

const runner = async (command, args) => ({
  code: 0,
  stdout: args.includes('--version') ? 'hc 1.2.0\n' : 'Usage: hc <command>\n  run\n  watch --json\n',
  stderr: '',
});

test('Herdr snapshot extracts exported API symbols and CLI surface without trusting file prose', async t => {
  const declaration = [
    'export declare function alpha(input: string): Promise<void>;',
    'export interface Beta { id: string }',
    'export type Gamma = string;',
    '',
  ].join('\n');
  const root = await fixture(t, declaration);
  const calls = [];
  const fs = {
    lstat: async path => { calls.push('lstat'); return lstat(path); },
    readFile: async (path, encoding) => { calls.push('readFile'); return readFile(path, encoding); },
    readdir: async path => { calls.push('readdir'); return readdir(path); },
  };
  const snapshot = await captureHerdrSnapshot(source(root), { runner, fs });
  assert.ok(calls.includes('lstat') && calls.includes('readFile') && calls.includes('readdir'));
  assert.equal(snapshot.cli.version, '1.2.0');
  assert.equal(snapshot.cli.surface['command:run'], 'run');
  assert.equal(snapshot.cli.surface['option:--json'], 'watch --json');
  assert.deepEqual(Object.keys(snapshot.apiSymbols).sort(), ['alpha', 'Beta', 'Gamma'].sort());
  assert.match(snapshot.files['herdr.d.ts'].sha256, /^[\da-f]{64}$/);
  assert.equal(snapshot.files['updates/notes'].kind, 'directory');
  assert.equal(JSON.stringify(snapshot).includes('initial release notes'), false);
  assert.match(snapshot.snapshotSha256, /^[\da-f]{64}$/);
});

test('Herdr diff reports structured added and changed API symbols, file and CLI deltas', async t => {
  const beforeDeclaration = 'export declare function alpha(input: string): Promise<void>;\nexport interface Beta { id: string }\n';
  const root = await fixture(t, beforeDeclaration);
  const before = await captureHerdrSnapshot(source(root), { runner });
  await writeFile(join(root, 'herdr.d.ts'), [
    'export declare function alpha(input: string, mode?: string): Promise<void>;',
    'export interface Beta { id: string }',
    'export declare function delta(): number;',
    '',
  ].join('\n'));
  await writeFile(join(root, 'updates/notes/0.1.1.md'), 'new note\n');
  const customRunner = async () => ({ code: 0, stdout: 'hc 1.3.0\n', stderr: '' });
  const after = await captureHerdrSnapshot(source(root), { runner: customRunner });
  const diff = diffHerdrSnapshots(before, after);
  assert.deepEqual(diff.apiSymbols.added.map(row => row.name), ['delta']);
  assert.deepEqual(diff.apiSymbols.changed.map(row => row.name), ['alpha']);
  assert.deepEqual(diff.apiSymbols.removed, []);
  assert.deepEqual(diff.files.changed.sort(), ['herdr.d.ts', 'updates/notes'].sort());
  assert.deepEqual(diff.version, { before: '1.2.0', after: '1.3.0' });

  const event = createHerdrDiffEvent(source(root), before, after, '2026-01-02T00:00:00.000Z');
  assert.equal(event.trustBoundary, 'DATA_ONLY');
  assert.equal(event.executable, false);
  assert.equal(event.sourceId, 'herdr-local-sdk');
  assert.match(event.contentSha256, /^[\da-f]{64}$/);
  assert.equal(event.data.apiSymbols.added[0].name, 'delta');
  assert.equal(createHerdrDiffEvent(source(root), null, after, '2026-01-02T00:00:00.000Z'), null);
  assert.equal(createHerdrDiffEvent(source(root), after, after, '2026-01-02T00:00:00.000Z'), null);
});

test('Herdr API extraction keeps multiline export signatures intact', () => {
  const symbols = extractApiSymbols([
    'export declare function alpha(',
    '  input: string,',
    '  mode?: string,',
    '): Promise<void>;',
    'export interface Beta {',
    '  id: string',
    '}',
    '',
  ].join('\n'));
  assert.equal(symbols.alpha, 'function alpha( input: string, mode?: string, ): Promise<void>');
  assert.equal(symbols.Beta, 'interface Beta { id: string }');
});

test('CLI surface extraction ignores indented continuation prose', () => {
  const surface = extractCliSurface([
    'Usage: hc <command>',
    '  keep <t> [--off]            replace lost programs',
    '                              signal death recovers too',
    '  run <cmd>                   run it',
    '',
  ].join('\n'));
  assert.equal(surface['command:keep'], 'keep <t> [--off] replace lost programs');
  assert.equal(surface['command:run'], 'run <cmd> run it');
  assert.equal(surface['command:signal'], undefined);
  assert.equal(surface['option:--off'], 'keep <t> [--off] replace lost programs');
});
