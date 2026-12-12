import { posix } from 'node:path';
import { buildSourceIndex } from './source-index.mjs';
export { extractImports, resolveLocalImports } from './source-index.mjs';

export const CORE_SENSITIVE_PATHS = Object.freeze(new Set([
  'board_pipeline/source-index.mjs', 'board_pipeline/blast-radius.mjs', 'board_pipeline/code-context.mjs',
  'board_pipeline/acceptance.mjs', 'board_pipeline/controller.mjs',
  'board_pipeline/tamper-gate.mjs', 'board_pipeline/scope-fence.mjs',
  'board_pipeline/pi-guard.cjs', 'board_pipeline/cmd-guard.mjs',
  'board_pipeline/agy-landlock.py', 'board_pipeline/review-runner.mjs', 'board_pipeline/review-evidence.mjs',
  'board_pipeline/review-focus.mjs', 'board_pipeline/scope-lock.mjs', 'board_pipeline/scope-lock-scheduler.mjs',
  'board_pipeline/run-isolated.mjs', 'board_pipeline/run-transport.mjs', 'board_pipeline/native-board.mjs',
  'board_pipeline/mandatory-proof.mjs', 'board_pipeline/mutation-gate.mjs', 'board_pipeline/crap-gate.mjs',
  'board_pipeline/worker-runtime.mjs', 'board_pipeline/worker-session-usage.mjs', 'board_pipeline/runtime.mjs',
  'board_pipeline/review-policy.mjs', 'board_pipeline/review-panel.mjs', 'board_pipeline/devin-review.mjs',
]));

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]*\.py$|_test\.py$/;

const sorted = items => Object.freeze([...items].sort());

export function analyzeBlastRadius({ repoRoot = '.', changedPaths = [], maxFiles = 2000 } = {}) {
  return blastRadiusFromIndex(buildSourceIndex(repoRoot, { maxFiles }), changedPaths);
}

export function blastRadiusFromIndex({ importersByFile: graph, truncated }, changedPaths) {
  const changed = new Set(changedPaths.map(path => path.trim().replaceAll('\\', '/'))
    .filter(Boolean).map(path => posix.normalize(path)));
  const dependents = new Set();
  function expand(frontier) {
    const next = new Set();
    for (const path of frontier) {
      for (const caller of graph.get(path) ?? []) {
        if (!changed.has(caller) && !dependents.has(caller)) {
          dependents.add(caller);
          next.add(caller);
        }
      }
    }
    return next;
  }
  const direct = expand(changed);
  expand(direct);
  const high = truncated || changed.size > 10 || dependents.size >= 8 || [...changed].some(path => CORE_SENSITIVE_PATHS.has(path));
  const medium = direct.size >= 2 || dependents.size >= 3;
  return Object.freeze({
    changedPaths: sorted(changed), directImporters: sorted(direct), transitiveDependents: sorted(dependents),
    affectedTests: sorted([...changed, ...dependents].filter(path => TEST_PATH.test(path))),
    riskLevel: high ? 'high' : medium ? 'medium' : 'low', truncated,
  });
}

// The pre-execution contract is data in the digest-bound brief, never argv.
// Every writer needs it; a directory fence is an opaque prospective diff.
function writerInvariant(brief) {
  const blocks = [...String(brief).matchAll(/^```invariant-spec\s*\n([\s\S]*?)^```[ \t]*$/gm)];
  let contract;
  if (blocks.length === 1) try { contract = JSON.parse(blocks[0][1]); } catch { /* Reject below. */ }
  const text = v => typeof v === 'string' && !!v.trim();
  if (!text(contract?.property) || !text(contract.domain) || !text(contract.oracle) ||
      !Array.isArray(contract.tests) || !contract.tests.length || !contract.tests.every(text)) {
    return null;
  }
  return { property: contract.property, domain: contract.domain, oracle: contract.oracle, tests: contract.tests };
}

export function writerProofPlan(brief, report) {
  const invariant = writerInvariant(brief);
  if (!invariant) throw new Error('writer_invariant_spec_required');
  return { ...invariant, ...diffTestPlan(report) };
}

// HC may receive just the card while the earlier validator saw a combined
// operator brief. Preserve any absent or different proof fields verbatim.
export function writerProofHint(brief, plan, hasBlastSummary) {
  const { property, domain, oracle, tests, suite, affectedTests } = plan;
  const proof = JSON.stringify({ property, domain, oracle, tests });
  return [
    JSON.stringify(writerInvariant(brief)) !== proof && 'Pinned invariant: ' + proof,
    'Pre-execution test scope: ' + suite + '. The controller selects final L1 from the committed change.',
    suite === 'affected' && (!hasBlastSummary || affectedTests.length > 3 ||
      affectedTests.some(path => path.length > 80)) && 'Affected tests: ' + affectedTests.join(', '),
  ].filter(Boolean).join('\n');
}

export function diffTestPlan(report, opaque = false) {
  const paths = report.changedPaths;
  const full = opaque || report.truncated || !paths.length || !report.affectedTests.length ||
    paths.some(p => p.endsWith('/') || p.startsWith('board_pipeline/') || /(?:schema|migration)|\.sql$/i.test(p));
  return { suite: full ? 'full' : 'affected', affectedTests: report.affectedTests };
}

export function formatBlastRadiusSummary(report) {
  const { changedPaths, directImporters, transitiveDependents, affectedTests, riskLevel, truncated } = report;
  const sample = paths => paths.slice(0, 3).map(path => {
    const label = path.replace(/[\x00-\x1f\x7f]/g, '?');
    return label.length > 80 ? label.slice(0, 77) + '...' : label;
  }).join(', ') || 'none';
  return `Blast radius: ${riskLevel} risk${truncated ? ' (scan truncated)' : ''}. Changed: ${changedPaths.length}; ` +
    `direct importers: ${directImporters.length}; dependents (up to 2 hops): ${transitiveDependents.length}; affected tests: ${affectedTests.length}.\n` +
    `Top direct importers: ${sample(directImporters)}\nAffected tests: ${sample(affectedTests)}`;
}
