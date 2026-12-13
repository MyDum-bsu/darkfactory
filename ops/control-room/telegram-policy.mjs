// D-115. Only an explicitly enrolled technical question can skip a notification.
export const DEFAULT_MS = 300_000;
export const decisionKinds = ['routing', 'split', 'requeue', 'sequencing', 'triage', 'technical'];
export const technicalDefault = q => q.kind === 'technical' && q.policy.delegation === 'D-108'
  && q.policy.max_cost_cents === 0;
export const workerSource = source => source === 'worker' || source === 'astra'; // Deprecated wire alias.

// Only link to a GitHub commit for this build, or to a literal branch path.
export function githubLink(url, sha) {
  if (typeof url !== 'string' || url.length > 320 || !/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/(?:commit\/[0-9a-f]{40}|tree\/[\w.-]+(?:\/[\w.-]+)*)$/.test(url)
      || url.includes('..') || url.includes('/./')) return null;
  const [, , , , , kind, ref] = url.split('/');
  return kind === 'commit' && ref !== sha ? null : url;
}

export const publications = {
  github_branch: 'Ветка на GitHub',
  local_main: 'В локальной main',
  live_prod: 'Работает в проде',
};
