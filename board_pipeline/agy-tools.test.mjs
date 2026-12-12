import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import tools from './agy-tools.cjs';

const exec = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'df-agy-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = join(root, 'review');
  const outside = join(root, 'outside.txt');
  await mkdir(join(snapshot, 'candidate'), { recursive: true });
  await writeFile(join(snapshot, 'candidate', 'ok.txt'), 'snapshot fixture');
  await writeFile(outside, 'unrelated fixture');
  return { root, snapshot, outside };
}

test('snapshot tool schema admits only known read/search operations with contained paths', async t => {
  const { root, snapshot, outside } = await fixture(t);
  const path = join(snapshot, 'candidate', 'ok.txt');
  await symlink(outside, join(snapshot, 'candidate', 'escape'));
  for (const [name, args, expected, ranged] of [
    ['read_file', { Path: path }, 'candidate/ok.txt'],
    ['read_file', { Path: path, StartLine: 1, EndLine: 100, ByteOffset: 46080 }, 'candidate/ok.txt', true],
    ['read_file', { Path: path, Offset: 0, ByteOffset: 0 }, 'candidate/ok.txt'],
    ['read_file', { Path: path, Limit: 1 }, 'candidate/ok.txt', true],
    ['read_file', { Path: path, ByteOffset: 1 }, 'candidate/ok.txt', true],
    ['read_file', { Path: path, Offset: 1 }, 'candidate/ok.txt', true],
    ['view_file', { AbsolutePath: path, EndLine: 100 }, 'candidate/ok.txt', true],
    ['view_file', { AbsolutePath: path, StartLine: 2 }, 'candidate/ok.txt', true],
    ['view_file', { AbsolutePath: path, StartLine: 1 }, 'candidate/ok.txt'],
    ['grep_search', { SearchPath: 'candidate', Query: 'fixture', Includes: ['*.txt'] }, 'candidate'],
    ['find_by_name', { SearchDirectory: snapshot, Pattern: 'ok.*' }, '.'],
    ['list_dir', { DirectoryPath: 'candidate' }, 'candidate'],
    ['glob', { path: '.', pattern: '**/*.txt' }, '.'],
  ]) assert.deepEqual(tools.checkSnapshotTool(snapshot, name, args),
    { name, path: expected, ...(ranged ? { ranged: true } : {}) });
  for (const [name, args] of [
    ['read_file', { Path: outside }], ['read_file', { Path: '../outside.txt' }],
    ['read_file', { Path: 'candidate/escape' }], ['view_file', { AbsolutePath: path, IsSkillFile: true }],
    ['read_file', { Path: path, other: root }], ['read_file', { Path: 'https://example.invalid/' }],
    ['grep_search', { SearchPath: 'candidate', Query: 'fixture', Includes: ['../*.txt'] }],
    ['run_command', { CommandLine: 'true' }], ['read_url_content', { Url: 'https://example.invalid/' }],
    ['write_to_file', { TargetFile: path }], ['invoke_subagent', { Prompt: 'read' }],
  ]) assert.throws(() => tools.checkSnapshotTool(snapshot, name, args), { reason: 'review_tool_use_forbidden' });
});

test('raw traversal through an internal symlink cannot outsmart normalized path checks', async t => {
  const { snapshot, outside } = await fixture(t);
  await mkdir(join(snapshot, 'candidate', 'deep', 'more'), { recursive: true });
  await symlink('../..', join(snapshot, 'candidate', 'deep', 'more', 'alias'));
  await writeFile(join(snapshot, 'candidate', 'deep', 'outside.txt'), 'lexically resolved file');
  const raw = 'candidate/deep/more/alias/../../outside.txt';
  assert.equal(await realpath(`${snapshot}/${raw}`), outside);
  assert.throws(() => tools.checkSnapshotTool(snapshot, 'read_file', { Path: raw }),
    { reason: 'review_tool_use_forbidden' });
});

test('a URL-shaped argument is not a file path even if a matching pathname exists', async t => {
  const { snapshot } = await fixture(t);
  await mkdir(join(snapshot, 'https:'));
  await writeFile(join(snapshot, 'https:', 'example.invalid'), 'local fixture');
  assert.throws(() => tools.checkSnapshotTool(snapshot, 'read_file', { Path: 'https://example.invalid' }),
    { reason: 'review_tool_use_forbidden' });
});

test('missing files inside the snapshot are permitted for deletion checks, but dangling or outside symlinks are denied', async t => {
  const { root, snapshot } = await fixture(t);
  assert.deepEqual(
    tools.checkSnapshotTool(snapshot, 'view_file', { AbsolutePath: join(snapshot, 'candidate', 'deleted.py') }),
    { name: 'view_file', path: 'candidate/deleted.py' },
  );
  assert.deepEqual(
    tools.checkSnapshotTool(snapshot, 'read_file', { Path: 'candidate/removed-dir/deleted.py' }),
    { name: 'read_file', path: 'candidate/removed-dir/deleted.py' },
  );
  await symlink(join(root, 'missing-outside.txt'), join(snapshot, 'candidate', 'dangling'));
  await symlink(root, join(snapshot, 'candidate', 'ext-dir'));
  for (const bad of [
    join(snapshot, 'candidate', 'dangling'),
    join(snapshot, 'candidate', 'ext-dir', 'missing.txt'),
    join(root, 'missing-outside.txt'),
  ]) {
    assert.throws(() => tools.checkSnapshotTool(snapshot, 'read_file', { Path: bad }),
      { reason: 'review_tool_use_forbidden' });
  }
});

