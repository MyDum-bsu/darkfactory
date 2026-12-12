import { posix } from 'node:path';
import { buildSourceIndex } from './source-index.mjs';
export { extractImports, resolveLocalImports } from './source-index.mjs';

// Keep L1 selection, panel width and auto-approval on the same floor.
// A new controller module inherits protection without a hand-updated list.
export function isSensitiveChange(path) {
  if (typeof path !== 'string' || !path || path.startsWith('board_pipeline/') ||
      /(?:schema|migration)|\.sql$/i.test(path) || path.startsWith('.github/workflows/') ||
      /^ops\/(?:factory-(?:run|dispatch)\.mjs|local\/[^/]+\.service(?:\.in)?)$/.test(path)) return true;
  const words = path.replace(/([a-z\d])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2');
  return /(?:^|[/_.-])(?:controller|security|oauth2?|auth(?:entication|orization|n|z)?|rls|dsp)(?:[/_.-]|$)/i.test(words);
}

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
  // Discover tests through the whole bounded graph. 'dependents' marks
  // visited nodes, including every importer in a cycle. Only the compact
  // prompt projection is limited to one hop.
  let frontier = direct;
  while (frontier.size) frontier = expand(frontier);
  const high = truncated || changed.size > 10 || dependents.size >= 8 || [...changed].some(isSensitiveChange);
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
    paths.some(p => isSensitiveChange(p) || p.endsWith('/'));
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
