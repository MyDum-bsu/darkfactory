import { types as utilTypes } from 'node:util';
import { serialize as v8Serialize } from 'node:v8';
import { canonicalDigest } from './subject.mjs';
import { isReleaseTarget, ReleaseDenied } from './release-contract.mjs';

export const DEPLOY_TARGET_MODES = Object.freeze(['program', 'executor', 'surface']);
export const ALWAYS_OWNER = 'ALWAYS_OWNER';

const TARGET_MODES = new Set(DEPLOY_TARGET_MODES);
const STATE_PHASES = new Set(['verify', 'repair_ticketing', 'repair_pending', 'rolling_back', 'rolled_back', 'deployed']);
const TICKET_STATUSES = new Set(['open', 'fixed', 'failed']);
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/;
const RUNNER_MARK = Symbol('darkfactory.deploy-runner');

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validSha = value => typeof value === 'string' && SHA.test(value);
const validDigest = value => typeof value === 'string' && DIGEST.test(value);
const validId = value => typeof value === 'string' && ID.test(value);

function exactKeys(value, keys) {
  if (!plain(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function deny(code, options) {
  throw new ReleaseDenied(code, options);
}

function validateDeployment(deployment) {
  if (!exactKeys(deployment, ['schema', 'target', 'candidate_sha', 'previous_live_sha', 'green_stamp']) ||
      deployment.schema !== 'darkfactory.deploy-train.v1' ||
      !exactKeys(deployment.target, ['mode', 'id']) ||
      !TARGET_MODES.has(deployment.target.mode) || !validId(deployment.target.id) ||
      !validSha(deployment.candidate_sha) || !validSha(deployment.previous_live_sha) ||
      deployment.candidate_sha === deployment.previous_live_sha ||
      !exactKeys(deployment.green_stamp, ['schema', 'sha', 'subject_digest']) ||
      deployment.green_stamp.schema !== 'darkfactory.green-stamp.v1' ||
      deployment.green_stamp.sha !== deployment.candidate_sha ||
      !validDigest(deployment.green_stamp.subject_digest)) {
    deny('deploy_plan_invalid');
  }
  return deployment;
}

function validateConfig(config) {
  if (!exactKeys(config, ['targetMode', 'effects', 'repairTickets', 'criticalAlerts']) ||
      !TARGET_MODES.has(config.targetMode) ||
      !exactKeys(config.effects, ['dbSchemaMigration', 'irreversibleExternal']) ||
      typeof config.effects.dbSchemaMigration !== 'boolean' ||
      typeof config.effects.irreversibleExternal !== 'boolean' ||
      !exactKeys(config.repairTickets, ['create', 'status']) ||
      typeof config.repairTickets.create !== 'function' || typeof config.repairTickets.status !== 'function' ||
      !exactKeys(config.criticalAlerts, ['notify']) || typeof config.criticalAlerts.notify !== 'function') {
    deny('deploy_config_invalid');
  }
  return {
    targetMode: config.targetMode,
    effects: Object.freeze({ ...config.effects }),
    repairTickets: Object.freeze({ ...config.repairTickets }),
    criticalAlerts: Object.freeze({ ...config.criticalAlerts }),
  };
}

function validFailure(failure) {
  return exactKeys(failure, ['reason', 'live_sha', 'detail']) &&
    ['live_sha_mismatch', 'smoke_red', 'repair_ticket_failed'].includes(failure.reason) &&
    (failure.live_sha === null || validSha(failure.live_sha)) &&
    (failure.detail === null || (typeof failure.detail === 'string' && failure.detail.length <= 500));
}

function validEffectRef(value) {
  return exactKeys(value, ['key', 'id']) && validDigest(value.key) &&
    (value.id === null || validId(value.id));
}

function validateState(state, deploymentDigest) {
  if (!exactKeys(state, ['schema', 'deployment_digest', 'phase', 'failure_count', 'failure', 'repair_ticket', 'critical_alert']) ||
      state.schema !== 'darkfactory.deploy-state.v1' || !STATE_PHASES.has(state.phase) ||
      !Number.isSafeInteger(state.failure_count) || state.failure_count < 0 || state.failure_count > 2 ||
      (state.failure !== null && !validFailure(state.failure)) ||
      (state.repair_ticket !== null && !validEffectRef(state.repair_ticket)) ||
      (state.critical_alert !== null && !validEffectRef(state.critical_alert))) {
    deny('deploy_state_invalid');
  }
  const ticketAcked = state.repair_ticket !== null && state.repair_ticket.id !== null;
  const alertAcked = state.critical_alert !== null && state.critical_alert.id !== null;
  const coherent =
    (state.phase === 'verify' && state.failure_count === 0 && state.failure === null &&
      state.repair_ticket === null && state.critical_alert === null) ||
    (state.phase === 'repair_ticketing' && state.failure_count === 1 && state.failure !== null &&
      state.repair_ticket?.id === null && state.critical_alert === null) ||
    (state.phase === 'repair_pending' && state.failure_count === 1 && state.failure !== null &&
      ticketAcked && state.critical_alert === null) ||
    (state.phase === 'rolling_back' && state.failure_count === 2 && state.failure !== null &&
      ticketAcked) ||
    (state.phase === 'rolled_back' && state.failure_count === 2 && state.failure !== null &&
      ticketAcked && alertAcked) ||
    (state.phase === 'deployed' && state.failure_count <= 1 &&
      (state.failure_count === 0 ? state.failure === null && state.repair_ticket === null
        : state.failure !== null && ticketAcked) && state.critical_alert === null);
  if (!coherent) deny('deploy_state_invalid');
  if (state.deployment_digest !== deploymentDigest) deny('deploy_state_mismatch');
  return state;
}

function initialState(deploymentDigest) {
  return {
    schema: 'darkfactory.deploy-state.v1',
    deployment_digest: deploymentDigest,
    phase: 'verify',
    failure_count: 0,
    failure: null,
    repair_ticket: null,
    critical_alert: null,
  };
}

function validatePort(port) {
  if (!exactKeys(port, ['readLiveSha', 'verify', 'rollback']) ||
      typeof port.readLiveSha !== 'function' || typeof port.verify !== 'function' || typeof port.rollback !== 'function') {
    deny('deploy_port_invalid');
  }
  return port;
}

function validateRunInput(input) {
  if (!plain(input)) deny('deploy_input_invalid');
  const required = ['deployment', 'port', 'persist'];
  const optional = ['state', 'onVerified', 'authorize'];
  for (const key of required) if (!Object.hasOwn(input, key)) deny('deploy_input_invalid');
  for (const key of Object.keys(input)) {
    if (![...required, ...optional].includes(key)) deny('deploy_input_invalid');
  }
  if (typeof input.persist !== 'function' ||
      (input.onVerified !== undefined && typeof input.onVerified !== 'function') ||
      (input.authorize !== undefined && typeof input.authorize !== 'function')) deny('deploy_input_invalid');
  return input;
}

function copyState(state) {
  return structuredClone(state);
}

function effectId(value, code) {
  const id = typeof value === 'string' ? value : value?.id;
  if (!validId(id)) deny(code);
  return id;
}

function failureEvidence(reason, liveSha, detail = null) {
  const failure = { reason, live_sha: liveSha, detail };
  if (!validFailure(failure)) deny('deploy_failure_evidence_invalid');
  return failure;
}

function ticketPayload(deployment, state) {
  return {
    schema: 'darkfactory.deploy-self-repair-ticket.v1',
    key: state.repair_ticket.key,
    severity: 'high',
    attempt_limit: 1,
    target: { ...deployment.target },
    candidate_sha: deployment.candidate_sha,
    previous_live_sha: deployment.previous_live_sha,
    deployment_digest: state.deployment_digest,
    failure: { ...state.failure },
  };
}

function alertPayload(deployment, state, rollbackStatus) {
  return {
    schema: 'darkfactory.deploy-critical-alert.v1',
    key: canonicalDigest({ type: 'deploy-critical-alert', deployment_digest: state.deployment_digest }),
    severity: 'critical',
    target: { ...deployment.target },
    candidate_sha: deployment.candidate_sha,
    previous_live_sha: deployment.previous_live_sha,
    deployment_digest: state.deployment_digest,
    failure_count: state.failure_count,
    failure: { ...state.failure },
    repair_ticket: state.repair_ticket ? { ...state.repair_ticket } : null,
    rollback_status: rollbackStatus,
  };
}

async function readLiveSha(port, deployment) {
  let liveSha;
  try {
    liveSha = await port.readLiveSha(deployment);
  } catch (cause) {
    if (cause instanceof ReleaseDenied) throw cause;
    deny('deploy_live_read_unconfirmed', { cause });
  }
  if (!validSha(liveSha)) deny('deploy_live_sha_invalid');
  return liveSha;
}

function validateProof(proof, deployment) {
  const detail = proof?.detail;
  if (!plain(proof) || typeof proof.ok !== 'boolean' || proof.sha !== deployment.candidate_sha ||
      (proof.digest !== undefined && !validDigest(proof.digest)) ||
      (detail !== undefined && (typeof detail !== 'string' || detail.length > 500))) {
    deny('deploy_verify_proof_invalid');
  }
  return { ...proof, detail: detail ?? null };
}

export function createDeployRunner(config) {
  const runnerConfig = validateConfig(config);
  const ownerStop = runnerConfig.effects.dbSchemaMigration || runnerConfig.effects.irreversibleExternal;

  function checkedDeployment(deployment) {
    validateDeployment(deployment);
    if (deployment.target.mode !== runnerConfig.targetMode) deny('deploy_plan_invalid');
    return deployment;
  }

  function ownerRequired(deployment) {
    checkedDeployment(deployment);
    return ownerStop;
  }

  function ownerReceipt(deployment) {
    const reasons = [
      ...(runnerConfig.effects.dbSchemaMigration ? ['db_schema_migration'] : []),
      ...(runnerConfig.effects.irreversibleExternal ? ['irreversible_external'] : []),
    ];
    return {
      schema: 'darkfactory.deploy-owner-stop.v1',
      owner_gate: ALWAYS_OWNER,
      target: { ...deployment.target },
      candidate_sha: deployment.candidate_sha,
      previous_live_sha: deployment.previous_live_sha,
      reasons,
    };
  }

  function deploymentForRelease({ plan, greenStamp } = {}) {
    if (!plain(plan) || !validSha(plan.sha) || !isReleaseTarget(plan.target) ||
        !validSha(plan.previous?.sha) || !validSha(greenStamp?.evidence?.sha) ||
        !validDigest(greenStamp.evidence.subject_digest)) {
      deny('deploy_release_plan_invalid');
    }
    return validateDeployment({
      schema: 'darkfactory.deploy-train.v1',
      target: { mode: runnerConfig.targetMode, id: plan.target },
      candidate_sha: plan.sha,
      previous_live_sha: plan.previous.sha,
      green_stamp: {
        schema: 'darkfactory.green-stamp.v1',
        sha: greenStamp.evidence.sha,
        subject_digest: greenStamp.evidence.subject_digest,
      },
    });
  }

  async function run(input) {
    validateRunInput(input);
    const deployment = checkedDeployment(input.deployment);
    if (ownerStop) {
      return { status: 'owner_required', owner_gate: ALWAYS_OWNER, receipt: ownerReceipt(deployment), state: null };
    }
    const port = validatePort(input.port);
    const deploymentDigest = canonicalDigest(deployment);
    let state = input.state == null ? initialState(deploymentDigest) : validateState(input.state, deploymentDigest);
    const persistState = async next => {
      const checked = validateState(next, deploymentDigest);
      await input.persist(copyState(checked));
      state = copyState(checked);
      return state;
    };
    const authorize = async () => {
      if (input.authorize) await input.authorize();
    };

    async function createRepairTicket(current) {
      const ticket = ticketPayload(deployment, current);
      await authorize();
      let ack;
      try {
        ack = await runnerConfig.repairTickets.create(ticket);
      } catch (cause) {
        if (cause instanceof ReleaseDenied) throw cause;
        deny('deploy_repair_ticket_unconfirmed', { cause });
      }
      const id = effectId(ack, 'deploy_repair_ticket_invalid');
      const next = { ...current, phase: 'repair_pending', repair_ticket: { key: ticket.key, id } };
      await persistState(next);
      return { status: 'repair_pending', state: next, ticket: { ...ticket, id } };
    }

    async function rollbackCritical(current) {
      async function attemptRollback() {
        const before = await readLiveSha(port, deployment);
        if (before === deployment.previous_live_sha) return 'confirmed';
        if (before !== deployment.candidate_sha) return 'refused_live_drift';
        await authorize();
        await port.rollback(deployment);
        const after = await readLiveSha(port, deployment);
        return after === deployment.previous_live_sha ? 'confirmed' : 'failed';
      }

      let rollbackStatus;
      let rollbackCause = null;
      try {
        rollbackStatus = await attemptRollback();
      } catch (cause) {
        rollbackStatus = 'unconfirmed';
        rollbackCause = cause;
      }

      const alert = alertPayload(deployment, current, rollbackStatus);
      let alertRef = current.critical_alert;
      if (alertRef === null) {
        await authorize();
        let ack;
        try {
          ack = await runnerConfig.criticalAlerts.notify(alert);
        } catch (cause) {
          if (cause instanceof ReleaseDenied) throw cause;
          deny('deploy_critical_alert_unconfirmed', { cause });
        }
        alertRef = { key: alert.key, id: effectId(ack, 'deploy_critical_alert_invalid') };
      }
      const alerted = { ...current, critical_alert: alertRef };
      await persistState(alerted);
      const receipt = { ...alert, alert_id: alertRef.id };
      if (rollbackStatus === 'confirmed') {
        const terminal = { ...alerted, phase: 'rolled_back' };
        await persistState(terminal);
        return { status: 'rolled_back', state: terminal, alert: receipt };
      }
      const code = rollbackStatus === 'refused_live_drift' ? 'deploy_rollback_live_drift'
        : rollbackStatus === 'failed' ? 'deploy_rollback_failed'
        : 'deploy_rollback_unconfirmed';
      const error = new ReleaseDenied(code, rollbackCause ? { cause: rollbackCause } : undefined);
      error.deployAlert = receipt;
      error.deployState = alerted;
      throw error;
    }

    async function recordFailure(current, failure) {
      const failureCount = current.failure_count + 1;
      if (failureCount > 2) deny('deploy_state_invalid');
      if (failureCount === 1) {
        const key = canonicalDigest({ type: 'deploy-self-repair', deployment_digest: current.deployment_digest });
        const next = {
          ...current,
          phase: 'repair_ticketing',
          failure_count: failureCount,
          failure,
          repair_ticket: { key, id: null },
        };
        await persistState(next);
        return createRepairTicket(next);
      }
      const next = { ...current, phase: 'rolling_back', failure_count: failureCount, failure };
      await persistState(next);
      return rollbackCritical(next);
    }

    async function verifyCandidate(current) {
      const liveSha = await readLiveSha(port, deployment);
      if (liveSha !== deployment.candidate_sha) {
        return recordFailure(current, failureEvidence('live_sha_mismatch', liveSha));
      }
      let callbackObserved = false;
      const onGreen = async proof => {
        const checked = validateProof(proof, deployment);
        callbackObserved = true;
        if (input.onVerified) await input.onVerified(checked);
      };
      let rawProof;
      try {
        rawProof = await port.verify(deployment, onGreen);
      } catch (cause) {
        if (cause instanceof ReleaseDenied) throw cause;
        deny('deploy_verify_unconfirmed', { cause });
      }
      const proof = validateProof(rawProof, deployment);
      if (!proof.ok) {
        return recordFailure(current, failureEvidence('smoke_red', liveSha, proof.detail));
      }
      if (input.onVerified && !callbackObserved) deny('deploy_verify_callback_missing');
      const next = { ...current, phase: 'deployed' };
      await persistState(next);
      return { status: 'deployed', state: next, proof };
    }

    if (state.phase === 'deployed') return { status: 'deployed', state };
    if (state.phase === 'rolled_back') return { status: 'rolled_back', state };
    if (state.phase === 'repair_ticketing') return createRepairTicket(state);
    if (state.phase === 'rolling_back') return rollbackCritical(state);
    if (state.phase === 'repair_pending') {
      if (state.repair_ticket?.id === null) deny('deploy_state_invalid');
      let ticketStatus;
      try {
        ticketStatus = await runnerConfig.repairTickets.status({ ...state.repair_ticket });
      } catch (cause) {
        if (cause instanceof ReleaseDenied) throw cause;
        deny('deploy_repair_ticket_status_unconfirmed', { cause });
      }
      if (!TICKET_STATUSES.has(ticketStatus)) deny('deploy_repair_ticket_status_invalid');
      if (ticketStatus === 'open') return { status: 'repair_waiting', state };
      if (ticketStatus === 'failed') {
        return recordFailure(state, failureEvidence('repair_ticket_failed', null, 'self-repair ticket failed'));
      }
      return verifyCandidate(state);
    }
    return verifyCandidate(state);
  }

  return Object.freeze({
    [RUNNER_MARK]: true,
    targetMode: runnerConfig.targetMode,
    deploymentForRelease,
    ownerRequired,
    run,
  });
}

export function isDeployRunner(value) {
  return plain(value) && value[RUNNER_MARK] === true &&
    typeof value.deploymentForRelease === 'function' &&
    typeof value.ownerRequired === 'function' && typeof value.run === 'function';
}

const GIT_WORD_RE = /\bgit\b/i;
const PUSH_WORD_RE = /\bpush\b/i;
const ALTER_WORD_RE = /\bALTER\b/i;
const TABLE_WORD_RE = /\bTABLE\b/i;
const DROP_WORD_RE = /\bDROP\b/i;
const DROP_TARGET_RE = /\b(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|COLUMN|CONSTRAINT|TRIGGER|FUNCTION|PROCEDURE|SEQUENCE|PARTITION)\b/i;
const TRUNCATE_WORD_RE = /\bTRUNCATE\b/i;

function matchesOrderedKeywords(text, regexes) {
  let offset = 0;
  for (const re of regexes) {
    const slice = offset === 0 ? text : text.slice(offset);
    const match = re.exec(slice);
    if (!match) return false;
    offset += match.index + match[0].length;
  }
  return true;
}

function matchesGitPush(text) {
  // Fail-closed O(N) check: any deploy payload mentioning `git` followed by `push`
  // requires explicit owner approval, immune to shell quoting, $(...), `${...}`,
  // `<(...)`, `$'...'`, `case ... esac`, and `#` comment desyncs.
  return matchesOrderedKeywords(text, [GIT_WORD_RE, PUSH_WORD_RE]);
}

function matchesAnySqlRedStop(text) {
  // Fail-closed O(N) ordered-keyword detection across every SQL dialect
  // (PostgreSQL $$...$$, ANSI "...", SQLite [...], MySQL `#`/backticks, nested or
  // non-nested /* */, -- comments, arbitrary shell quoting, and line continuations).
  if (matchesOrderedKeywords(text, [DROP_WORD_RE, DROP_TARGET_RE])) return true;
  if (matchesOrderedKeywords(text, [ALTER_WORD_RE, TABLE_WORD_RE, DROP_WORD_RE])) return true;
  if (TRUNCATE_WORD_RE.test(text)) return true;
  return false;
}

function matchesRule(rule, text) {
  return typeof rule === 'function' ? rule(text) : rule.test(text);
}

const CANARY_RED_STOP_RULES = Object.freeze([
  ['git_push', matchesGitPush],
  ['secret_leak', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['secret_leak', /\bghp_[A-Za-z0-9]{20,}\b/],
  ['secret_leak', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  ['secret_leak', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['secret_leak', /\bAKIA[0-9A-Z]{16}\b/],
  ['secret_leak', /\bBearer\s+[A-Za-z0-9._-]{16,}\b/],
  ['secret_leak', /\b(?:BOARD_TOKEN|API_KEY|SECRET_KEY|AWS_SECRET_ACCESS_KEY|DATABASE_PASSWORD)\s*=\s*\S+/i],
]);

const NON_OVERRIDEABLE_RED_STOPS = new Set(['secret_leak', 'red_stop_uninspectable']);
const CANARY_MAX_TRAVERSAL_DEPTH = 8;

function isStrictlyPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeShellContinuations(text) {
  return text.replace(/\\\r?\n/g, ' ');
}

function canaryErrorMessage(err, fallback) {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

function canaryTargetId(target) {
  if (typeof target === 'string' && target.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(target)) {
    return target.trim();
  }
  if (isStrictlyPlainObject(target)) {
    const raw = target.id ?? target.name;
    if (typeof raw === 'string' && raw.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(raw)) {
      return raw.trim();
    }
  }
  return null;
}

function canaryReleaseId(releaseRef) {
  if (typeof releaseRef === 'string' && releaseRef.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(releaseRef)) {
    return releaseRef.trim();
  }
  if (isStrictlyPlainObject(releaseRef)) {
    const raw = releaseRef.ref ?? releaseRef.sha ?? releaseRef.id;
    if (typeof raw === 'string' && raw.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(raw)) {
      return raw.trim();
    }
  }
  return null;
}

function recordBooleanRedStopFlag(key, val, hits) {
  if (val !== true) return;
  if (key === 'gitPush') hits.add('git_push');
  if (key === 'destructiveSchemaDrop' || key === 'dbSchemaMigration') {
    hits.add('destructive_schema_drop');
  }
  if (key === 'irreversibleExternal') hits.add('irreversible_external');
  if (key === 'secretLeak') hits.add('secret_leak');
}

const INTRINSIC_BINARY_VIEW_PROTOTYPES = Object.freeze(new Set([
  Buffer.prototype,
  Uint8Array.prototype,
  Int8Array.prototype,
  Uint8ClampedArray.prototype,
  Int16Array.prototype,
  Uint16Array.prototype,
  Int32Array.prototype,
  Uint32Array.prototype,
  Float32Array.prototype,
  Float64Array.prototype,
  BigInt64Array.prototype,
  BigUint64Array.prototype,
  DataView.prototype,
  ...(typeof globalThis.Float16Array === 'function' ? [globalThis.Float16Array.prototype] : []),
]));

const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'buffer').get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteOffset').get;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteLength').get;
const TYPED_ARRAY_LENGTH_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'length').get;
const DATA_VIEW_BUFFER_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get;
const DATA_VIEW_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset').get;
const DATA_VIEW_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get;
const ARRAY_BUFFER_DETACHED_GETTER = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get ?? null;

const URL_HREF_GETTER = Object.getOwnPropertyDescriptor(URL.prototype, 'href').get;
const URL_SEARCH_PARAMS_SIZE_GETTER = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, 'size')?.get ?? null;
const HEADERS_HAS = typeof globalThis.Headers === 'function' ? globalThis.Headers.prototype.has : null;
const ABORT_CONTROLLER_SIGNAL_GETTER = typeof globalThis.AbortController === 'function'
  ? Object.getOwnPropertyDescriptor(globalThis.AbortController.prototype, 'signal')?.get ?? null : null;
const ABORT_SIGNAL_ABORTED_GETTER = typeof globalThis.AbortSignal === 'function'
  ? Object.getOwnPropertyDescriptor(globalThis.AbortSignal.prototype, 'aborted')?.get ?? null : null;

function hasUrlInternalBrand(value) {
  try {
    URL_HREF_GETTER.call(value);
    return true;
  } catch {
    return false;
  }
}

function hasHostInternalBrand(value) {
  if (hasUrlInternalBrand(value)) return true;
  if (URL_SEARCH_PARAMS_SIZE_GETTER) {
    try { URL_SEARCH_PARAMS_SIZE_GETTER.call(value); return true; } catch {}
  }
  if (HEADERS_HAS) {
    try { HEADERS_HAS.call(value, 'x'); return true; } catch {}
  }
  if (ABORT_CONTROLLER_SIGNAL_GETTER) {
    try { ABORT_CONTROLLER_SIGNAL_GETTER.call(value); return true; } catch {}
  }
  if (ABORT_SIGNAL_ABORTED_GETTER) {
    try { ABORT_SIGNAL_ABORTED_GETTER.call(value); return true; } catch {}
  }
  return false;
}

function isDisallowedUtilType(value) {
  return utilTypes.isRegExp(value) || utilTypes.isPromise(value) ||
    utilTypes.isWeakMap(value) || utilTypes.isWeakSet(value) ||
    utilTypes.isBoxedPrimitive(value) || utilTypes.isNativeError(value) ||
    utilTypes.isMapIterator(value) || utilTypes.isSetIterator(value) ||
    utilTypes.isGeneratorObject(value) || utilTypes.isModuleNamespaceObject(value) ||
    utilTypes.isKeyObject(value) || utilTypes.isCryptoKey(value) ||
    utilTypes.isExternal(value) || utilTypes.isArgumentsObject(value) ||
    utilTypes.isAnyArrayBuffer(value) || utilTypes.isArrayBufferView(value) ||
    utilTypes.isDataView(value) || utilTypes.isDate(value) ||
    utilTypes.isMap(value) || utilTypes.isSet(value);
}

function isArrayBufferDetached(ab) {
  return ARRAY_BUFFER_DETACHED_GETTER ? ARRAY_BUFFER_DETACHED_GETTER.call(ab) : false;
}

function decodeBinaryPayload(value) {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (ArrayBuffer.isView(value)) {
    if (!INTRINSIC_BINARY_VIEW_PROTOTYPES.has(proto)) return null;
    try {
      const isDataView = proto === DataView.prototype;
      const buf = isDataView ? DATA_VIEW_BUFFER_GETTER.call(value) : TYPED_ARRAY_BUFFER_GETTER.call(value);
      if (!utilTypes.isArrayBuffer(buf) ||
          Object.getPrototypeOf(buf) !== ArrayBuffer.prototype ||
          isArrayBufferDetached(buf)) {
        return null;
      }
      const byteOffset = isDataView ? DATA_VIEW_BYTE_OFFSET_GETTER.call(value) : TYPED_ARRAY_BYTE_OFFSET_GETTER.call(value);
      const byteLength = isDataView ? DATA_VIEW_BYTE_LENGTH_GETTER.call(value) : TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value);
      return Buffer.from(buf, byteOffset, byteLength).toString('utf8');
    } catch {
      return null;
    }
  }
  if (utilTypes.isArrayBuffer(value) && proto === ArrayBuffer.prototype) {
    if (isArrayBufferDetached(value)) return null;
    try {
      return Buffer.from(value).toString('utf8');
    } catch {
      return null;
    }
  }
  return null;
}

function isCanonicalIndex(key, length) {
  if (typeof key !== 'string' || key.length === 0) return false;
  if (key === '0') return length > 0;
  const first = key.charCodeAt(0);
  if (first < 49 || first > 57) return false;
  for (let i = 1; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  const idx = Number(key);
  return Number.isSafeInteger(idx) && idx < length;
}

function inspectOwnDataProperty(key, val, out, hits, seen, depth) {
  out.push(key);
  recordBooleanRedStopFlag(key, val, hits);
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    out.push(`${key}=${String(val)}`);
  } else {
    const valDecoded = decodeBinaryPayload(val);
    if (valDecoded !== null) out.push(`${key}=${valDecoded}`);
  }
  collectRedStopSignals(val, out, hits, seen, depth + 1);
}

function inspectContainerExtraProps(value, allowedIndexLength, out, hits, seen, depth) {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    hits.add('red_stop_uninspectable');
  }
  const names = Object.getOwnPropertyNames(value);
  if (allowedIndexLength !== null) {
    if (names.length === allowedIndexLength) return;
    for (const key of names) {
      if (isCanonicalIndex(key, allowedIndexLength)) continue;
      hits.add('red_stop_uninspectable');
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc && typeof desc.get !== 'function' && typeof desc.set !== 'function') {
        inspectOwnDataProperty(key, desc.value, out, hits, seen, depth);
      }
    }
    return;
  }
  if (names.length === 0) return;
  hits.add('red_stop_uninspectable');
  for (const key of names) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && typeof desc.get !== 'function' && typeof desc.set !== 'function') {
      inspectOwnDataProperty(key, desc.value, out, hits, seen, depth);
    }
  }
}

