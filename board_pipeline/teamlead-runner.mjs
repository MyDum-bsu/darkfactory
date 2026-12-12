// Managed intake is opt-in on the enrolled fleet project's operator policy:
// intake_mode: managed_dispatcher, teamlead: { owner_actor, arbiter_actor },
// policyDigest, projectMemory and decisionLedger.sqlitePath. Owner posts are roots
// in <repo_id>/requests (an optional allowed_paths label bounds every card).
// An authenticated arbiter posts there with decision=SPLIT and a
// verbatim_request_id pointing to the owner root, or replies to that root.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { checkChannel } from './board-stigmergy.mjs';
import { buildCodeContextMap } from './code-context.mjs';
import { policyDigestFor } from './config-compiler.mjs';
import { resolveIntakeMode } from './field-mode.mjs';
import { inside } from './fs-safe.mjs';
import { resolveHerdrSpace } from './herdr-spaces.mjs';
import { teamleadIntakePrompt } from './intake-prompt.mjs';
import { parseReviewTranscript } from './pi-transcript.mjs';
import { recordManagedIntake } from './telemetry.mjs';
import { createPilotSwitch } from './pilot-gate.mjs';
import { resolveMemoryStoreDir, resolveProjectMemory } from './project-memory.mjs';
import { verbatimOwnerRequestBlock } from './review-policy.mjs';
import { parseAllowedPaths } from './scope-fence.mjs';
import { extractInvariantContract } from './spec-audit.mjs';
import { readUnifiedDecisionSlice } from './unified-ledger.mjs';
import { scrubbedWorkerChildEnv } from './worker-runtime.mjs';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const actor = id => typeof id === 'string' && !!id.trim() && id.length <= 256;
const fail = code => { throw new Error(code); };

// No worker executor, shell tool, MCP, project extensions, or Board client is
// exposed to the model. Only the trusted wrapper writes stdout to a private
// scratch file (hc screen output is not a lossless structured transport).
export async function runProjectTeamlead(project, prompt, { docsPath, execFile = exec, signal } = {}) {
  // Defaults apply only when a setting is omitted entirely; any supplied
  // non-string value (including null) is a configuration error, not a default.
  const configuredProvider = project.policyData?.teamlead?.provider;
  const configuredModel = project.policyData?.teamlead?.model;
  const leadProvider = configuredProvider === undefined ? 'google' : configuredProvider;
  const leadModel = configuredModel === undefined ? 'gemini-4-neon' : configuredModel;
  if (!token(leadProvider) || !token(leadModel) ||
      /(?:claude|anthropic|sonnet|opus|opencode-go|zcode|(?:^|[-/.])sol(?:$|[-/.]))/i.test(leadProvider + '/' + leadModel)) {
    fail('teamlead_model_invalid');
  }
  const cwd = await realpath(project.repo_dir);
  const space = await resolveHerdrSpace({ ...project, repo_dir: cwd,
    herdrSpaceId: project.policyData?.route?.herdrSpaceId ?? project.herdrSpaceId }, { docsPath });
  const temp = await realpath(tmpdir());
  if (inside(cwd, temp) || inside(project.worktree, temp)) fail('teamlead_scratch_inside_project');
  const scratch = await mkdtemp(join(temp, 'df-teamlead-'));
  const output = join(scratch, 'transcript.jsonl');
  let sample;
  try {
    // The terminal metadata and process list need only the private file name.
    const input = join(scratch, 'request.txt');
    await writeFile(input, prompt, { mode: 0o600 });
    const argv = ['run', '--no-parent', '--no-notify', '--rm', '--timeout', '240', '--cwd', cwd,
      '--label', `herdr.space=${space}`, '--label', 'darkfactory.role=teamlead', '--',
      '/bin/sh', '-c', 'umask 077; exec "$@" > "$0"', output, 'timeout', '-k', '5s', '180s',
      'pi', '--print', '--mode', 'json', '--provider', leadProvider, '--model', leadModel, '--no-session', '--no-tools',
      '--no-mcp', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-approve', '--', `@${input}`];
    // Keep private terminal diagnostics out of dispatcher logs.
    sample = { journal: project.state, spec: { provider: leadProvider, model: leadModel },
      startedAt: Date.now(), bytes: Buffer.byteLength(prompt), completed: false };
    await execFile('hc', argv, { signal, timeout: 250_000, env: scrubbedWorkerChildEnv(process.env) })
      .catch(() => fail('teamlead_hc_failed'));
    const st = await lstat(output);
    if (!st.isFile() || st.nlink !== 1 || st.size > 16 * 1024 * 1024) fail('teamlead_output_invalid');
    let parsed;
    try { parsed = parseReviewTranscript(await readFile(output, 'utf8')); }
    catch { fail('teamlead_output_invalid'); }
    if (parsed.actual.provider !== leadProvider || parsed.actual.model !== leadModel) fail('teamlead_model_mismatch');
    const usedTool = parsed.events.some(e => {
      const message = e?.message ?? e?.data?.message;
      return (typeof e?.type === 'string' && e.type.startsWith('tool_execution_')) ||
        message?.role === 'toolResult' || (Array.isArray(message?.content) && message.content.some(p => p?.type === 'toolCall'));
    });
    if (parsed.seen.length !== 1 || parsed.toolsAdded?.length || usedTool) fail('teamlead_tools_forbidden');
    sample.usage = parsed.usage;
    let result;
    try { result = JSON.parse(parsed.finalText); } catch { fail('teamlead_plan_invalid'); }
    sample.completed = true;
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true });
    if (sample?.journal) {
      try {
        const dir = await realpath(sample.journal);
        if (dir !== sample.journal || [cwd, project.worktree, project.policyData?.handoffDir].some(p => inside(p, dir))) {
          fail('teamlead_journal_invalid');
        }
        await recordManagedIntake(sample);
      } catch { console.error('teamlead_meter_unavailable'); }
    }
  }
}

