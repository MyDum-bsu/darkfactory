// Deterministic failure taxonomy and task quarantine engine (DF-REL-02).
// Unknown or malformed reasons always fail closed to hard_hold (0 retries).

export const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_MAX_ENVELOPE_RETRIES = 1;

const HARD_HOLD_EXACT = new Set([
  'tamper_detected',
  'tamper_gate_failed',
  'tamper_sha_mismatch',
  'tamper_port_missing',
  'test_deleted',
  'test_file_deleted',
  'file_type_changed',
  'test_skipped',
  'assertion_weakened',
  'gate_bypass',
  'secret_leak',
  'scope_fence_violation',
  'scope_violation',
  'allowed_paths_violation',
  'provider_auth_or_billing',
  'auth_failed',
  'billing_exhausted',
  'invalid_api_key',
  'preflight_disk_low',
  'preflight_branch_drift',
  'preflight_base_broken',
  'preflight_invalid_input',
  'branch_drift_detected',
  'deploy_red_stop_blocked',
  'owner_answer_required',
  'owner_approval_required',
  'release_not_authorized',
  'route_not_authorized',
  'pilot_stopped',
  'lease_lost',
  'lease_lost_before_spawn',
  'lease_lost_before_feedback',
  'lease_expired_during_transient_renewal_failure',
  'lease_renewal_transient_failures_exhausted',
  'checkpoint_drift',
  'l2_checkpoint_drift',
  'question_resume_checkpoint_drift',
  'review_profile_mismatch',
  'spawn_outcome_unconfirmed_quarantine',
  'fresh_rework_unconfirmed',
  'reclaim_outcome_unconfirmed',
  'resume_outcome_unconfirmed',
  'scope_receipt_unconfirmed',
  'deploy_release_port_missing',
]);

const TRANSIENT_EXACT = new Set([
  'provider_transient',
  'provider_quota_exhausted',
  'quota_exhausted',
  'rate_limited',
  'rate_limit',
  'http_429',
  'http_502',
  'http_503',
  'http_504',
  'upstream_empty_response',
  'upstream_timeout',
  'network_timeout',
  'network_error',
  'econnreset',
  'etimedout',
  'econnrefused',
  'socket_hang_up',
  'spot_preemption',
  'worker_crashed',
  'worker_timeout',
  'session_lost',
  'hc_transient',
  'transient_stop_interrupted',
  'verify_interrupted',
  'lease_renewal_transient',
  'board_unavailable',
  'board_timeout',
  'preflight_provider_unavailable',
  'l3_runner_failed',
]);

const ENVELOPE_REWORK_EXACT = new Set([
  'envelope_invalid',
  'envelope_missing',
  'invalid_envelope',
  'missing_envelope',
  'malformed_envelope',
  'handoff_invalid',
  'handoff_missing',
  'invalid_handoff',
  'missing_handoff',
  'submission_notes_invalid',
  'missing_evidence',
  'mandatory_proof_failed',
  'fresh_base_conflict',
  'completed_sha_not_confirmed',
  'no_commit',
  'l1_failed',
  'l2_rework',
  'l2_rejected',
  'l3_failed',
  'l3_visual_failed',
  'l3_console_error',
  'l3_horizontal_overflow',
  'l3_raw_math_leak',
  'l3_asset_failed',
  'l3_custom_assertion_failed',
  'test_failed',
  'real_test_failed',
  'lint_failed',
  'typecheck_failed',
  'build_failed',
]);

const HARD_HOLD_PREFIXES = Object.freeze([
  'tamper_',
  'scope_fence_',
  'pilot_',
  'deploy_red_stop',
]);

const TRANSIENT_PREFIXES = Object.freeze([
  'provider_transient:',
  'network_',
  'transient_',
  'upstream_',
]);

const ENVELOPE_PREFIXES = Object.freeze([
  'envelope_',
  'handoff_',
  'l2_rework:',
  'rework:',
]);

function normalizeId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !/[\x00-\x1f\x7f]/.test(trimmed)) return trimmed;
  }
  return null;
}

export function classifyFailureAction(reason) {
  if (typeof reason !== 'string') {
    return { action: 'hard_hold', maxRetries: 0, reason: 'invalid_reason' };
  }
  const normalized = reason.trim().toLowerCase();
  if (normalized.length === 0) {
    return { action: 'hard_hold', maxRetries: 0, reason: 'empty_reason' };
  }

  if (HARD_HOLD_EXACT.has(normalized) || HARD_HOLD_PREFIXES.some(p => normalized.startsWith(p))) {
    return { action: 'hard_hold', maxRetries: 0, reason: normalized };
  }

  if (TRANSIENT_EXACT.has(normalized) || TRANSIENT_PREFIXES.some(p => normalized.startsWith(p))) {
    return { action: 'transient_retry', maxRetries: DEFAULT_MAX_TRANSIENT_RETRIES, reason: normalized };
  }

  if (ENVELOPE_REWORK_EXACT.has(normalized) || ENVELOPE_PREFIXES.some(p => normalized.startsWith(p))) {
    return { action: 'envelope_rework', maxRetries: DEFAULT_MAX_ENVELOPE_RETRIES, reason: normalized };
  }

  return { action: 'hard_hold', maxRetries: 0, reason: normalized };
}

