// Projection of the read-only artifact response, shared by the browser and terminal.
export function buildStageDetailBlocks(artifacts) {
  const a = artifacts ?? {};
  const checks = Array.isArray(a.checks) ? a.checks : [];
  const reviews = Array.isArray(a.reviews) ? a.reviews : [];
  const gate = (kind, label) => {
    const evidence = a[kind];
    const summary = evidence?.ok === true ? 'pass' : evidence?.ok === false ? 'fail' : 'unknown';
    return { kind, label, summary, details: evidence == null ? {} : { evidence } };
  };
  const review = (kind, label, role) => {
    const entries = reviews.filter(r => r?.role === role);
    const verdicts = [...new Set(entries.map(r => r.verdict).filter(Boolean))];
    return { kind, label, summary: verdicts.join(' / ') || 'unknown', details: { reviews: entries } };
  };
  const checksStatus = checks.some(c => c?.status === 'fail') ? 'fail'
    : checks.length && checks.every(c => c?.status === 'pass') ? 'pass' : 'unknown';
  return [
    { kind: 'worker', label: 'Worker', summary: a.sha ? 'candidate recorded' : a.workerSession ? 'session recorded' : 'unknown',
      details: { session: a.workerSession ?? null, candidate: a.sha ?? null } },
    { kind: 'l1_local', label: 'L1 checks', summary: checksStatus, details: { checks } },
    gate('tamper', 'Tamper'), gate('scope_fence', 'Scope Fence'),
    review('l2_critic', 'L2 Critic', 'critic'), review('arbiter', 'Arbiter', 'arbiter'),
  ];
}
