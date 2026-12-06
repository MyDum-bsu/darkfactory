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
