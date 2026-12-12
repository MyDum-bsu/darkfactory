// L2 panel policy belongs to the operator profile, never to card labels or
// model output. Every seat uses the existing isolated, transcript-attested port.
import { isSolReviewer } from './model-retirement.mjs';
import { needsPanel, withReviewRisk } from './review-evidence.mjs';
export { needsPanel } from './review-evidence.mjs';
import { isolatedNeonReviewRunner } from './neon-review.mjs';
import { isolatedDevinReviewRunner } from './devin-review.mjs';
import { applySeverityGating, deferReviewSidecar, DEEPSEEK_PI_CRITIC, DEVIN_ISOLATION, DEVIN_OPUS_CRITIC, DEVIN_SWE_CRITIC,
  isAgyReview, isDevinReview, isLegacyPiReview, isSubscriptionPiReview, NEON_CRITIC, NEON_ISOLATION,
  normalizeSeverity, OPUS_ARBITER, partitionFindingsBySeverity, reviewPanelPolicy, ZCODE_PI_CRITIC } from './review-policy.mjs';
import { executorFamily, hasValidFinding, isolatedArbiterRunner, isolatedPiReviewRunner, l2CriticSpec, measuredReviewCall,
  ReviewDenied } from './review-runner.mjs';
import { canonicalJson } from './subject.mjs';
import { sumUsages } from './telemetry.mjs';
import { assertTriadIndependent, DEFAULT_ARBITER, hasDodViolation, maxHarmOf, resolveArbitration } from './worker-selector.mjs';

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const deny = reason => { throw new ReviewDenied(reason); };
// Only the compatibility planner has implicit historical reserves. HC must
// satisfy the entire expanded width from the enrolled secondary list.
const extraSeats = [OPUS_ARBITER, DEVIN_OPUS_CRITIC, DEVIN_SWE_CRITIC, DEEPSEEK_PI_CRITIC, ZCODE_PI_CRITIC, NEON_CRITIC];

const seatKey = s => `${s.provider}\0${s.model}`;
const isApprovedCritic = s => isAgyReview(s) || isDevinReview(s) || isLegacyPiReview(s) || isSubscriptionPiReview(s);
function triadOverlapsFamily({ executor, critic, arbiter }) {
  try {
    assertTriadIndependent({ executor, critic, arbiter }, { allowSameFamily: false });
    return false;
  } catch (err) {
    return err instanceof ReviewDenied &&
      ['review_same_family', 'arbiter_family_not_independent'].includes(err.reason);
  }
}