function collectRedStopSignals(value, out, hits, seen, depth = 0) {
  if (value === null || value === undefined) return;
  if (depth > CANARY_MAX_TRAVERSAL_DEPTH) {
    hits.add('red_stop_uninspectable');
    return;
  }
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return;
  if (typeof value === 'bigint') {
    out.push(String(value));
    return;
  }
  if (typeof value !== 'object') {
    hits.add('red_stop_uninspectable');
    return;
  }
  if (utilTypes.isProxy(value)) {
    hits.add('red_stop_uninspectable');
    return;
  }
  if (seen.has(value)) return;
  seen.add(value);
  const proto = Object.getPrototypeOf(value);
  if (ArrayBuffer.isView(value) || utilTypes.isAnyArrayBuffer(value)) {
    const decoded = decodeBinaryPayload(value);
    if (decoded === null) {
      hits.add('red_stop_uninspectable');
      return;
    }
    out.push(decoded);
    const allowedIndexLength = ArrayBuffer.isView(value) && proto !== DataView.prototype
      ? TYPED_ARRAY_LENGTH_GETTER.call(value)
      : null;
    inspectContainerExtraProps(value, allowedIndexLength, out, hits, seen, depth);
    return;
  }
  if (utilTypes.isDate(value)) {
    if (proto !== Date.prototype) {
      hits.add('red_stop_uninspectable');
      return;
    }
    const time = Date.prototype.getTime.call(value);
    if (Number.isFinite(time)) out.push(Date.prototype.toISOString.call(value));
    inspectContainerExtraProps(value, null, out, hits, seen, depth);
    return;
  }
  if (value instanceof URL) {
    if (proto !== URL.prototype) {
      hits.add('red_stop_uninspectable');
      return;
    }
    try {
      out.push(URL_HREF_GETTER.call(value));
    } catch {
      hits.add('red_stop_uninspectable');
      return;
    }
    inspectContainerExtraProps(value, null, out, hits, seen, depth);
    return;
  }
  if (Array.isArray(value)) {
    if (proto !== Array.prototype) {
      hits.add('red_stop_uninspectable');
      return;
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      hits.add('red_stop_uninspectable');
    }
    const joinedParts = [];
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === 'length') continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || typeof desc.get === 'function' || typeof desc.set === 'function') {
        hits.add('red_stop_uninspectable');
        continue;
      }
      if (isCanonicalIndex(key, value.length)) {
        if (!desc.enumerable) hits.add('red_stop_uninspectable');
        const item = desc.value;
        if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
          joinedParts.push(String(item));
        } else {
          const itemDecoded = decodeBinaryPayload(item);
          if (itemDecoded !== null) joinedParts.push(itemDecoded);
        }
        collectRedStopSignals(item, out, hits, seen, depth + 1);
      } else {
        hits.add('red_stop_uninspectable');
        inspectOwnDataProperty(key, desc.value, out, hits, seen, depth);
      }
    }
    if (joinedParts.length > 1) out.push(joinedParts.join(' '));
    return;
  }
  if (utilTypes.isSet(value)) {
    if (proto !== Set.prototype) {
      hits.add('red_stop_uninspectable');
      return;
    }
    inspectContainerExtraProps(value, null, out, hits, seen, depth);
    const joinedParts = [];
    for (const item of Set.prototype.values.call(value)) {
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        joinedParts.push(String(item));
      } else {
        const itemDecoded = decodeBinaryPayload(item);
        if (itemDecoded !== null) joinedParts.push(itemDecoded);
      }
      collectRedStopSignals(item, out, hits, seen, depth + 1);
    }
    if (joinedParts.length > 1) out.push(joinedParts.join(' '));
    return;
  }
  if (utilTypes.isMap(value)) {
    if (proto !== Map.prototype) {
      hits.add('red_stop_uninspectable');
      return;
    }
    inspectContainerExtraProps(value, null, out, hits, seen, depth);
    for (const [key, val] of Map.prototype.entries.call(value)) {
      const keyStr = typeof key === 'string' ? key
        : (typeof key === 'number' || typeof key === 'boolean' || typeof key === 'bigint') ? String(key)
        : null;
      if (keyStr !== null) {
        out.push(keyStr);
        recordBooleanRedStopFlag(keyStr, val, hits);
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
          out.push(`${keyStr}=${String(val)}`);
        } else {
          const valDecoded = decodeBinaryPayload(val);
          if (valDecoded !== null) out.push(`${keyStr}=${valDecoded}`);
        }
      } else {
        hits.add('red_stop_uninspectable');
      }
      collectRedStopSignals(key, out, hits, seen, depth + 1);
      collectRedStopSignals(val, out, hits, seen, depth + 1);
    }
    return;
  }
  if (!isStrictlyPlainObject(value) || hasHostInternalBrand(value) || isDisallowedUtilType(value)) {
    hits.add('red_stop_uninspectable');
    return;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    hits.add('red_stop_uninspectable');
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || typeof desc.get === 'function' || typeof desc.set === 'function') {
      hits.add('red_stop_uninspectable');
      continue;
    }
    if (!desc.enumerable) {
      hits.add('red_stop_uninspectable');
    }
    inspectOwnDataProperty(key, desc.value, out, hits, seen, depth);
  }
}