// Require topological order: a dependency can only name an earlier key in
// this batch. Model output supplies no labels, routing, IDs or owner quotes.
function boardCards(plan, policy, message, block, brief) {
  const { cards } = plan ?? {};
  if (!Array.isArray(cards) || !cards.length || cards.length > 100) fail('teamlead_plan_invalid');
  const keys = new Set();
  const fence = message.labels?.allowed_paths;
  const ceiling = fence === undefined ? null : parseAllowedPaths(fence);
  return cards.map(card => {
    if (!card || Object.keys(card).some(k => !['key', 'text', 'needs', 'allowed_paths', 'invariant'].includes(k)) ||
        !token(card.key) || card.key.length > 64 || keys.has(card.key) ||
        typeof card.text !== 'string' || !card.text.trim() || !Array.isArray(card.needs) ||
        card.needs.length > 20 || new Set(card.needs).size !== card.needs.length ||
        !card.needs.every(dep => keys.has(dep))) fail('teamlead_plan_invalid');
    const allowed = card.allowed_paths ?? fence;
    const paths = parseAllowedPaths(allowed);
    if (allowed.length > 256 || (ceiling && paths.some(path => !ceiling.some(limit =>
      path === limit || (limit.endsWith('/') && path.startsWith(limit)))))) fail('teamlead_scope_invalid');
    keys.add(card.key);
    if (card.invariant !== undefined && (!card.invariant || typeof card.invariant !== 'object' ||
        Object.keys(card.invariant).some(k => !['property', 'domain', 'oracle', 'tests'].includes(k)))) {
      fail('teamlead_invariant_invalid');
    }
    const proof = card.invariant === undefined ? '' :
      '\n\n```invariant-spec\n' + JSON.stringify(card.invariant) + '\n```';
    const text = `${card.text}${proof}\n\n${block}`;
    // Validate the same composite the queue writer will later consume.
    if (!extractInvariantContract(brief + '\n\n' + text).ok) fail('teamlead_invariant_invalid');
    if (text.length > 10_000) fail('teamlead_card_too_long'); // never truncate the original
    return { key: card.key, text, needs: card.needs.map(key => ({ key })), noSync: true,
      labels: { [policy.label.key]: policy.label.value, repo_id: policy.route.repoId,
        profile_id: policy.route.checkProfile, finish: 'verified', policy_digest: policy.policyDigest,
        allowed_paths: allowed, verbatim_request_id: message.id, spec_digest: digest(text) } };
  });
}

