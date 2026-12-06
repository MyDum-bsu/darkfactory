import { canonicalDigest } from './subject.mjs';
import { createDeployRunner, isDeployRunner } from './deploy-runner.mjs';
import { validChecklist, flowsPass } from './visual-checklist.mjs';
import { isReleaseTarget, ReleaseDenied } from './release-contract.mjs';

const deny = code => { throw new ReleaseDenied(code); };
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const DEFAULT_WINDOW_MS = 30 * 60_000;

// Composition point for an installed operator bootstrap (Node --import).
// Never load adapter code or select a module path from the task or policy.
const installed = new Map();
export function installPilotPorts({ repoId, target, runnerConfig, measure, observePreview }) {
  if (typeof repoId !== 'string' || !repoId.trim() || !isReleaseTarget(target) ||
      typeof measure !== 'function' || typeof observePreview !== 'function') deny('deploy_pilot_ports_invalid');
  const key = JSON.stringify([repoId, target]);
  if (installed.has(key)) deny('deploy_pilot_already_installed');
  installed.set(key, Object.freeze({ runner: createDeployRunner(runnerConfig), measure, observePreview }));
}
export function installedPilotPorts(route) {
  if (!route.deployPilot) return undefined;
  return installed.get(JSON.stringify([route.repoId, route.deployPilot.target]));
}

// The policy is part of the controller route binding. Neither enrollment nor
// ports are inferred from Board labels, the submission or the preview reply.
export function previewRequest({ pilot, pilotPorts, plan, baseSha, visual, hasUi }) {
  if (!pilot || pilot.target !== plan.target || pilot.reversible !== true || typeof pilot.protectedBranch !== 'boolean' ||
      !isSha(baseSha) || !isDeployRunner(pilotPorts?.runner) || pilot.mode !== pilotPorts.runner.targetMode ||
      typeof pilotPorts.measure !== 'function' || typeof pilotPorts.observePreview !== 'function') deny('deploy_pilot_not_enrolled');
  const url = URL.parse(pilot.preview_url);
  const windowMs = pilot.windowMs === undefined ? DEFAULT_WINDOW_MS : pilot.windowMs;
  const onTimeout = pilot.onTimeout === undefined ? 'hold' : pilot.onTimeout;
  if (!['hold', 'request-signed-approval'].includes(onTimeout)) deny('preview_policy_invalid');
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      typeof pilot.preview_url !== 'string' || pilot.preview_url.length > 1024 || /\s/.test(pilot.preview_url) ||
      !Number.isSafeInteger(windowMs) || windowMs <= 0) deny('preview_policy_invalid');
  const report = visual?.ownerPreview;
  const needsVisual = hasUi || (visual && visual.status !== 'not_applicable');
  if (needsVisual && (visual?.ok !== true || visual.sha !== plan.sha || report?.sha !== plan.sha ||
      !validChecklist(report.checklist) || !flowsPass(report.checklist))) deny('preview_visual_unconfirmed');
  const subject = { sha: plan.sha, base_sha: baseSha, target: plan.target, preview_url: pilot.preview_url, windowMs,
    ...(needsVisual ? { checklist: report.checklist } : {}) };
  return { ...subject, window_id: canonicalDigest({ plan, subject, mode: pilot.mode, protectedBranch: pilot.protectedBranch, onTimeout }) };
}

export async function inspectPreview(request, ports, prior, now) {
  if (prior && prior.window_id !== request.window_id) deny('preview_subject_changed');
  const result = await ports.observePreview(request);
  if (!result || result.receipt === null) {
    if (prior || result?.decision != null) deny('preview_delivery_unconfirmed');
    return { receipt: null, decision: null };
  }
  const { receipt, decision } = result;
  if (!receipt || !Object.keys(request).every(k => Object.hasOwn(receipt, k) && canonicalDigest(receipt[k]) === canonicalDigest(request[k])) || receipt.channel !== 'owner' ||
      !Number.isSafeInteger(receipt.message_id) || receipt.message_id <= 0 ||
      !Number.isSafeInteger(receipt.delivered_at) || receipt.delivered_at <= 0 || receipt.delivered_at > now ||
      !Number.isSafeInteger(receipt.expires_at) || receipt.expires_at !== receipt.delivered_at + request.windowMs ||
      (prior && canonicalDigest(receipt) !== canonicalDigest(prior))) deny('preview_delivery_unconfirmed');
  // The owner channel atomically arbitrates callbacks and expiry. A delayed
  // tick must honor an already-recorded return, not manufacture a timeout.
  if (![null, 'return', 'accept', 'timeout'].includes(decision) ||
      (decision === 'timeout' && now < receipt.expires_at)) deny('preview_decision_invalid');
  if (decision === null && now > receipt.expires_at) deny('preview_timeout_unconfirmed');
  return { receipt, decision };
}

export async function pairedBudget({ baseSha, sha: candidateSha, target }, stage, measure) {
  if (!isSha(baseSha) || !isSha(candidateSha) || baseSha === candidateSha) return { status: 'undetermined', reason: 'baseline_invalid' };
  const samples = [[], []];
  for (let run = 0; run <= 5; run++) {
    let baselineOutput;
    for (const [i, sha] of [baseSha, candidateSha].entries()) {
      let sample;
      try { sample = await measure({ sha, target, stage, run }); }
      catch { return { status: 'undetermined', reason: 'sample_unavailable' }; }
      if (sample?.sha !== sha || !Number.isFinite(sample.elapsedMs) || sample.elapsedMs <= 0 || !isDigest(sample.outputDigest)) {
        return { status: 'undetermined', reason: 'sample_invalid' };
      }
      if (i === 0) baselineOutput = sample.outputDigest;
      else if (sample.outputDigest !== baselineOutput) return { status: 'output_mismatch', run };
      if (run !== 0) samples[i].push(sample.elapsedMs);
    }
  }
  const [base, candidate] = samples.map(times => [...times].sort((a, b) => a - b)[2]);
  const delta = (candidate - base) / base;
  const noisy = samples.some((times, i) => (Math.max(...times) - Math.min(...times)) / [base, candidate][i] > 0.10);
  const status = noisy || !Number.isFinite(delta) ? 'undetermined' : delta >= 0.10 ? 'regression' : delta <= -0.10 ? 'improvement' : 'pass';
  return { status, base_sha: baseSha, candidate_sha: candidateSha, samples, base, candidate, delta: Number.isFinite(delta) ? delta : null };
}