test('the trusted pre-tool hook records contained reads and denies traversal before dispatch', async t => {
  const { root, snapshot, outside } = await fixture(t);
  // This standalone test intentionally has no process-group file. Live Agy
  // sessions enroll their own detached group before first sending the prompt.
  const hook = fileURLToPath(new URL('./agy-pre-tool.cjs', import.meta.url));
  const { spawn } = await import('node:child_process');
  async function invoke(path) {
    const child = spawn(process.execPath, [hook, snapshot, root, root], { stdio: ['pipe', 'pipe', 'inherit'] });
    const done = once(child, 'close');
    child.stdin.end(JSON.stringify({ stepIdx: 2, toolCall: { name: 'read_file', args: { Path: path } } }));
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    assert.equal((await done)[0], 0);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  assert.equal((await invoke('candidate/ok.txt')).decision, 'allow');
  assert.equal((await invoke(outside)).decision, 'deny');
});

test('forbidden rejections carry the tool name and rejected key names, never values', async t => {
  const { snapshot, outside } = await fixture(t);
  for (const [name, args, keys] of [
    ['read_file', { Path: 'candidate/ok.txt', Token: 's3cr3t' }, ['Token']],
    ['read_file', { Path: outside }, ['Path']],
    ['read_file', { Path: 'candidate/ok.txt', StartLine: -1 }, ['StartLine']],
    ['run_command', { CommandLine: 'true' }, ['CommandLine']],
    ['read_file', { path: 'candidate/ok.txt' }, ['path']],
    ['read_file', {}, []],
    ['read_file', null, []],
  ]) {
    let caught;
    try { tools.checkSnapshotTool(snapshot, name, args); } catch (error) { caught = error; }
    assert.equal(caught?.reason, 'review_tool_use_forbidden', `${name} must be rejected`);
    assert.deepEqual(caught.keys, keys, `${name} rejected keys`);
    assert.equal(caught.tool, name);
  }
});

test('the pre-tool hook writes a non-secret single-line diagnostic on denial', async t => {
  const { root, snapshot, outside } = await fixture(t);
  const hook = fileURLToPath(new URL('./agy-pre-tool.cjs', import.meta.url));
  const { spawn } = await import('node:child_process');
  const { readFile } = await import('node:fs/promises');
  async function invoke(toolCall) {
    const child = spawn(process.execPath, [hook, snapshot, root, root], { stdio: ['pipe', 'pipe', 'inherit'] });
    const done = once(child, 'close');
    child.stdin.end(JSON.stringify({ stepIdx: 2, toolCall }));
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    assert.equal((await done)[0], 0);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const secret = 's3cr3t-value-never-written';
  const denied = await invoke({ name: 'read_file', args: { Path: 'candidate/ok.txt', Token: secret } });
  assert.equal(denied.decision, 'deny');
  const line = await readFile(join(root, 'forbidden'), 'utf8');
  assert.equal(line.endsWith('\n'), true);
  assert.equal(line.trimEnd().split('\n').length, 1, 'the diagnostic is exactly one line');
  assert.ok(line.startsWith('review_tool_use_forbidden '), 'the typed reason prefix is preserved');
  assert.deepEqual(JSON.parse(line.slice('review_tool_use_forbidden '.length)),
    { tool: 'read_file', keys: ['Token'] }, 'the diagnostic is exactly the tool name and rejected key names');
  assert.ok(!line.includes(secret), 'argument values are never written');
  assert.ok(!line.includes(outside), 'path values are never written');

  const escaped = await invoke({ name: 'evil\ntool', args: { Path: 'x' } });
  assert.equal(escaped.decision, 'deny');
  const injected = await readFile(join(root, 'forbidden'), 'utf8');
  assert.equal(injected.trimEnd().split('\n').length, 1, 'untrusted tool names cannot inject extra lines');

  await rm(join(root, 'forbidden'));
  assert.equal((await invoke({ name: 'read_file', args: { Path: 'candidate/ok.txt' } })).decision, 'allow');
  await assert.rejects(readFile(join(root, 'forbidden'), 'utf8'), { code: 'ENOENT' },
    'an allowed call writes no forbidden event');
});

test('Landlock permits snapshot reads, denies writes and ambient file reads, and fences TCP', async t => {
  const { root, snapshot, outside } = await fixture(t);
  const dirs = Object.fromEntries(['home', 'runtime', 'tmp', 'events', 'control'].map(key => [key, join(root, key)]));
  await Promise.all(Object.values(dirs).map(path => mkdir(path)));
  const allowed = createServer(socket => socket.end());
  const denied = createServer(() => assert.fail('blocked TCP port was reached'));
  for (const server of [allowed, denied]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
  }
  const spec = { ...dirs, snapshot, proxyPort: allowed.address().port, binary: process.execPath, node: process.execPath };
  const script = `import assert from 'node:assert/strict';
    import {readFile,writeFile} from 'node:fs/promises';
    import {connect} from 'node:net'; import {once} from 'node:events';
    assert.equal(await readFile('candidate/ok.txt','utf8'),'snapshot fixture');
    await assert.rejects(writeFile('candidate/ok.txt','bad'),{code:'EACCES'});
    await assert.rejects(readFile(${JSON.stringify(outside)}),{code:'EACCES'});
    const good=connect(${allowed.address().port},'127.0.0.1'); await once(good,'connect'); good.destroy();
    const bad=connect(${denied.address().port},'127.0.0.1');
    assert.equal((await once(bad,'error'))[0].code,'EACCES');
  `;
  const launcher = fileURLToPath(new URL('./agy-landlock.py', import.meta.url));
  await exec('/usr/bin/python3', [launcher, JSON.stringify(spec), '--input-type=module', '-e', script],
    { cwd: snapshot, timeout: 10_000 });
});

test('KNOWN_AGY_TOOLS and KNOWN_TOOL_KEYS are frozen allowlist sets covering snapshot and built-in Agy tools', () => {
  assert.ok(tools.KNOWN_AGY_TOOLS instanceof Set, 'KNOWN_AGY_TOOLS must be a Set');
  assert.ok(tools.KNOWN_TOOL_KEYS instanceof Set, 'KNOWN_TOOL_KEYS must be a Set');
  assert.equal(Object.isFrozen(tools.KNOWN_AGY_TOOLS), true);
  assert.equal(Object.isFrozen(tools.KNOWN_TOOL_KEYS), true);
  assert.throws(() => tools.KNOWN_AGY_TOOLS.add('evil_tool'), TypeError);
  assert.throws(() => tools.KNOWN_AGY_TOOLS.delete('read_file'), TypeError);
  assert.throws(() => tools.KNOWN_AGY_TOOLS.clear(), TypeError);
  assert.throws(() => tools.KNOWN_TOOL_KEYS.add('SECRET_KEY'), TypeError);
  assert.throws(() => tools.KNOWN_TOOL_KEYS.delete('Path'), TypeError);
  assert.throws(() => tools.KNOWN_TOOL_KEYS.clear(), TypeError);

  for (const name of [
    'read_file', 'view_file', 'grep_search', 'grep', 'find_by_name', 'find', 'list_dir', 'ls', 'glob',
    'run_command', 'write_file', 'edit_file', 'write_to_file', 'replace_file_content',
    'multi_replace_file_content', 'sed_file', 'update_steps', 'manage_task', 'send_message',
    'schedule', 'invoke_subagent', 'define_subagent', 'manage_subagents', 'search_web',
    'run_workflow', 'swarm', 'ask_question', 'read_url_content', 'call_mcp_tool',
    'list_resources', 'read_resource',
  ]) {
    assert.equal(tools.KNOWN_AGY_TOOLS.has(name), true, `missing known tool: ${name}`);
  }
  for (const key of [
    'Path', 'StartLine', 'EndLine', 'ByteOffset', 'Offset', 'Limit', 'AbsolutePath',
    'CommandLine', 'WaitMsBeforeAsync', 'toolSummary', 'IsDaemon', 'NotificationTimeoutSeconds',
    'Content', 'Overwrite', 'Target', 'Replacement', 'Edits', 'TargetFile',
    'Action', 'TaskId', 'Input', 'steps', 'Message', 'Recipient',
    'Prompt', 'Role', 'TypeName', 'Model', 'Workspace', 'Url', 'query', 'domain',
    'ServerName', 'ToolName', 'Arguments', 'Uri', 'questions',
  ]) {
    assert.equal(tools.KNOWN_TOOL_KEYS.has(key), true, `missing known key: ${key}`);
  }
  for (const unknown of ['secret_tool', 'PRIVATE_API_KEY', 'Token', 'Authorization']) {
    assert.equal(tools.KNOWN_AGY_TOOLS.has(unknown), false);
    assert.equal(tools.KNOWN_TOOL_KEYS.has(unknown), false);
  }
});

test('non-snapshot built-in Agy tools remain rejected by isSnapshotTool and checkSnapshotTool', async t => {
  const { snapshot } = await fixture(t);
  for (const [name, args] of [
    ['run_command', { CommandLine: 'ls', WaitMsBeforeAsync: 5000, toolSummary: 'List files' }],
    ['manage_task', { Action: 'list' }],
    ['update_steps', { steps: [{ title: 'Inspect diff', status: 'in_progress' }] }],
    ['write_file', { Path: 'candidate/ok.txt', Content: 'mutated' }],
    ['edit_file', { Path: 'candidate/ok.txt', Target: 'snapshot', Replacement: 'mutated' }],
    ['search_web', { query: 'darkfactory' }],
  ]) {
    assert.equal(tools.isSnapshotTool(name), false, `${name} must not be a snapshot tool`);
    assert.throws(() => tools.checkSnapshotTool(snapshot, name, args), { reason: 'review_tool_use_forbidden' });
  }
});
