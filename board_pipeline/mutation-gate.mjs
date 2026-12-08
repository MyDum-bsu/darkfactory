// Uses the same trusted job file and offline L1 runner as crap-gate.mjs.
import { gateCli, inspectEditedJs } from './crap-gate.mjs';

// Load exactly one edited module in each fresh test process. No candidate
// file is written; the original bytes must match the planned operator.
function preloadFor(mutant) {
  const payload = Buffer.from(JSON.stringify(mutant)).toString('base64');
  return `
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const m = JSON.parse(Buffer.from('${payload}', 'base64').toString());
const target = pathToFileURL(resolve(m.path)).href;
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url !== target) return loaded;
  const src = Buffer.from(loaded.source ?? readFileSync(new URL(url))).toString('utf8');
  if (src.slice(m.start, m.end) !== m.original) throw new Error('mutation_source_mismatch');
  return { ...loaded, source: src.slice(0, m.start) + m.replacement + src.slice(m.end) };
} });`;
}

export async function evaluateMutationGate({ files, riskLevel, concurrency = 1 }, run) {
  if (!['high', 'medium', 'low'].includes(riskLevel)) throw new Error('mutation_risk_invalid');
  const empty = { total: 0, killed: 0, killRate: null };
  if (riskLevel !== 'high') return { ok: true, ...empty, reason: 'not_high_risk' };
  const mutants = files.flatMap(file => inspectEditedJs(file).mutants);
  if (!mutants.length) return { ok: false, ...empty, reason: 'no_applicable_mutants' };
  const baseline = await run({});
  if (baseline.exit !== 0 || !(baseline.passed > 0)) throw new Error('mutation_baseline_failed');
  const workers = Math.max(1, Math.min(Number.isSafeInteger(concurrency) ? concurrency : 1, mutants.length));
  const results = new Array(mutants.length);
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (failed === null) {
      const index = next++;
      if (index >= mutants.length) return;
      const mutant = mutants[index];
      try {
        const outcome = await run({ mutant, preload: preloadFor(mutant) });
        const killed = outcome.exit === 1 && (outcome.assertionFailure === true || outcome.killedByTimeout === true);
        if (!killed && !(outcome.exit === 0 && outcome.passed > 0)) throw new Error('mutation_run_invalid');
        results[index] = { ...mutant, killed };
      } catch (error) {
        if (failed === null) failed = error;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  if (failed !== null) throw failed;
  const total = results.length, killed = results.filter(m => m.killed).length;
  return { ok: killed * 5 >= total * 4, total, killed, killRate: killed / total, results };
}

if (import.meta.main) await gateCli(evaluateMutationGate);
