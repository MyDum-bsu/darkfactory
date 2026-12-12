// TLC gate: a clean base and an exact, named safety counterexample per mutant.
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism, freemem, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const spec = join(here, 'ControllerProtocol.tla');
const previewFaults = { TimeoutVsReturn: 'ReturnPreventsPromote', ShaSwap: 'PreviewBoundToSubject', ProtectedTimeout: 'NoProtectedEffectByTimeout' };
const auditFaults = { CreditUncheckedCopy: 'RestoreCreditRequiresVerifiedSnapshot', PromoteDrift: 'BaselineChangeRequiresOwner' };
const activationFaults = { DoneWithoutLiveEvidence: 'DoneImpliesLiveReadbackAndSmoke' };
const canonFaults = { PromoteUnexamined: 'PromoteRequiresExamPass', CompleteWithPartialDrift: 'CompleteRequiresAllHostsParity' };
const twinFaults = {
  ResolveHardStop: 'HardStopNeverResolved',
  ResolveUnverifiedQuote: 'ResolvedQuoteVerified',
  StaleAmendmentWins: 'LatestAmendmentWins',
  WeakenInvariant: 'NoInvariantWeakening',
  UncalibratedLive: 'LiveRequiresCalibration',
};
const walMutants = ['SingleLiveWriter', 'NoDuplicateSpawn', 'NoStaleCommit',
  'NoWatermarkRegression', 'NoBlindRoundClose'];
const productionMutants = { hc: 'HcReceiptAttested', scope: 'ScopeLocksDisjoint',
  review: 'MergeReviewed', owner: 'MergeAuthorized', cas: 'MergeHeadCurrent', smoke: 'RebaseSmokePassed',
  CooldownDoubleSpawn: 'NoDuplicateSpawn', ReleaseLiveWriter: 'WriterHoldsLock',
  ReviewWithoutChecks: 'ReviewImpliesRequiredChecksOnSubject', SealStaleBase: 'SealImpliesCurrentBase' };