// size is the width when expanded. Primary and arbiter pins are never rerouted
// to fit a width; an unsatisfiable policy is a denial, not a smaller panel.
export function planReviewPanel({ executor, primary = NEON_CRITIC, arbiter = DEFAULT_ARBITER, policy = {}, risk, _extraSeats = extraSeats, enrolledOnly = false }) {
  const { mode, size, allowSameFamily = false, preferredSecondarySeats } = reviewPanelPolicy(policy);
  if (!executor || !arbiter) deny('review_panel_triad_missing');
  if (isSolReviewer(primary) || isSolReviewer(arbiter)) deny('review_profile_not_approved');
  const seats = [l2CriticSpec(primary)];
  const families = assertTriadIndependent({ executor, critic: seats[0], arbiter }, { reportSidekick: true, allowSameFamily });
  // After the family checks, before any effect: the primary is an approved
  // Agy pin, Devin Pro pin, legacy Pi pin, or exact subscription Pi pin -- fail closed.
  if (!isApprovedCritic(seats[0])) {
    deny('review_profile_not_approved');
  }
  if (mode !== 'panel' && !needsPanel(risk)) return seats;
  const seenSeatKeys = new Set([seatKey(seats[0])]);
  const fallbackPool = enrolledOnly ? [] : isDevinReview(seats[0]) ? [DEVIN_OPUS_CRITIC, ..._extraSeats] : _extraSeats;
  const seatPool = [...(preferredSecondarySeats ?? []), ...fallbackPool];
  const tryAdd = (critic, blockedFamilies) => {
    const spec = l2CriticSpec(critic);
    if (!spec || !isApprovedCritic(spec)) return false;
    const key = seatKey(spec);
    if (seenSeatKeys.has(key)) return false;
    const family = executorFamily(spec);
    if (blockedFamilies && blockedFamilies.has(family)) return false;
    const checked = assertTriadIndependent({ executor, critic: spec, arbiter }, { allowSameFamily }).critic;
    seenSeatKeys.add(key);
    blockedFamilies?.add(checked);
    seats.push({ ...spec });
    return seats.length === size;
  };
  if (!allowSameFamily) {
    const used = new Set(Object.values(families));
    for (const critic of seatPool) {
      if (tryAdd(critic, used)) return seats;
    }
    deny('review_panel_insufficient_families');
  }
  // When allowSameFamily is enabled by operator policy, executor's family is
  // eligible for critic seats. Satisfy operator preferredSecondarySeats first
  // without duplicating critic families, then fallbackPool avoiding arbiter
  // family, then relax family uniqueness while still preventing duplicate
  // (provider, model) seats.
  const usedCriticFamilies = new Set([families.critic, families.criticSidekick].filter(Boolean));
  for (const critic of preferredSecondarySeats ?? []) {
    if (tryAdd(critic, usedCriticFamilies)) return seats;
  }
  const usedCriticAndArbiter = new Set([...usedCriticFamilies, families.arbiter, families.arbiterSidekick].filter(Boolean));
  for (const critic of fallbackPool) {
    if (tryAdd(critic, usedCriticAndArbiter)) return seats;
  }
  for (const critic of seatPool) {
    if (tryAdd(critic, null)) return seats;
  }
  deny('review_panel_insufficient_families');
}

// Compatibility tables also cover archived receipts. A known family or an
// available CLI does not grant a seat on the HC fleet. Check the full width
// before the writer runs, then use this same planner on the committed diff.
export function planHcPanel({ executor, primary, arbiter, policy, risk, experiment = false }) {
  const secondary = policy?.preferredSecondarySeats;
  if (Array.isArray(secondary) && secondary.length <= 4 && secondary.some(isSolReviewer)) {
    deny('hc_reader_not_enrolled');
  }
  const pins = reviewPanelPolicy(policy);
  if (!pins.preferredSecondarySeats?.length) deny('hc_secondary_seats_required');
  if (!executor || !primary || !arbiter) deny('hc_role_pin_required');
  const id = spec => (typeof spec === 'string' ? spec : [spec.provider, spec.model].join('/')).toLowerCase();
  const excluded = spec => /sonnet|opencode-go|zcode/.test(id(spec));
  const sol = spec => /(?:^|[-/])sol(?:$|[-/])/.test(id(spec));
  if (excluded(executor) || id(executor).includes('opus') ||
      (sol(executor) && !(experiment && id(primary).includes('opus')))) deny('hc_worker_not_enrolled');
  if ([primary, arbiter, ...pins.preferredSecondarySeats].some(s => excluded(s) || sol(s))) {
    deny('hc_reader_not_enrolled');
  }
  // HC cannot use the legacy same-family escape for any voting seat.
  return planReviewPanel({ executor, primary, arbiter, risk, enrolledOnly: true,
    policy: { ...pins, allowSameFamily: false, ...(risk === undefined && { mode: 'panel' }) } });
}