export function shouldQuarantineTask({
  taskId,
  reason,
  retryCount,
  maxTransientRetries = DEFAULT_MAX_TRANSIENT_RETRIES,
} = {}) {
  const id = normalizeId(taskId);
  const classification = classifyFailureAction(reason);

  if (id === null ||
      !Number.isSafeInteger(retryCount) || retryCount < 0 ||
      !Number.isSafeInteger(maxTransientRetries) || maxTransientRetries < 0) {
    return {
      quarantine: true,
      taskId: id,
      action: 'hard_hold',
      reason: id === null ? 'invalid_task_id' : 'invalid_retry_parameters',
      retryCount: Number.isSafeInteger(retryCount) ? retryCount : -1,
      maxRetries: 0,
    };
  }

  if (classification.action === 'hard_hold') {
    return {
      quarantine: true,
      taskId: id,
      action: classification.action,
      reason: classification.reason,
      retryCount,
      maxRetries: 0,
    };
  }

  const limit = classification.action === 'transient_retry'
    ? maxTransientRetries
    : classification.maxRetries;

  return {
    quarantine: retryCount >= limit,
    taskId: id,
    action: classification.action,
    reason: classification.reason,
    retryCount,
    maxRetries: limit,
  };
}

export function filterRunnableTasks({ tasks = [], quarantinedIds = [], allowExternalDeps = false } = {}) {
  if (!Array.isArray(tasks)) {
    throw new TypeError('tasks_invalid');
  }
  if (!(quarantinedIds instanceof Set) && !Array.isArray(quarantinedIds)) {
    throw new TypeError('quarantined_ids_invalid');
  }

  const allowExternal = allowExternalDeps === true;
  const quarantinedSet = new Set();
  for (const rawId of quarantinedIds) {
    const id = normalizeId(rawId);
    if (id !== null) quarantinedSet.add(id);
  }

  const taskById = new Map();
  const invalidTaskIds = new Set();
  const normalizedTasks = [];
  for (const task of tasks) {
    const isObj = task !== null && typeof task === 'object' && !Array.isArray(task);
    const id = isObj ? normalizeId(task.id ?? task.task_id) : null;
    const rawNeeds = isObj ? (task.needs === undefined ? [] : task.needs) : null;
    let validNeeds = Array.isArray(rawNeeds);
    let needs = null;
    if (validNeeds) {
      needs = [];
      for (let i = 0; i < rawNeeds.length; i++) {
        if (!Object.hasOwn(rawNeeds, i)) {
          validNeeds = false;
          needs = null;
          break;
        }
        const dep = normalizeId(rawNeeds[i]);
        if (dep === null) {
          validNeeds = false;
          needs = null;
          break;
        }
        needs.push(dep);
      }
    }
    const entry = { task, id, needs, valid: isObj && id !== null && validNeeds };
    normalizedTasks.push(entry);
    if (!entry.valid) {
      if (id !== null) invalidTaskIds.add(id);
    } else if (taskById.has(id)) {
      invalidTaskIds.add(id);
    } else {
      taskById.set(id, entry);
    }
  }

  // Memoize transitive blockers for each valid task id.
  // Returns sorted array of root blocking ids or deterministic blocker tags.
  const blockersCache = new Map();

  function resolveBlockers(id, stack) {
    if (blockersCache.has(id)) return blockersCache.get(id);
    if (quarantinedSet.has(id)) return [id];
    if (invalidTaskIds.has(id)) return ['invalid_task_dependency'];

    const entry = taskById.get(id);
    if (!entry) return allowExternal ? [] : ['missing_dependency'];
    if (!entry.valid) return ['invalid_task_dependency'];

    if (stack.has(id)) return ['dependency_cycle'];
    stack.add(id);

    const found = new Set();
    for (const dep of entry.needs) {
      if (quarantinedSet.has(dep)) {
        found.add(dep);
      } else if (invalidTaskIds.has(dep)) {
        found.add('invalid_task_dependency');
      } else if (stack.has(dep)) {
        found.add('dependency_cycle');
      } else if (taskById.has(dep)) {
        for (const root of resolveBlockers(dep, stack)) {
          found.add(root);
        }
      } else if (!allowExternal) {
        found.add('missing_dependency');
      }
    }

    stack.delete(id);
    const sorted = [...found].sort();
    // Only cache when not currently inside an active cycle traversal.
    if (stack.size === 0 || !sorted.includes('dependency_cycle')) {
      blockersCache.set(id, sorted);
    }
    return sorted;
  }

  const runnable = [];
  const blocked = [];
  const quarantined = [];
  const blockedBy = {};

  for (const entry of normalizedTasks) {
    if (!entry.valid || invalidTaskIds.has(entry.id)) {
      blocked.push(entry.task);
      if (entry.id !== null) blockedBy[entry.id] = ['invalid_task_dependency'];
      continue;
    }
    if (quarantinedSet.has(entry.id)) {
      quarantined.push(entry.task);
      continue;
    }
    const blockers = resolveBlockers(entry.id, new Set());
    if (blockers.length > 0) {
      blocked.push(entry.task);
      blockedBy[entry.id] = blockers;
    } else {
      runnable.push(entry.task);
    }
  }

  return { runnable, blocked, quarantined, blockedBy };
}