export async function runTlc(module, config) {
  const jar = process.env.TLA_TOOLS_JAR;
  if (!jar || !isAbsolute(jar) || !(await stat(jar).catch(() => null))?.isFile()) {
    throw new Error('TLA_TOOLS_JAR must name the absolute path of an installed tla2tools.jar');
  }
  const scratch = await mkdtemp(join(tmpdir(), 'tlc-'));
  try {
    await copyFile(spec, join(scratch, 'ControllerProtocol.tla'));
    if (module !== spec) await copyFile(module, join(scratch, basename(module)));
    await writeFile(join(scratch, 'Model.cfg'), config);
    // TLC extracts standard modules into java.io.tmpdir; concurrent cases must not share them.
    const args = [`-Djava.io.tmpdir=${scratch}`, '-XX:+UseParallelGC', '-XX:ActiveProcessorCount=2', '-Xmx512m', '-jar', jar,
      '-workers', '1', '-deadlock', '-metadir', join(scratch, 'states'), '-config', 'Model.cfg', basename(module)];
    try {
      const r = await exec('java', args, { cwd: scratch, timeout: 25_000, maxBuffer: 4 << 20 });
      return { code: 0, out: r.stdout + r.stderr };
    } catch (e) {
      if (typeof e.code !== 'number') throw e;
      return { code: e.code, out: e.stdout + e.stderr };
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export function requireGreen({ code, out }) {
  if (code !== 0 || !out.includes('No error has been found')) {
    throw new Error(`TLC exit ${code}: ${out.slice(0, 2500)}\n${out.slice(-2500)}`);
  }
}

// Configurations come from the installed verifier, not the candidate's scripts.
export function expectedMutants(model) {
  if (model === 'specs/tla/ControllerProtocol.tla') return [...walMutants, ...Object.values(productionMutants)];
  if (model === 'specs/tla/RecoveryAudit.tla') return Object.values(auditFaults);
  if (model === 'specs/tla/OwnerPreview.tla') return Object.values(previewFaults);
  if (model === 'specs/tla/OwnerTwin.tla') return ['ShadowNotAuthoritative', ...Object.values(twinFaults)];
  if (model === 'specs/tla/V14Activation.tla') return Object.values(activationFaults);
  if (model === 'specs/tla/CanonDelivery.tla') return Object.values(canonFaults);
  return [];
}

export async function trustedModelCases(model) {
  if (!['OwnerTwin', 'ControllerProtocol', 'OwnerPreview', 'RecoveryAudit', 'V14Activation', 'CanonDelivery'].includes(model)) return null;
  const cfg = await readFile(join(here, `${model}.cfg`), 'utf8');
  if (model === 'OwnerPreview' || model === 'RecoveryAudit' || model === 'V14Activation' || model === 'CanonDelivery') {
    const faults = model === 'OwnerPreview' ? previewFaults : model === 'RecoveryAudit' ? auditFaults :
      model === 'CanonDelivery' ? canonFaults : activationFaults;
    return [{ cfg }, ...Object.entries(faults).map(([fault, invariant]) =>
      ({ fault, invariant, cfg: `${cfg}\nCONSTANT Fault = "${fault}"\n` }))];
  }
  if (model === 'OwnerTwin') {
    return [
      { cfg },
      { cfg: `${cfg}\nCONSTANT AllowShadowAuthority = TRUE\n`, invariant: 'ShadowNotAuthoritative' },
      ...Object.entries(twinFaults).map(([fault, invariant]) =>
        ({ fault, invariant, cfg: `${cfg}\nCONSTANT Fault = "${fault}"\n` })),
    ];
  }
  const safety = [...new Set(Object.values(productionMutants))].filter(i => !cfg.split('\n').includes(`INVARIANT ${i}`))
    .map(i => `INVARIANT ${i}\n`).join('');
  const wal = await Promise.all(walMutants.map(async (invariant, i) => ({ invariant,
    cfg: await readFile(join(here, `Mutant${i + 1}_${invariant}.cfg`), 'utf8') })));
  return [{ cfg: cfg + safety }, ...wal, ...Object.entries(productionMutants).map(([fault, invariant]) =>
    ({ cfg: `${cfg}${safety}CONSTANT ProductionFault = "${fault}"\n`, invariant, fault }))];
}

// Each independent TLC process uses two cores and up to 512 MiB of heap.
export function tlcSlots() {
  return Math.max(1, Math.floor(Math.min(availableParallelism() / 2,
    Math.min(freemem(), process.availableMemory()) / (768 * 2 ** 20))));
}

async function main() {
  const start = performance.now();
  async function mutant(module, cfg, invariant, fault = invariant) {
    const { code, out } = await runTlc(module, cfg);
    const violations = [...out.matchAll(/Invariant (\w+) is violated\./g)].map(m => m[1]);
    if (code !== 12 || violations.length !== 1 || violations[0] !== invariant) {
      throw new Error(`expected exit 12 (${invariant}), got ${code}: ${out.slice(-2500)}`);
    }
    return `mutant: OK (exit 12, ${invariant})${fault === invariant ? '' : ` [${fault}]`}`;
  }
  const bases = [], mutations = [];
  for (const name of ['ControllerProtocol', 'OwnerTwin', 'OwnerPreview', 'RecoveryAudit', 'V14Activation', 'CanonDelivery']) {
    const module = join(here, `${name}.tla`);
    const [base, ...cases] = await trustedModelCases(name);
    if (cases.length !== expectedMutants(`specs/tla/${name}.tla`).length) throw new Error(`incomplete mutant set: ${name}`);
    bases.push(async () => {
      requireGreen(await runTlc(module, base.cfg));
      return `${name} base: OK`;
    });
    for (const m of cases) mutations.push(() => mutant(module, m.cfg, m.invariant, m.fault));
  }
  // Start the slowest base first. Each job owns its scratch directory and JVM.
  // Refill free slots without batch barriers, but report in stable model order.
  const jobs = [...bases, ...mutations];
  const slots = tlcSlots();
  const results = [];
  let next = 0, failure;
  await Promise.all(Array.from({ length: Math.min(slots, jobs.length) }, async () => {
    while (!failure && next < jobs.length) {
      const index = next++;
      try { results[index] = await jobs[index](); }
      catch (error) { failure ??= error; } // Drain running JVMs and their cleanup before exiting.
    }
  }));
  if (failure) throw failure;
  for (const result of results) console.log(result);
  const twinCount = expectedMutants('specs/tla/OwnerTwin.tla').length;
  const seconds = (performance.now() - start) / 1000;
  if (seconds > 30) throw new Error(`TLC budget exceeded: ${seconds.toFixed(1)}s > 30s`);
  console.log(`tla-check: 5/5 mutants caught (WAL), ${Object.keys(productionMutants).length}/${Object.keys(productionMutants).length} production mutants caught, ${twinCount}/${twinCount} OwnerTwin mutants caught, 3/3 OwnerPreview mutants caught, 2/2 RecoveryAudit mutants caught, 1/1 V14Activation mutant caught, 2/2 CanonDelivery mutants caught, ${seconds.toFixed(1)}s`);
  // This is the existing integration entry point; do not leave trace tests orphaned.
  // conformance.test.mjs invokes this gate inside node:test. Inheriting its
  // child marker makes `node --test` silently skip the entire nested suite.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const test = await exec(process.execPath, ['--test', join(here, 'trace-validate.test.mjs')],
    { env, timeout: 30_000 }).catch(e => { throw new Error(`trace tests failed: ${e.stdout}\n${e.stderr}`); });
  process.stdout.write(test.stdout);
}

if (import.meta.main) await main();