function verifyStructuredCloneableWithoutUrls(root) {
  // Single O(N) pass over an already-validated acyclic, proxy-free, getter-free graph:
  // clones maximal URL-free subtrees so WebIDL host objects with swapped prototypes
  // (e.g. Headers, URLSearchParams, FormData, Request, Response, streams) fail closed
  // even while legitimate URL instances elsewhere in the graph remain allowed.
  const containsUrl = new Map();
  function markUrls(node) {
    if (node === null || typeof node !== 'object') return false;
    if (containsUrl.has(node)) return containsUrl.get(node);
    if (Object.getPrototypeOf(node) === URL.prototype && hasUrlInternalBrand(node)) {
      containsUrl.set(node, true);
      return true;
    }
    let has = false;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (markUrls(node[i])) has = true;
      }
    } else if (Object.getPrototypeOf(node) === Map.prototype && utilTypes.isMap(node)) {
      for (const [k, v] of Map.prototype.entries.call(node)) {
        if (markUrls(k) || markUrls(v)) has = true;
      }
    } else if (Object.getPrototypeOf(node) === Set.prototype && utilTypes.isSet(node)) {
      for (const v of Set.prototype.values.call(node)) {
        if (markUrls(v)) has = true;
      }
    } else if (isStrictlyPlainObject(node)) {
      for (const key of Object.getOwnPropertyNames(node)) {
        if (markUrls(node[key])) has = true;
      }
    }
    containsUrl.set(node, has);
    return has;
  }
  function check(node) {
    if (node === null || typeof node !== 'object') return;
    if (!containsUrl.get(node)) {
      structuredClone(node);
      return;
    }
    if (Object.getPrototypeOf(node) === URL.prototype && hasUrlInternalBrand(node)) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) check(node[i]);
    } else if (Object.getPrototypeOf(node) === Map.prototype && utilTypes.isMap(node)) {
      for (const [k, v] of Map.prototype.entries.call(node)) { check(k); check(v); }
    } else if (Object.getPrototypeOf(node) === Set.prototype && utilTypes.isSet(node)) {
      for (const v of Set.prototype.values.call(node)) check(v);
    } else if (isStrictlyPlainObject(node)) {
      for (const key of Object.getOwnPropertyNames(node)) check(node[key]);
    }
  }
  markUrls(root);
  check(root);
}

