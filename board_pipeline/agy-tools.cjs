'use strict';

const { lstatSync, realpathSync } = require('node:fs');
const { dirname, isAbsolute, relative, resolve, sep } = require('node:path');

const schemas = new Map([
  ['view_file', ['AbsolutePath', 'StartLine', 'EndLine', 'IsSkillFile']],
  ['read_file', ['Path', 'StartLine', 'EndLine', 'Offset', 'ByteOffset', 'Limit']],
  ['grep_search', ['SearchPath', 'Query', 'IsRegex', 'CaseInsensitive', 'Includes', 'MatchPerLine']],
  ['grep', ['path', 'query', 'pattern', 'includes']],
  ['find_by_name', ['SearchDirectory', 'Pattern', 'Type', 'Excludes', 'Extensions', 'FullPath', 'MaxDepth']],
  ['find', ['path', 'pattern']],
  ['list_dir', ['DirectoryPath']],
  ['ls', ['path']],
  ['glob', ['path', 'pattern']],
]);
// The diagnostic metadata is non-secret by construction: the tool name and
// the rejected key NAMES only, never argument values. The pre-tool hook
// serializes it into the forbidden event file.
const forbidden = (tool, keys) => Object.assign(new Error('review_tool_use_forbidden'),
  { reason: 'review_tool_use_forbidden', tool: typeof tool === 'string' ? tool : null,
    keys: Array.isArray(keys) ? keys : [] });

const within = (root, target) => target === root || target.startsWith(`${root}${sep}`);

function checkedPath(root, request) {
  if (typeof request !== 'string' || !request || request !== request.trim() || /[\0\r\n\\]/.test(request) ||
      /^(?:[a-z][a-z0-9+.-]*:|[~-])/i.test(request) || request.split(sep).includes('..')) throw forbidden();
  const path = resolve(root, request);
  // Check the spelling and the raw filesystem resolution separately. Do not
  // normalize away a component before checking what the native tool opens.
  const raw = isAbsolute(request) ? request : `${root}${sep}${request}`;
  let real;
  try {
    real = realpathSync(raw);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw forbidden();
    // Allow verifying that a deleted file inside the snapshot is absent, while
    // rejecting dangling symlinks and any path whose nearest existing ancestor
    // resolves outside root.
    try { lstatSync(raw); throw forbidden(); } catch (stErr) {
      if (stErr?.code !== 'ENOENT') throw forbidden();
    }
    let cur = dirname(raw);
    while (true) {
      try {
        real = realpathSync(cur);
        break;
      } catch (ancErr) {
        if (ancErr?.code !== 'ENOENT') throw forbidden();
        const parent = dirname(cur);
        if (parent === cur) throw forbidden();
        cur = parent;
      }
    }
  }
  if (!within(root, path) || !within(root, real)) throw forbidden();
  return relative(root, path) || '.';
}

function safePattern(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
    !value.startsWith('-') && !isAbsolute(value) && !/[\0\r\n\\]/.test(value) && !value.split('/').includes('..');
}

function safeArgument(key, value) {
  if (key === 'Offset' || key === 'ByteOffset') return Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000;
  if (['StartLine', 'EndLine', 'Limit', 'MaxDepth'].includes(key)) {
    return Number.isSafeInteger(value) && value > 0 && value <= 1_000_000;
  }
  if (key === 'IsSkillFile') return value === false;
  if (['IsRegex', 'CaseInsensitive', 'MatchPerLine', 'FullPath'].includes(key)) return typeof value === 'boolean';
  if (['Includes', 'Excludes', 'Extensions', 'includes'].includes(key)) {
    return Array.isArray(value) && value.length <= 20 && value.every(safePattern);
  }
  if (key === 'Type') return ['file', 'directory', 'any'].includes(value);
  if (['Query', 'query'].includes(key)) return typeof value === 'string' && value.length <= 4096 && !value.includes('\0');
  return safePattern(value);
}

