#!/usr/bin/env node
// Export a local snapshot with --json; compare independently supplied snapshots
// with --baseline FILE and/or --remote-manifest FILE. No remote host access.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const schema = 'df-canon-manifest.v1';
const fail = code => { throw Object.assign(new Error(code), { code }); };

// Shared by the offline file-digest checks. Pin the regular file before reading
// it, reject linked parents, and refuse a digest if the input changed mid-read.
export function readRegularFile(path) {
  path = resolve(path);
  if (realpathSync(dirname(path)) !== dirname(path)) fail('linked_parent');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || realpathSync(path) !== path) fail('not_regular_file');
    const data = readFileSync(fd), after = lstatSync(path, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs) fail('file_changed');
    return data;
  } finally { closeSync(fd); }
}

export function fileDigest(path) {
  return createHash('sha256').update(readRegularFile(path)).digest('hex');
}

export function computeCanonManifest(root = process.cwd()) {
  if (typeof root !== 'string' || !root.length) fail('invalid_root');
  root = resolve(root);
  if (realpathSync(root) !== root) fail('linked_root');
  const paths = ['AGENTS.md', 'docs/thesaurus.md'];
  // lstat distinguishes an absent optional input from a dangling link.
  const present = rel => lstatSync(join(root, rel), { throwIfNoEntry: false });
  if (present('owner-taste.md')) paths.push('owner-taste.md');
  const skills = [];
  function visit(rel) {
    const dir = join(root, rel);
    if (realpathSync(dir) !== dir) fail('linked_directory');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const sub = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) fail('linked_skill');
      if (entry.isDirectory()) visit(sub);
      else if (entry.name === 'SKILL.md') skills.push(sub);
    }
  }
  if (present('skills')) visit('skills');
  const agents = present('.agents');
  if (agents && !agents.isDirectory()) fail('invalid_agents_directory');
  if (agents && present('.agents/skills')) visit('.agents/skills');
  if (!skills.length) fail('missing_skills');
  const files = Object.fromEntries(paths.concat(skills).sort().map(rel => [rel, fileDigest(join(root, rel))]));
  return { schema, files };
}

function checkedFiles(manifest) {
  const files = manifest?.files;
  if (manifest?.schema !== schema || !files || typeof files !== 'object' || Array.isArray(files) ||
      !Object.entries(files).every(([rel, hash]) => !rel.split('/').some(s => ['', '.', '..'].includes(s)) &&
        (/^(?:AGENTS\.md|owner-taste\.md|docs\/thesaurus\.md)$/.test(rel) || /^(?:\.agents\/)?skills\/(?:[^/]+\/)*SKILL\.md$/.test(rel)) &&
        typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) fail('invalid_manifest');
  return files;
}

export function diffCanonManifests(expected, actual) {
  const a = checkedFiles(expected), b = checkedFiles(actual);
  return {
    added: Object.keys(b).filter(k => !Object.hasOwn(a, k)).sort(),
    missing: Object.keys(a).filter(k => !Object.hasOwn(b, k)).sort(),
    changed: Object.keys(a).filter(k => Object.hasOwn(b, k) && a[k] !== b[k]).sort(),
  };
}

export function runCanonCheck({ root, baseline, remoteManifest } = {}) {
  const local = computeCanonManifest(root), comparisons = {};
  for (const [peer, path] of Object.entries({ baseline, remote: remoteManifest })) {
    if (path !== undefined) comparisons[peer] = diffCanonManifests(JSON.parse(readRegularFile(path)), local);
  }
  if (!Object.keys(comparisons).length) return local;
  const ok = Object.values(comparisons).every(diff => Object.values(diff).every(paths => !paths.length));
  return { ok, comparisons };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const string = { type: 'string' };
  try {
    const { values } = parseArgs({ options: { root: string, baseline: string, 'remote-manifest': string, json: { type: 'boolean' } } });
    const result = runCanonCheck({ root: values.root, baseline: values.baseline, remoteManifest: values['remote-manifest'] });
    console.log(JSON.stringify(result, null, values.json ? undefined : 2));
    if (result.ok === false) process.exitCode = 1;
  } catch (err) { console.log(JSON.stringify({ ok: false, code: err.code ?? 'invalid_manifest' })); process.exitCode = 1; }
}