function detectRedStops(target, releaseRef) {
  const hits = new Set();
  const strings = [];
  const seen = new Set();
  collectRedStopSignals(target, strings, hits, seen, 0);
  collectRedStopSignals(releaseRef, strings, hits, seen, 0);
  if (!hits.has('red_stop_uninspectable')) {
    // O(N) passes after safe graph validation catch any remaining uncloneable
    // V8/WebIDL internal-slot objects (WeakRef, FinalizationRegistry, ArrayIterator,
    // Headers, URLSearchParams, etc.) even if prototype was swapped to Object.prototype.
    try {
      v8Serialize(target);
      v8Serialize(releaseRef);
      verifyStructuredCloneableWithoutUrls(target);
      verifyStructuredCloneableWithoutUrls(releaseRef);
    } catch {
      hits.add('red_stop_uninspectable');
    }
  }
  for (const text of strings) {
    const shellText = normalizeShellContinuations(text);
    for (const [label, rule] of CANARY_RED_STOP_RULES) {
      if (hits.has(label)) continue;
      if (matchesRule(rule, text) || (shellText !== text && matchesRule(rule, shellText))) {
        hits.add(label);
      }
    }
    if (!hits.has('destructive_schema_drop')) {
      if (matchesAnySqlRedStop(text) || (shellText !== text && matchesAnySqlRedStop(shellText))) {
        hits.add('destructive_schema_drop');
      }
    }
  }
  return [...hits].sort();
}