async function projectKnowledge(project) {
  const { repo_id: projectId, policyData: policy } = project;
  const dbPath = policy.decisionLedger?.sqlitePath ?? process.env.DF_UNIFIED_LEDGER_DB;
  const storeDir = resolveMemoryStoreDir({ policy: policy.projectMemory });
  const workspaces = [project.repo_dir, project.worktree, policy.handoffDir].filter(Boolean);
  if (!dbPath || await realpath(dbPath) !== dbPath || workspaces.some(dir => inside(dir, dbPath))) {
    fail('teamlead_ledger_path_invalid');
  }
  if (!storeDir || await realpath(storeDir) !== storeDir || workspaces.some(dir => inside(dir, storeDir) || inside(storeDir, dir))) {
    fail('teamlead_memory_path_invalid');
  }
  return {
    memory: await resolveProjectMemory({ projectId, storeDir, worktree: project.repo_dir }),
    decisions: readUnifiedDecisionSlice({ projectId, dbPath }),
  };
}

// Digest of record for card labels: an explicit pin stays strict, an enrolled
// resolvedPolicyDigest is accepted when valid, and otherwise the digest is
// derived from the pinned operator files. Anything missing or malformed fails
// closed before a single event is processed.
async function resolveTeamleadPolicyDigest(policy) {
  const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  // Only an omitted (undefined) explicit pin permits fallback: any supplied
  // value, including null, is validated strictly and rejects when malformed.
  if (policy.policyDigest !== undefined) {
    if (!hex(policy.policyDigest)) fail('teamlead_policy_invalid');
    return policy.policyDigest;
  }
  // The enrolled resolvedPolicyDigest is used when it is valid 64-hex; a
  // malformed or absent value is simply not usable and resolution falls
  // through to the operator files.
  if (hex(policy.resolvedPolicyDigest)) return policy.resolvedPolicyDigest;
  const { brief, reviewPrompt, reviewGate } = policy;
  if (![brief, reviewPrompt, reviewGate].every(path => typeof path === 'string' && path.trim())) {
    fail('teamlead_policy_invalid');
  }
  try {
    // routes.json beside the review gate is a required digest input, exactly as
    // in the controller and enqueue paths: substituting empty routes for a
    // missing file would mint a digest no controller ever shares, so the cards
    // could never be admitted — fail fast instead of publishing dead labels.
    const [briefBytes, promptBytes, gateBytes, routesText] =
      await Promise.all([...([brief, reviewPrompt, reviewGate].map(path => readFile(path))),
        readFile(join(dirname(reviewGate), 'routes.json'), 'utf8')]);
    const routes = JSON.parse(routesText);
    return policyDigestFor({ policy, brief: briefBytes, reviewPrompt: promptBytes, reviewGate: gateBytes, routes }).primary;
  } catch {
    fail('teamlead_policy_invalid');
  }
}

// Bounded, read-only repository orientation for the decomposition prompt.
// Fail-open: an unreadable or non-code repository simply yields no map.
function teamleadCodeContext(repoRoot, fence) {
  try {
    return buildCodeContextMap({ repoRoot, allowedPaths: fence ? parseAllowedPaths(fence) : ['.'],
      compact: true, maxFiles: 30, maxChars: 6000 }).summary;
  } catch {
    return '';
  }
}

