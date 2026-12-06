import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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

test('Herdr API extraction captures balanced object types and accepts semicolon-free exports', () => {
  const beforeText = [
    'export declare function notify(opts: {',
    '  title: string;',
    '  body: string;',
    '}): void;',
    '',
  ].join('\n');
  const afterText = beforeText.replace('  body: string;', '  body: string;\n  timeout?: number;');
  const before = extractApiSymbols(beforeText);
  const after = extractApiSymbols(afterText);
  assert.notEqual(after.notify, before.notify);
  assert.match(after.notify, /timeout/);
  assert.match(after.notify, /body/);

  const aliasBefore = extractApiSymbols('export type Payload = {\n  title: string;\n};\n');
  const aliasAfter = extractApiSymbols('export type Payload = {\n  title: string;\n  ttl?: number;\n};\n');
  assert.notEqual(aliasAfter.Payload, aliasBefore.Payload);
  assert.match(aliasAfter.Payload, /ttl/);

  const semicolonFree = extractApiSymbols('export type Mode = "a" | "b"\nexport declare function after(): void\n');
  assert.equal(semicolonFree.Mode, 'type Mode = "a" | "b"');
  assert.equal(semicolonFree.after, 'function after(): void');
});

test('Herdr API extraction terminates exports before enclosing ambient module braces', () => {
  const symbols = extractApiSymbols([
    'declare module "herdr" {',
    '  export interface Beta {',
    '    id: string;',
    '  }',
    '  export type Mode = "a" | "b"',
    '}',
    '',
  ].join('\n'));
  assert.equal(symbols.Beta, 'interface Beta { id: string; }');
  assert.equal(symbols.Mode, 'type Mode = "a" | "b"');

  const sameLineClose = extractApiSymbols([
    'declare module "herdr" {',
    '  export interface Gamma { id: string; } }',
    '',
  ].join('\n'));
  assert.equal(sameLineClose.Gamma, 'interface Gamma { id: string; }');
  const sameLineTypeClose = extractApiSymbols('declare module "herdr" {\n  export type Mode = "a" }\n');
  assert.equal(sameLineTypeClose.Mode, 'type Mode = "a"');
});

test('Herdr API extraction captures object-like bodies after generic object-type constraints', () => {
  const before = extractApiSymbols([
    'export interface Handler<T extends { id: string }> {',
    '  run(input: T): void;',
    '}',
    '',
  ].join('\n'));
  assert.equal(before.Handler, 'interface Handler <T extends { id: string }> { run(input: T): void; }');
  const after = extractApiSymbols([
    'export interface Handler<T extends { id: string }> {',
    '  run(input: T): void;',
    '  stop?(): void;',
    '}',
    '',
  ].join('\n'));
  assert.notEqual(after.Handler, before.Handler);
  assert.match(after.Handler, /stop/);
});

test('Herdr API extraction accepts constant expressions inside enum bodies', () => {
  const symbols = extractApiSymbols('export enum Flags {\n  Right = 8 >> 2,\n}\n');
  assert.match(symbols.Flags, /Right = 8 >> 2/);
});

test('Herdr API extraction keeps const enum names and bodies intact', () => {
  const symbols = extractApiSymbols('export declare const enum Mode {\n  Off = 0,\n  On = 1,\n}\n');
  assert.equal(symbols.Mode, 'const enum Mode { Off = 0, On = 1, }');
  assert.equal(symbols.enum, undefined);
});

test('Herdr API extraction fails closed for malformed unmatched delimiters', () => {
  for (const malformed of [
    'export declare function broken(id: string }\n',
    'export interface Broken {\n  id: string)\n}\n',
    'export interface Broken }\n',
    'export type Broken = }\n',
    'export type Broken = ;\n',
    'export interface Broken {\n  run(input: string\n}\n',
    'export interface Broken {\n  values: string[\n}\n',
  ]) {
    assert.throws(() => extractApiSymbols(malformed), /ecosystem_herdr_sdk_invalid: export Broken is unterminated|ecosystem_herdr_sdk_invalid: export broken is unterminated/);
  }
});

test('Herdr snapshot rejects intermediate symbolic links instead of escaping the configured root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'herdr-outside-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(outside, 'notes'), { recursive: true });
  await writeFile(join(outside, 'notes/external.md'), 'outside the SDK root\n');
  await symlink(outside, join(root, 'updates'), 'dir');
  await writeFile(join(root, 'herdr.d.ts'), 'export declare function alpha(): void;\n');
  await writeFile(join(root, 'AGENTS.md'), '# rules\n');
  await assert.rejects(
    () => captureHerdrSnapshot(source(root), { runner }),
    /ecosystem_herdr_sdk_invalid: snapshot inputs must not be symbolic links/,
  );
});