function isValidOwnerApprovalReceipt(receipt, targetId, releaseId, detectedRedStops) {
  if (!Array.isArray(detectedRedStops) || detectedRedStops.length === 0) return false;
  if (detectedRedStops.some(stop => NON_OVERRIDEABLE_RED_STOPS.has(stop))) return false;
  if (!isStrictlyPlainObject(receipt)) return false;
  if (receipt.approved !== true) return false;
  const approver = receipt.approvedBy ?? receipt.owner;
  if (typeof approver !== 'string' || approver.trim().length === 0) return false;
  const receiptId = receipt.id ?? receipt.receiptId;
  if (!validId(receiptId)) return false;
  if (canaryTargetId(receipt.target) !== targetId) return false;
  if (canaryReleaseId(receipt.releaseRef) !== releaseId) return false;
  const expMs = typeof receipt.expiresAt === 'number'
    ? receipt.expiresAt
    : typeof receipt.expiresAt === 'string'
      ? Date.parse(receipt.expiresAt)
      : Number.NaN;
  if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
  if (!Array.isArray(receipt.approvedRedStops) || receipt.approvedRedStops.length === 0) return false;
  if (!receipt.approvedRedStops.every(stop => typeof stop === 'string' && stop.trim().length > 0)) {
    return false;
  }
  const approvedSet = new Set(receipt.approvedRedStops);
  return detectedRedStops.every(stop => approvedSet.has(stop));
}