// Single project's Board long-poll subscription, independent of ready-card
// polls and writer capacity. A batch ID is also its durable Board receipt:
// replay (including after a lost POST reply) does not invoke the lead again.
export async function watchProjectRequests(project, { signal, docsPath, execFile, fetchImpl = fetch } = {}) {
  const policy = project.policyData;
  if (resolveIntakeMode(policy) !== 'managed_dispatcher') return;
  const lead = policy.teamlead;
  const channel = checkChannel(project.channel);
  if (!token(project.repo_id) || policy.route?.repoId !== project.repo_id ||
      channel !== policy.channel || !actor(lead?.owner_actor) || !actor(lead.arbiter_actor) ||
      lead.owner_actor === lead.arbiter_actor || policy.route.finish !== 'verified') fail('teamlead_policy_invalid');
  const readBrief = async () => {
    if (policy.brief === undefined) return '';
    if (typeof policy.brief !== 'string' || !policy.brief ||
        [project.repo_dir, project.worktree, policy.handoffDir].some(dir => inside(dir, policy.brief)) ||
        await realpath(policy.brief).catch(() => null) !== policy.brief || !(await lstat(policy.brief)).isFile()) {
      fail('teamlead_policy_invalid');
    }
    return readFile(policy.brief, 'utf8');
  };
  const brief = await readBrief();
  const policyDigest = await resolveTeamleadPolicyDigest(policy);
  const requests = checkChannel(`${project.repo_id}/requests`);
  const checkSwitch = await createPilotSwitch(policy.pilot.killSwitch);
  async function guard() {
    signal?.throwIfAborted();
    if (await readFile(project.policy, 'utf8') !== project.bytes || await readBrief() !== brief) fail('fleet_policy_changed');
    await checkSwitch();
  }
  async function board(path, { body, missingBatch = false } = {}) {
    const res = await fetchImpl(`${policy.boardUrl}${path}`, { redirect: 'error', method: body ? 'POST' : 'GET',
      signal: AbortSignal.any([AbortSignal.timeout(35_000), ...(signal ? [signal] : [])]),
      headers: { 'content-type': 'application/json', accept: 'application/json',
        'x-board-can': `${requests}=read;${channel}=read,post,label`,
        ...(process.env.BOARD_PROFILE ? { 'x-board-profile': process.env.BOARD_PROFILE } : {}),
        ...(process.env.BOARD_TOKEN ? { authorization: `Bearer ${process.env.BOARD_TOKEN}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (missingBatch && res.status === 404 && (await res.json()).error?.code === 'batch_not_found') return undefined;
    if (!res.ok) fail(`teamlead_board_http_${res.status}`);
    return res.json();
  }
  let after = '0';
  while (!signal?.aborted) {
    const page = await board(`/events?${new URLSearchParams({ channel: requests, after, wait: '25' })}`);
    if (!Array.isArray(page.events) || !token(page.cursor)) fail('teamlead_events_invalid');
    for (const { type, message: trigger } of page.events) {
      if (type !== 'message.posted' || trigger?.channel !== requests || trigger.deleted) continue;
      const split = trigger.by?.actor === lead.arbiter_actor && trigger.labels?.decision === 'SPLIT';
      if (!split && (trigger.re !== null || trigger.by?.actor !== lead.owner_actor ||
          typeof trigger.text !== 'string' || !trigger.text.trim())) continue; // e.g. attachment-only post
      if (!token(trigger.id)) fail('teamlead_event_invalid');
      await guard();
      const batch = digest(JSON.stringify(['teamlead', project.repo_id, channel, trigger.id]));
      const existing = await board(`/tasks/batch/${batch}`, { missingBatch: true });
      if (existing !== undefined) {
        if (!Array.isArray(existing?.tasks) || !existing.tasks.length || existing.tasks.some(t => t.channel !== channel)) {
          fail('teamlead_batch_invalid');
        }
        continue;
      }
      let owner = trigger;
      if (split) {
        const id = trigger.labels.verbatim_request_id ?? trigger.re;
        if (!token(id) || (trigger.re !== null && id !== trigger.re)) fail('verbatim_request_invalid');
        owner = (await board(`/messages/${encodeURIComponent(id)}?limit=1`)).message;
        if (owner?.id !== id || owner.channel !== requests || owner.by?.actor !== lead.owner_actor ||
            owner.re !== null || owner.deleted || owner.editedAt) fail('verbatim_request_invalid');
      }
      const block = verbatimOwnerRequestBlock({ verbatim_request_id: owner.id, verbatim_owner_quote: owner.text });
      const fence = owner.labels?.allowed_paths;
      if (fence !== undefined) parseAllowedPaths(fence);
      const inherited = extractInvariantContract(brief + '\n\n' + block);
      if (!inherited.ok && inherited.reason !== 'invariant_spec_missing') fail('teamlead_invariant_invalid');
      const prompt = teamleadIntakePrompt({ inheritedInvariant: inherited.ok, requestBlock: block, splitContext: split && trigger.text, fence,
        codeContext: teamleadCodeContext(project.repo_dir, fence), ...await projectKnowledge(project) });
      const plan = await runProjectTeamlead(project, prompt, { docsPath, execFile, signal });
      const tasks = boardCards(plan, { ...policy, policyDigest }, owner, block, brief);
      await guard();
      const receipt = await board('/tasks/batch', { body: { channel, id: batch, tasks } });
      if (receipt?.tasks?.length !== tasks.length || !receipt.tasks.every(t => t.channel === channel)) {
        fail('teamlead_batch_invalid');
      }
    }
    after = page.cursor;
  }
}