// Location alone is insufficient. Two different blockers can be on the
// same line. Coalesce equal witnesses in a five-line bucket and retain
// their strongest severity, harm and DoD flags. Keep vague reports verbatim.
export function deduplicateFindings(findings) {
  const best = new Map();
  const order = ['P0', 'P1', 'P2', 'nit'];
  for (const f of findings) {
    const text = canonicalJson(f);
    const line = typeof f.line === 'string' && /^\d+$/.test(f.line) ? Number(f.line) : f.line;
    const file = typeof f.file === 'string' && f.file.replace(/^\/candidate\//, '').replace(/^(?:\.\/)+/, '');
    let key = text;
    if (file && Number.isSafeInteger(line) && line > 0 && hasValidFinding([f])) {
      const { file: _path, line: _line, severity, harm, dod_violation, violates_dod, ...witness } = f;
      key = canonicalJson([file, Math.floor((line - 1) / 5), witness]);
    }
    // Keep evidenced objections ahead of vague reports of the same severity.
    const rank = order.indexOf(normalizeSeverity(f.severity)) * 2 + Number(!hasValidFinding([f]));
    const prev = best.get(key);
    const winner = !prev || rank < prev.rank || (rank === prev.rank && text < prev.text) ? { f, rank, text } : prev;
    best.set(key, { ...winner, harm: Math.max(prev?.harm ?? 0, maxHarmOf([f])), dod: prev?.dod || hasDodViolation([f]) });
  }
  return [...best.keys()].sort().map(k => {
    const { f, harm, dod } = best.get(k);
    // A stronger location match must not erase an owner-only harm/DoD gate
    // from the evidence forwarded to a later rework round.
    if (harm <= maxHarmOf([f]) && (!dod || hasDodViolation([f]))) return f;
    return { ...f, harm, ...(dod && { dod_violation: true }) };
  });
}

const verdicts = { PASS: 'REVIEW_OK', REWORK: 'REVIEW_BLOCKED', ESCALATE: 'REVIEW_ESCALATE' };
function checkReceipt(receipt, binding, seat) {
  if (receipt?.sha !== binding.candidate_sha || receipt.task !== binding.task_id ||
      receipt.subject_digest !== binding.subject_digest || !sha.test(receipt.tree_sha)) deny('review_panel_subject_mismatch');
  if (['model', 'provider', 'reasoningLevel'].some(k => receipt.actual?.[k] !== seat[k])) deny('review_model_mismatch');
  const expectedIsolation = isAgyReview(seat) ? NEON_ISOLATION
    : isDevinReview(seat) ? DEVIN_ISOLATION : 'docker-ro-v1';
  if (receipt.isolation !== expectedIsolation ||
      !digest.test(receipt.transcript_sha256) || !/^[a-f0-9]{8,64}$/.test(receipt.checkpoint ?? '') ||
      !/^[A-Za-z0-9_.-]{1,200}$/.test(receipt.transcript_file ?? '') || !Object.hasOwn(verdicts, receipt.status) ||
      receipt.verdict !== verdicts[receipt.status] || !Array.isArray(receipt.findings)) deny('review_panel_receipt_invalid');
}

export function isolatedReviewPanelRunner({ makePrimary, makeAgy = isolatedNeonReviewRunner,
  makeDevin = isolatedDevinReviewRunner, makePi = isolatedPiReviewRunner,
  makeArbiter = isolatedArbiterRunner, ...options } = {}) {
  return async (input, profile = {}) => {
    const binding = Object.freeze({ ...input });
    if (!sha.test(binding.candidate_sha) || !sha.test(binding.base_sha)) deny('review_requires_full_sha');
    if (!digest.test(binding.subject_digest)) deny('review_subject_missing');
    const executor = binding.executor ?? profile.executor;
    if (options.hc && !profile.arbiter) deny('hc_role_pin_required');
    const { arbiter = DEFAULT_ARBITER } = profile;
    const policy = reviewPanelPolicy(profile.reviewPanel);
    options.signal?.throwIfAborted();
    const disputed = binding.prior_findings?.some(f => ['P0', 'P1'].includes(normalizeSeverity(f.severity)));
    const effective = disputed ? { ...policy, mode: 'panel' } : policy;
    // Only a controller measurement on this exact pair may save a second
    // unpack + blast scan. Card and worker fields cannot seed the cache.
    const prior = options.proofRisk;
    const measured = prior?.base === binding.base_sha && prior.candidate === binding.candidate_sha &&
      prior.worktree === binding.worktree ? prior.risk : null;
    const risk = effective.mode === 'panel' ? undefined : measured ?? await withReviewRisk(binding);
    const plan = { policy: effective, risk, primary: profile.review, executor, arbiter };
    const seats = options.hc ? planHcPanel({ ...plan, experiment: options.experiment }) : planReviewPanel(plan);
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal;
    signal.throwIfAborted();
    const results = await Promise.allSettled(seats.map(async (seat, i) => {
      const make = (i === 0 && makePrimary) || (isAgyReview(seat) ? makeAgy : isDevinReview(seat) ? makeDevin : makePi);
      const beforeEffect = async () => {
        signal.throwIfAborted();
        await options.beforeEffect?.();
        signal.throwIfAborted();
      };
      const backoffs = Array.isArray(options.seatRetryBackoffMs) ? options.seatRetryBackoffMs : [5_000, 15_000];
      let receipt;
      for (let retry = 0; ; retry++) {
        try {
          const position = { seat: i + 1, retry };
          receipt = await measuredReviewCall(options, 'critic', seat, () =>
            deferReviewSidecar(() => make({ ...options, signal, beforeEffect, position })(
              binding, { ...profile, review: seat, ...(profile.reviewPanel !== undefined ? { reviewPanel: policy } : {}) },
            )), { binding, ...position });
          break;
        } catch (err) {
          if (err?.reason !== 'provider_transient' || retry >= backoffs.length || signal.aborted) throw err;
          const waitMs = Number(backoffs[retry]) || 0;
          if (waitMs > 0) {
            await new Promise((resolve, reject) => {
              const onAbort = () => { clearTimeout(t); reject(signal.reason); };
              const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, waitMs);
              signal.addEventListener('abort', onAbort, { once: true });
            });
          }
          await beforeEffect();
        }
      }
      checkReceipt(receipt, binding, seat);
      const rawGated = await applySeverityGating(receipt);
      const boundFindings = rawGated.findings.map(f => {
        if (!['P0', 'P1'].includes(normalizeSeverity(f.severity))) return f;
        if (f.red_sha === undefined && f.green_sha === undefined && hasValidFinding([f]) &&
            binding.candidate_sha && binding.base_sha && binding.candidate_sha !== binding.base_sha) {
          return { ...f, red_sha: binding.candidate_sha, green_sha: binding.base_sha };
        }
        return f;
      });
      const gated = { ...rawGated, findings: boundFindings };
      if (gated.findings.some(f => ['P0', 'P1'].includes(normalizeSeverity(f.severity)) &&
          (f.red_sha !== binding.candidate_sha || f.green_sha !== binding.base_sha || f.red_sha === f.green_sha || !hasValidFinding([f])))) {
        deny('review_finding_sha_evidence_missing');
      }
      if (gated.findings.some(f => f.severity === 'P0' && hasValidFinding([f]))) {
        // The decision is final. Stop every unfinished model call (including
        // the primary) immediately and drain sandbox teardown before handoff.
        stop.abort(new ReviewDenied('review_panel_p0'));
      }
      return gated;
    }));
    options.signal?.throwIfAborted();
    const reviews = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    const all = reviews.flatMap(r => r.findings);
    const { blocking, nonBlocking } = partitionFindingsBySeverity(all);
    const p0 = blocking.some(f => f.severity === 'P0');
    const failed = results.find(r => r.status === 'rejected');
    if (failed && !stop.signal.aborted) {
      // Never retry a whole panel and erase an already emitted objection.
      if (seats.length === 1) throw failed.reason;
      throw new ReviewDenied(`review_panel_incomplete:${failed.reason?.message}`, { cause: failed.reason });
    }
    // Normally this is the pinned primary. If a secondary proved P0 first,
    // retain its genuine receipt rather than attributing it to an aborted seat.
    const anchor = results[0].status === 'fulfilled' ? results[0].value : reviews.find(r =>
      r.findings.some(f => f.severity === 'P0' && hasValidFinding([f])));
    if (reviews.some(r => r.tree_sha !== anchor.tree_sha)) deny('review_panel_subject_mismatch');
    const soft = deduplicateFindings([...nonBlocking, ...reviews.flatMap(r => r.sidecar_findings ?? [])]);
    await applySeverityGating({ status: 'PASS', findings: soft }, { journal: options.journal,
      taskId: binding.task_id, candidateSha: binding.candidate_sha, round: binding.review_round ?? 1 });
    const findings = deduplicateFindings(blocking);
    const objections = reviews.filter(r => r.status === 'REWORK');
    let status = p0 ? 'REWORK' : reviews.some(r => r.status === 'ESCALATE') ? 'ESCALATE'
      : objections.length ? 'REWORK' : 'PASS';
    let arbitration;
    if (!p0 && status === 'REWORK' && reviews.some(r => r.status === 'PASS') &&
        objections.every(r => hasValidFinding(r.findings.filter(f => normalizeSeverity(f.severity) === 'P1')))) {
      const evidence = { sha: binding.candidate_sha, votes: reviews.map(r => ({
        actual: r.actual, status: r.status, summary: r.summary, findings: r.findings,
        transcript_sha256: r.transcript_sha256 })), findings };
      arbitration = await resolveArbitration({ attempt: { ...binding, executor }, critic: seats[0], arbiter,
        subjectDigest: binding.subject_digest, maxHarm: maxHarmOf(blocking), dodViolation: hasDodViolation(blocking),
        trigger: { kind: 'panel_p1_conflict', trigger: 'panel_disagreement', evidence },
        arbitrate: req => measuredReviewCall(options, 'arbiter', req.arbiter, () => makeArbiter({
          ...options, prompt: [options.reviewContext?.skills, options.reviewContext?.taste,
            options.reviewContext?.rules, options.prompt].filter(Boolean).join('\n\n') })(req), { binding }),
        allowSameFamily: policy.allowSameFamily === true });
      options.signal?.throwIfAborted();
      status = arbitration.decision === 'accept_with_notes' ? 'PASS'
        : arbitration.decision === 'directed_rework' ? 'REWORK'
        : (arbitration.decision === 'hold' && arbitration.reason === 'arbiter_unavailable') ? 'REWORK'
        : 'ESCALATE';
    }
    const arbiterUnavailableFallback = arbitration?.decision === 'hold' && arbitration?.reason === 'arbiter_unavailable';
    const arbitrationArbiter = arbitration?.receipt?.arbiter ?? arbiter;
    const arbitrationSameFamily = Boolean(
      arbitration && !arbiterUnavailableFallback && policy.allowSameFamily === true &&
      seats.some(seat => triadOverlapsFamily({ executor, critic: seat, arbiter: arbitrationArbiter })),
    );
    const sameFamilyReview = reviews.some(r => r.same_family_review === true) || arbitrationSameFamily;
    return { ...anchor, status, verdict: verdicts[status], findings: status === 'PASS' ? [] : findings,
      summary: arbiterUnavailableFallback
        ? `Arbiter unavailable; enforcing ${findings.length} evidenced P1 finding(s) as REWORK.`
        : arbitration?.notes ?? arbitration?.directive ?? arbitration?.question ?? arbitration?.reason ??
          reviews.find(r => r.status === status)?.summary ?? anchor.summary,
      excerpt: status === 'PASS' ? undefined : arbitration?.directive ?? objections.find(r => r.excerpt)?.excerpt,
      severity_gated: reviews.some(r => r.severity_gated), sidecar_findings: soft,
      ...(sameFamilyReview ? { same_family_review: true } : {}),
      usage: sumUsages(reviews.map(r => r.usage)),
      panel: { mode: policy.mode, seats, reviews, ...(arbitration && { arbitration }) } };
  };
}