function isGatePass(result) {
  return result === true || (plain(result) && result.ok === true);
}

function isHookConfirmed(result) {
  return result === undefined || isGatePass(result);
}

function stageFailureReason(result, fallback) {
  if (plain(result)) {
    if (typeof result.reason === 'string' && result.reason.trim()) return result.reason.trim();
    if (typeof result.detail === 'string' && result.detail.trim()) return result.detail.trim();
    if (typeof result.error === 'string' && result.error.trim()) return result.error.trim();
  }
  return fallback;
}

export async function runCanaryDeploy(input) {
  if (!plain(input)) {
    return {
      ok: false,
      rolledBack: false,
      rollbackError: null,
      failedStage: 'validation',
      reason: 'deploy_input_invalid',
    };
  }
  const {
    target,
    releaseRef,
    stageFn,
    swapFn,
    smokeFn,
    rollbackFn,
    l3GateFn,
    ownerApprovalReceipt = null,
  } = input;

  const targetId = canaryTargetId(target);
  const releaseId = canaryReleaseId(releaseRef);
  if (targetId === null || releaseId === null ||
      typeof stageFn !== 'function' || typeof swapFn !== 'function' ||
      typeof smokeFn !== 'function' || typeof rollbackFn !== 'function' ||
      (l3GateFn !== undefined && l3GateFn !== null && typeof l3GateFn !== 'function')) {
    return {
      ok: false,
      rolledBack: false,
      rollbackError: null,
      failedStage: 'validation',
      reason: 'deploy_input_invalid',
    };
  }

  const detectedRedStops = detectRedStops(target, releaseRef);
  if (detectedRedStops.length > 0 &&
      !isValidOwnerApprovalReceipt(ownerApprovalReceipt, targetId, releaseId, detectedRedStops)) {
    return {
      ok: false,
      rolledBack: false,
      rollbackError: null,
      failedStage: 'red_stop',
      reason: 'deploy_red_stop_blocked',
      detectedRedStops,
    };
  }

  let stageResult;
  try {
    stageResult = await stageFn({ target, releaseRef });
  } catch (err) {
    return {
      ok: false,
      rolledBack: false,
      rollbackError: null,
      failedStage: 'stage',
      reason: canaryErrorMessage(err, 'deploy_stage_failed'),
    };
  }
  if (!isHookConfirmed(stageResult)) {
    return {
      ok: false,
      rolledBack: false,
      rollbackError: null,
      failedStage: 'stage',
      reason: stageFailureReason(stageResult, 'deploy_stage_failed'),
    };
  }

  let swapResult;
  async function executeRollback(failedStage, reason, extra = {}) {
    try {
      const rb = await rollbackFn({ target, releaseRef, failedStage, reason, stageResult, swapResult, ...extra });
      if (!isHookConfirmed(rb)) {
        return {
          ok: false,
          rolledBack: false,
          rollbackError: stageFailureReason(rb, 'deploy_rollback_failed'),
          failedStage,
          reason,
        };
      }
      return {
        ok: false,
        rolledBack: true,
        rollbackError: null,
        failedStage,
        reason,
      };
    } catch (err) {
      return {
        ok: false,
        rolledBack: false,
        rollbackError: canaryErrorMessage(err, 'deploy_rollback_failed'),
        failedStage,
        reason,
      };
    }
  }

  try {
    swapResult = await swapFn({ target, releaseRef, stageResult });
  } catch (err) {
    return executeRollback('swap', canaryErrorMessage(err, 'deploy_swap_failed'));
  }
  if (!isHookConfirmed(swapResult)) {
    return executeRollback('swap', stageFailureReason(swapResult, 'deploy_swap_failed'));
  }

  let smokeResult;
  try {
    smokeResult = await smokeFn({ target, releaseRef, stageResult, swapResult });
  } catch (err) {
    return executeRollback('smoke', canaryErrorMessage(err, 'deploy_smoke_failed'));
  }
  if (!isGatePass(smokeResult)) {
    return executeRollback('smoke', stageFailureReason(smokeResult, 'deploy_smoke_failed'), { smokeResult });
  }

  let l3Result = null;
  if (typeof l3GateFn === 'function') {
    try {
      l3Result = await l3GateFn({ target, releaseRef, stageResult, swapResult, smokeResult });
    } catch (err) {
      return executeRollback('l3', canaryErrorMessage(err, 'deploy_l3_failed'), { smokeResult });
    }
    if (!isGatePass(l3Result)) {
      return executeRollback('l3', stageFailureReason(l3Result, 'deploy_l3_failed'), { smokeResult, l3Result });
    }
  }

  return {
    ok: true,
    rolledBack: false,
    rollbackError: null,
    failedStage: null,
    reason: null,
    stages: {
      stage: stageResult ?? null,
      swap: swapResult ?? null,
      smoke: smokeResult,
      l3: l3Result,
    },
  };
}
