// The dispatcher and the offline cutover must agree on the exact same
// project, slot and channel. No service operations or Board credentials here.
import { parseDocument } from 'yaml';
import { checkChannel } from '../board_pipeline/board-stigmergy.mjs';
import { calculateSlotCapacity } from '../board_pipeline/dispatcher.mjs';
import { inside } from '../board_pipeline/fs-safe.mjs';

const fail = code => { throw new Error(code); };
const id = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(v);
const overlaps = (a, b) => inside(a, b) || inside(b, a);
function fields(object, allowed) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).some(k => !allowed.includes(k))) fail('fleet_config_invalid');
}

export function parseFleetRegistration(bytes) {
  const doc = parseDocument(bytes, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) fail('fleet_yaml_invalid');
  const cfg = doc.toJS({ maxAliasCount: 0 });
  fields(cfg, ['projects', 'pool', 'intervalMs']);
  const { projects, pool = {}, intervalMs = 5000 } = cfg;
  fields(pool, ['minSlots', 'maxSlots', 'memoryPerSlotMiB', 'cpuOversubscription']);
  calculateSlotCapacity({ availableMemoryBytes: 0, cpuCount: 0 }, pool);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 250 || intervalMs > 2 ** 31 - 1 ||
      !Array.isArray(projects) || !projects.length) fail('fleet_config_invalid');
  for (const p of projects) {
    fields(p, ['repo_id', 'repo_dir', 'herdr_space_name', 'channel', 'policy', 'state', 'worktree']);
    checkChannel(p.channel);
    if (!id(p.repo_id) || typeof p.herdr_space_name !== 'string' || !p.herdr_space_name.trim()) {
      fail('fleet_project_invalid');
    }
  }
  return { projects, pool, intervalMs };
}

export function matchesRegistration(p, policy) {
  return Boolean(policy && typeof policy === 'object' && !Array.isArray(policy) &&
    policy.channel === p.channel && policy.route?.repoId === p.repo_id &&
    policy.route.taskId === undefined && policy.route.worktree === p.worktree &&
    policy.bb?.provider && policy.bb.model && policy.pilot?.killSwitch);
}

export function fleetReservedPaths(path, enrolled) {
  // No aliasing across registrations, including controller state or submission
  // inboxes placed under another project's writable checkout.
  const reserved = enrolled.flatMap(p => [p.worktree, p.state, p.policyData.handoffDir]);
  const allWritable = [...reserved, ...enrolled.map(p => p.repo_dir)];
  const operatorFiles = [path, ...enrolled.flatMap(p => [
    p.policy, ...(p.policyData.roleRoutingPath ? [p.policyData.roleRoutingPath] : []),
  ])];
  if (new Set(enrolled.map(p => p.repo_id)).size !== enrolled.length ||
      new Set(enrolled.map(p => p.repo_dir)).size !== enrolled.length ||
      reserved.some((dir, i) => reserved.slice(i + 1).some(other => overlaps(dir, other)) ||
        enrolled.some(p => overlaps(dir, p.repo_dir))) ||
      allWritable.some(dir => operatorFiles.some(file => inside(dir, file)))) {
    fail('fleet_paths_overlap');
  }
  return Object.freeze([...new Set(allWritable)]);
}