function checkSnapshotTool(root, name, args) {
  const keys = schemas.get(name);
  if (!keys) throw forbidden(name, args && typeof args === 'object' && !Array.isArray(args) ? Object.keys(args) : []);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw forbidden(name, []);
  const extra = Object.keys(args).filter(key => !keys.includes(key));
  if (!Object.hasOwn(args, keys[0]) || extra.length) throw forbidden(name, extra);
  let path;
  try { path = checkedPath(root, args[keys[0]]); }
  catch { throw forbidden(name, [keys[0]]); }
  for (const key of keys.slice(1)) {
    if (Object.hasOwn(args, key) && !safeArgument(key, args[key])) throw forbidden(name, [key]);
  }
  // Include range use in both the trusted pre-tool log and the stream.
  // Ranged source navigation remains valid but cannot prove a packet read.
  const ranged = (name === 'read_file' || name === 'view_file') &&
    (args.StartLine > 1 || args.EndLine !== undefined || args.Offset > 0 || args.ByteOffset > 0 || args.Limit !== undefined);
  return { name, path, ...(ranged && { ranged: true }) };
}

function frozenSet(values) {
  const set = new Set(values);
  const readOnly = () => { throw new TypeError('Set is read-only'); };
  Object.defineProperties(set, {
    add: { value: readOnly },
    delete: { value: readOnly },
    clear: { value: readOnly },
  });
  return Object.freeze(set);
}

// Bounded schema-only allowlists for normalizing forbidden-tool diagnostics.
// These sets never expand checkSnapshotTool(); they only permit reporting
// static Agy CLI tool/parameter names without leaking arbitrary strings.
const BUILTIN_AGY_TOOLS = [
  'run_command', 'write_file', 'edit_file', 'write_to_file', 'replace_file_content',
  'multi_replace_file_content', 'sed_file', 'update_steps', 'manage_task', 'send_message',
  'schedule', 'invoke_subagent', 'define_subagent', 'manage_subagents', 'search_web',
  'run_workflow', 'swarm', 'ask_question', 'read_url_content', 'call_mcp_tool',
  'list_resources', 'read_resource',
];

const BUILTIN_TOOL_KEYS = [
  'CommandLine', 'Cwd', 'IsDaemon', 'NotificationTimeoutSeconds', 'SafeToAutoRun',
  'WaitMsBeforeAsync', 'toolSummary',
  'Append', 'ArtifactMetadata', 'Content', 'Overwrite', 'Edits', 'Replacement', 'Target',
  'TargetFile', 'CodeContent', 'EmptyFile', 'Description', 'Complexity', 'IsArtifact',
  'TargetContent', 'ReplacementContent', 'AllowMultiple', 'Instruction', 'ReplacementChunks',
  'Expression', 'InPlace',
  'Action', 'Input', 'TaskId', 'steps', 'Message', 'Recipient',
  'CronExpression', 'DurationSeconds', 'ExactTiming', 'MaxIterations', 'Prompt', 'TimerCondition',
  'Model', 'Role', 'TypeName', 'Workspace', 'EnableMCPTools', 'EnableSubagentTools',
  'EnableWriteTools', 'Name', 'SystemPrompt', 'ConversationIds',
  'domain', 'Url',
  'Args', 'Script', 'ScriptPath',
  'action', 'all', 'brief', 'fork', 'model', 'n', 'name', 'tasks', 'title', 'workspace',
  'questions',
  'ServerName', 'ToolName', 'Arguments', 'Uri',
];

const KNOWN_AGY_TOOLS = frozenSet([...schemas.keys(), ...BUILTIN_AGY_TOOLS]);
const KNOWN_TOOL_KEYS = frozenSet([...[...schemas.values()].flat(), ...BUILTIN_TOOL_KEYS]);

module.exports = { checkSnapshotTool, isSnapshotTool: name => schemas.has(name), KNOWN_AGY_TOOLS, KNOWN_TOOL_KEYS };
