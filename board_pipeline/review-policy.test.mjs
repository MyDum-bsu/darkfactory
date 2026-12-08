import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import agyStream from './agy-stream.cjs';
import { agyStreamFixture } from './review-test-fixture.mjs';
import * as reviewPolicy from './review-policy.mjs';
import { assertCrossFamily, executorFamily, isolatedPiReviewRunner, l2CriticSpec } from './review-runner.mjs';
import { assertTriadIndependent } from './worker-selector.mjs';
import { operatorReviewSetup } from './review-setup.mjs';
import {
  applySeverityGating,
  buildReviewInstruction,
  detectStalledReview,
  evaluateAutoApprove,
  findingSignatureSha,
  isNeonArbiter,
  isOpusArbiter,
  isSolArbiter,
  loadApprovalPolicy,
  NEON_PI_ARBITER,
  normalizeSeverity,
  OPUS_ARBITER,
  partitionFindingsBySeverity,
  SOL_ARBITER,
} from './review-policy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SHA = 'a'.repeat(40);
const f = (severity, extra = {}) => ({ file: 'a.js', line: 3, expected: 'e', actual: 'x', severity, ...extra });

const agyModels = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon',
  'claude-sonnet-5.5', 'claude-opus-5.5'];
const agyPins = agyModels.flatMap(model => ['medium', 'high'].map(reasoningLevel => ({
  provider: model.startsWith('claude') ? 'agy' : 'google', model, reasoningLevel,
})));

test('subscription critics: exact allowlist and model family aliases', () => {
  assert.equal(typeof reviewPolicy.isAgyReview, 'function');
  assert.deepEqual(new Set(reviewPolicy.APPROVED_AGY_CRITICS.map(x => JSON.stringify([x.provider, x.model, x.reasoningLevel]))),
    new Set(agyPins.map(x => JSON.stringify([x.provider, x.model, x.reasoningLevel]))));
  for (const pin of agyPins) {
    assert.ok(reviewPolicy.isAgyReview(pin));
    const family = pin.provider === 'agy' ? 'anthropic' : 'google';
    for (const model of [pin.model, pin.model.replace('.', '-'), `${pin.model.replace('.', '-')}-${pin.reasoningLevel}`]) {
      assert.equal(executorFamily({ ...pin, model }), family, model);
    }
    for (const bad of [{ ...pin, reasoningLevel: 'low' }, { ...pin, model: `${pin.model}x` },
      { ...pin, provider: pin.provider === 'agy' ? 'anthropic' : 'agy' }, null, undefined]) {
      assert.equal(reviewPolicy.isAgyReview(bad), false);
    }
  }
});

test('subscription critics: every Agy pin attests only its own stream init', () => {
  const cwd = '/candidate';
  const streams = agyPins.map(pin => agyStreamFixture({ verdict: 'PASS' }, { cwd,
    model: pin.model === 'gemini-4-neon' && pin.reasoningLevel === 'medium' ? pin.model
      : `${pin.model.replace('.', '-')}-${pin.reasoningLevel}` }));
  for (const [i, pin] of agyPins.entries()) {
    const options = { provider: pin.provider, model: pin.model, effort: pin.reasoningLevel };
    for (const [j, stream] of streams.entries()) {
      const parse = () => agyStream.parseAgyStream(stream, cwd, options);
      if (j === i) assert.deepEqual(parse().actual, pin);
      else assert.throws(parse, { reason: 'agy_init_unattested' }, `${i}/${j}`);
    }
    assert.throws(() => agyStream.parseAgyStream(streams[i], cwd, { ...options, effort: 'max' }));
  }
});

test('subscription critics: pinned Agy reviews cannot enter Pi, even through a harness alias', async () => {
  const run = isolatedPiReviewRunner({ journal: tmpdir(), sandbox: assert.fail });
  for (const pin of agyPins) for (const review of [pin, {
    ...pin, provider: 'pi', model: `${pin.provider}/${pin.model}`,
  }]) {
    await assert.rejects(run({ executor: 'acp-devin/swe-2-1' }, { review }), { reason: 'review_profile_not_approved' });
  }
});

test('subscription critics: four known families, both Fusion roles excluded', async () => {
  const fusion = 'acp-devin/fusion-gpt-6-2-astra-high-sidekick-swe-2-1-medium';
  const swe = 'acp-devin/swe-2-1';
  const claude = { provider: 'agy', model: 'claude-sonnet-5.5', reasoningLevel: 'medium' };
  const google = reviewPolicy.NEON_CRITIC;
  for (const [pin, family] of [[claude, 'anthropic'], [google, 'google'],
    [{ provider: 'zcode', model: 'glm-5.3-flash', reasoningLevel: 'medium' }, 'glm'],
    [{ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: 'high' }, 'deepseek']]) {
    assert.deepEqual(l2CriticSpec(pin), pin);
    assert.equal(assertCrossFamily(swe, pin).critic, family);
    const arbiter = family === 'google' ? OPUS_ARBITER : google;
    assert.equal(assertTriadIndependent({ executor: fusion, critic: pin, arbiter }).critic, family);
    for (const conflict of [pin, SOL_ARBITER, swe]) {
      assert.throws(() => assertTriadIndependent({ executor: fusion, critic: pin, arbiter: conflict }));
    }
    assert.throws(() => assertCrossFamily(pin, pin), { reason: 'review_same_family' });
  }
  for (const [bb, arbiter] of [[fusion, google], [swe, SOL_ARBITER]]) {
    const setup = await operatorReviewSetup({ route: { checkProfile: 'unit' }, bb, arbiter,
      profiles: { unit: { review: claude } }, reviewSkillFiles: { logika: fileURLToPath(import.meta.url) } });
    assert.equal(setup.critic.model, claude.model);
    assert.deepEqual(setup.arbiter, arbiter);
  }
});

test('subscription critics: both Pi verdict templates carry the exact digest at the root', () => {
  const binding = { task_id: '3', candidate_sha: SHA, subject_digest: 'd'.repeat(64) };
  for (const round of [1, 2]) {
    const instruction = buildReviewInstruction({ binding, round, prompt: 'SPEC' });
    const template = instruction.match(/```json\n([^\n]+)\n```/u);
    assert.ok(template, 'the critic needs one parseable JSON verdict example');
    const verdict = JSON.parse(template[1]);
    assert.equal(verdict.subject_digest, binding.subject_digest);
    assert.ok(Array.isArray(verdict.checked_invariants));
    assert.doesNotMatch(instruction, /or a final line REVIEW_OK/);
  }
});

test('severity: normalize and partition', () => {
  assert.equal(normalizeSeverity('P0'), 'P0');
  assert.equal(normalizeSeverity('nit'), 'nit');
  assert.equal(normalizeSeverity(undefined), 'P1'); // legacy — fail-closed blocking
  assert.equal(normalizeSeverity('weird'), 'P1');
  const { blocking, nonBlocking } = partitionFindingsBySeverity(
    [f('P0'), f('P1'), f('P2'), f('nit'), f(undefined)]);
  assert.equal(blocking.length, 3);
  assert.equal(nonBlocking.length, 2);
});

test('severity gating: P2/nit only can never give REVIEW_BLOCKED', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'df-sidecar-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const verdict = { status: 'REWORK', verdict: 'REVIEW_BLOCKED',
    findings: [f('P2'), f('nit')], excerpt: 'nits', summary: 's' };
  const gated = await applySeverityGating(verdict,
    { journal, taskId: '7', candidateSha: SHA, round: 1 });
  assert.equal(gated.status, 'PASS');
  assert.equal(gated.verdict, 'REVIEW_OK');
  assert.equal(gated.severity_gated, true);
  assert.deepEqual(gated.findings, []);
  assert.equal(gated.sidecar_findings.length, 2);
  // sidecar-файл записан append-only JSONL 0600
  const sidecar = join(journal, `review-sidecar-7-${SHA}.jsonl`);
  const lines = (await readFile(sidecar, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).findings.length, 2);
});

test('severity gating: P0/P1 блокируют; смешанный P1+nit блокирует по P1', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'df-sidecar-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const verdict = { status: 'REWORK', verdict: 'REVIEW_BLOCKED',
    findings: [f('P1'), f('nit')], excerpt: 'blocking', summary: 's' };
  const gated = await applySeverityGating(verdict,
    { journal, taskId: '8', candidateSha: SHA, round: 2 });
  assert.equal(gated.status, 'REWORK');
  assert.equal(gated.verdict, 'REVIEW_BLOCKED');
  assert.deepEqual(gated.findings.map(x => x.severity), ['P1']);
  assert.deepEqual(gated.sidecar_findings.map(x => x.severity), ['nit']);
  const lines = (await readFile(join(journal, `review-sidecar-8-${SHA}.jsonl`), 'utf8')).trim().split('\n');
  assert.equal(JSON.parse(lines[0]).round, 2);
  // P0-only — sidecar не нужен, исход неизменен.
  const p0 = await applySeverityGating({ status: 'REWORK', verdict: 'REVIEW_BLOCKED',
    findings: [f('P0')], excerpt: 'x' }, { journal, taskId: '9', candidateSha: SHA, round: 1 });
  assert.equal(p0.status, 'REWORK');
  assert.equal(p0.severity_gated, undefined);
});

test('risk scores: only the eight low-product pairs can demote an ordinary P1', () => {
  const lowPairs = new Set(['1:1', '1:2', '1:3', '1:4', '2:1', '2:2', '3:1', '4:1']);
  for (let freq = 1; freq <= 10; freq++) for (let harm = 1; harm <= 10; harm++) {
    const ordinary = f('P1', { freq, harm });
    const low = lowPairs.has(`${freq}:${harm}`);
    const { blocking, nonBlocking } = partitionFindingsBySeverity([ordinary]);
    assert.equal(nonBlocking.length, Number(low), `${freq}:${harm}`);
    assert.equal(blocking.length, Number(!low));
    for (const protectedFinding of [f('P0', { freq, harm }),
      f('P1', { freq, harm, hard_taste: true }), f('P1', { freq, harm, dod_violation: true })]) {
      assert.equal(partitionFindingsBySeverity([protectedFinding]).blocking.length, 1);
    }
  }
});

test('risk scores: critical impacts override low labels in the actual verdict', async () => {
  for (const impact of ['money', 'data', 'duplicate', 'secret', 'gate-bypass']) {
    const original = Object.freeze(f('nit', { freq: 1, harm: 1, impact }));
    for (const status of ['PASS', 'REWORK', 'ESCALATE']) {
      const result = await applySeverityGating({ status, findings: [original] });
      assert.equal(result.status, status === 'PASS' ? 'REWORK' : status);
      assert.deepEqual(result.findings, [{ ...original, severity: 'P0', harm: 10 }]);
      assert.equal(result.sidecar_findings, undefined);
    }
  }
  const hard = f('nit', { freq: 1, harm: 1, hard_taste: true });
  const gated = await applySeverityGating({ status: 'PASS', findings: [hard] });
  assert.equal(gated.status, 'REWORK');
  assert.equal(gated.findings[0].severity, 'P1');
});

test('risk scores: partial ratings retain severity; malformed ratings cannot clear a verdict', async () => {
  for (const fields of [{}, { freq: 1 }, { harm: 1 }]) {
    assert.equal((await applySeverityGating({ status: 'PASS', findings: [f('P1', fields)] })).status, 'REWORK');
  }
  for (const key of ['freq', 'harm', 'frequency']) for (const bad of [0, 11, '1', 1.5, null, undefined, NaN]) {
    await assert.rejects(applySeverityGating({ status: 'PASS', findings: [f('nit', { [key]: bad })] }),
      { code: 'review_finding_risk_invalid' });
  }
  for (const fields of [{ freq: 1, frequency: 2 }, { hard_taste: 'true' }, { impact: 'unknown' }]) {
    await assert.rejects(applySeverityGating({ status: 'PASS', findings: [f('nit', fields)] }),
      { code: 'review_finding_risk_invalid' });
  }
});

test('risk scores: low findings are sidecar-only and cannot trigger a stalled review', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'df-risk-sidecar-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const low = f('P1', { frequency: 2, harm: 2 });
  for (const status of ['PASS', 'REWORK', 'ESCALATE']) {
    const opts = { journal, taskId: status, candidateSha: SHA, round: 1 };
    const out = await applySeverityGating({ status, findings: [low] }, opts);
    assert.equal(out.status, 'PASS');
    assert.deepEqual(out.findings, []);
    assert.equal(out.sidecar_findings.length, 1);
    assert.deepEqual(await applySeverityGating(out, opts), out);
    const lines = (await readFile(join(journal, `review-sidecar-${status}-${SHA}.jsonl`), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]).findings, out.sidecar_findings);
  }
  assert.equal(findingSignatureSha([low]), findingSignatureSha([]));
  const record = { gate: 'l2', findings: [low] };
  assert.equal(detectStalledReview({ roundsHistory: [record, record] }).stalled, false);
});

test('diff-scoped round 2+ instruction', () => {
  const binding = { task_id: '3', candidate_sha: SHA, subject_digest: 'c'.repeat(64) };
  const r1 = buildReviewInstruction({ binding, diffLine: 'diff mounted', subjectLine: 'subj',
    prompt: 'SPEC', round: 1 });
  assert.match(r1, /read-only review/);
  assert.match(r1, /severity/);
  const r2 = buildReviewInstruction({ binding, diffLine: 'diff mounted', subjectLine: 'subj',
    prompt: 'SPEC', round: 2, priorBlockingFindings: [f('P1', { file: 'b.js', line: 9 })] });
  assert.match(r2, /re-review round 2/);
  assert.match(r2, /b\.js:9/);
  assert.match(r2, /no NEW P0\/P1/);
  assert.match(r2, /never issue REVIEW_BLOCKED for P2\/nit/);
  assert.doesNotMatch(r2, /Review against the spec below\./);
  // round 0/undefined → полный раунд-1 промпт
  assert.match(buildReviewInstruction({ binding, diffLine: 'd', subjectLine: '', prompt: '' }),
    /read-only review/);
});

test('stalled review: repeated signature on rounds 2 and 3 → early arbiter', () => {
  const findings = [f('P1'), f('P0', { file: 'z.js' })];
  const l2 = extra => ({ gate: 'l2', findings, ...extra });
  assert.equal(findingSignatureSha(findings), findingSignatureSha([...findings].reverse()));
  assert.notEqual(findingSignatureSha(findings), findingSignatureSha([f('P1')]));
  // Подряд на раунде 2
  let d = detectStalledReview({ roundsHistory: [l2(), l2()] });
  assert.equal(d.stalled, true);
  assert.equal(d.trigger, 'no_progress');
  assert.equal(d.kind, 'stalled_findings_signature');
  assert.equal(d.round, 2);
  // Не подряд: раунд 1 и 3, раунд 2 с другими находками
  d = detectStalledReview({ roundsHistory: [l2(), l2({ findings: [f('P1', { file: 'other.js' })] }), l2()] });
  assert.equal(d.stalled, true);
  assert.equal(d.round, 3);
  // Совпадение по явному signature-полю
  d = detectStalledReview({ roundsHistory: [
    { gate: 'l2', findings: [f('P1')], signature: 'sig-x' },
    { gate: 'l2', findings: [f('P1', { file: 'other.js' })], signature: 'sig-x' }] });
  assert.equal(d.stalled, true);
  // Другие находки — прогресс, арбитр не нужен
  d = detectStalledReview({ roundsHistory: [l2(), l2({ findings: [f('P1', { file: 'other.js' })] })] });
  assert.equal(d.stalled, false);
  // Раунд 4 — уже лимит, детектор стагнации не срабатывает
  d = detectStalledReview({ roundsHistory: [l2(), l2(), l2(), l2()] });
  assert.equal(d.stalled, false);
  assert.equal(d.round, 4);
  // Пустые findings — не стагнация по сигнатуре
  d = detectStalledReview({ roundsHistory: [
    { gate: 'l2', findings: [] }, { gate: 'l2', findings: [] }] });
  assert.equal(d.stalled, false);
});

test('auto-approve: allowlist, denials, tamper/L1 gates', async t => {
  const { policy, digest } = await loadApprovalPolicy(root);
  assert.match(digest, /^[a-f0-9]{64}$/);
  const base = { policy, digest, category: 'docs', changedFiles: ['docs/a/b.md'],
    changedLines: 10, l1Passed: true, tamperPassed: true };
  assert.deepEqual(evaluateAutoApprove(base),
    { approved: true, reason: 'policy_auto_approved', policyDigest: digest });
  // Порядок fail-closed проверок
  assert.equal(evaluateAutoApprove({ ...base, l1Passed: false }).reason, 'auto_approve_requires_green_l1');
  assert.equal(evaluateAutoApprove({ ...base, l1Passed: 'yes' }).reason, 'auto_approve_requires_green_l1');
  assert.equal(evaluateAutoApprove({ ...base, tamperPassed: false }).reason, 'auto_approve_requires_clean_tamper');
  assert.equal(evaluateAutoApprove({ ...base, policy: { autoApprove: { ...policy.autoApprove, enabled: false } } })
    .reason, 'auto_approve_disabled');
  assert.equal(evaluateAutoApprove({ ...base, category: 'feature' }).reason, 'auto_approve_category_denied');
  assert.equal(evaluateAutoApprove({ ...base, category: 'typo', changedFiles: ['README.md'] }).approved, true);
  assert.equal(evaluateAutoApprove({ ...base, category: 'deps', changedFiles: ['package-lock.json'] }).approved, true);
  assert.equal(evaluateAutoApprove({ ...base, changedFiles: [] }).reason, 'auto_approve_file_limit_exceeded');
  assert.equal(evaluateAutoApprove({ ...base, changedFiles: Array(11).fill('a.md') }).reason,
    'auto_approve_file_limit_exceeded');
  assert.equal(evaluateAutoApprove({ ...base, changedLines: 401 }).reason, 'auto_approve_line_limit_exceeded');
  assert.equal(evaluateAutoApprove({ ...base, changedLines: -1 }).reason, 'auto_approve_line_limit_exceeded');
  // Пути вне allowlist / в deny / traversal / абсолютные
  for (const file of ['board_pipeline/x.md', 'ops/run.sh', 'src/a.mjs', 'docs/../secret.md',
    '/etc/passwd.md', 'C:\\tmp\\a.md', 'binary.bin']) {
    const r = evaluateAutoApprove({ ...base, changedFiles: [file] });
    assert.equal(r.approved, false, file);
    assert.equal(r.reason, 'auto_approve_path_outside_allowlist', file);
  }
  // 'docs/**/*.md' не пропускает недокумент в docs
  assert.equal(evaluateAutoApprove({ ...base, changedFiles: ['docs/x.txt'] }).approved, false);
});

test('loadApprovalPolicy: symlink and tampering fail-closed', async t => {
  const tree = await mkdtemp(join(tmpdir(), 'df-policy-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await cp(join(root, '.darkfactory'), join(tree, '.darkfactory'), { recursive: true });
  const file = join(tree, '.darkfactory', 'approval-policy.yaml');
  const original = await readFile(file, 'utf8');
  // Отключение L1/tamper через YAML — fail-closed.
  for (const text of [
    original.replace('requireGreenL1: true', 'requireGreenL1: false'),
    original.replace('requireCleanTamper: true', 'requireCleanTamper: false'),
    original.replace('enabled: true', 'enabled: [true'),
    original.replace('version: 1', 'version: 2'),
    original + '\nextra: 1\n',
  ]) {
    await writeFile(file, text);
    await assert.rejects(loadApprovalPolicy(tree), /approval_policy_invalid/);
  }
  await writeFile(file, original);
  const outside = join(tree, 'policy.yaml');
  await rename(file, outside);
  await symlink(outside, file);
  await assert.rejects(loadApprovalPolicy(tree), /approval_policy_invalid/);
});

test('severity gating: P2/nit-only ESCALATE нейтрализуется так же, как REWORK', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'df-sidecar-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const gated = await applySeverityGating({ status: 'ESCALATE', verdict: 'REVIEW_ESCALATE',
    findings: [f('P2'), f('nit')], summary: 's' },
    { journal, taskId: '12', candidateSha: SHA, round: 1 });
  assert.equal(gated.status, 'PASS');
  assert.equal(gated.verdict, 'REVIEW_OK');
  assert.deepEqual(gated.findings, []);
  assert.equal(gated.severity_gated, true);
  assert.equal(gated.sidecar_findings.length, 2);
  const lines = (await readFile(join(journal, `review-sidecar-12-${SHA}.jsonl`), 'utf8'))
    .trim().split('\n');
  assert.equal(JSON.parse(lines[0]).findings.length, 2);
  // ESCALATE с блокирующей находкой сохраняет исход.
  const blocking = await applySeverityGating({ status: 'ESCALATE', verdict: 'REVIEW_ESCALATE',
    findings: [f('P1'), f('nit')], summary: 's' },
    { journal, taskId: '13', candidateSha: SHA, round: 1 });
  assert.equal(blocking.status, 'ESCALATE');
  assert.equal(blocking.verdict, 'REVIEW_ESCALATE');
});

// Board #11994: утверждённый арбитр Neon-reviewed маршрутов — Sol (openai)
// или Opus (agy/claude-opus-5.5, anthropic) с reasoningLevel medium|high.
// Допуск первого Anthropic-арбитра освобождает OpenAI-воркеров от конфликта
// семейств: triad openai/google/anthropic остаётся строго независимой.
test('Neon arbiter admission: Sol или Opus medium|high, прочее отклоняется', () => {
  assert.deepEqual(OPUS_ARBITER, { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' });
  assert.equal(Object.isFrozen(OPUS_ARBITER), true);
  for (const reasoningLevel of ['medium', 'high']) {
    const sol = { provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel };
    const opus = { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel };
    // Прежний допуск Sol-арбитра — без изменений.
    assert.equal(isSolArbiter(sol), true);
    assert.equal(isNeonArbiter(sol), true);
    assert.equal(isOpusArbiter(sol), false);
    // Новый допуск Opus-арбитра.
    assert.equal(isOpusArbiter(opus), true);
    assert.equal(isNeonArbiter(opus), true);
    assert.equal(isSolArbiter(opus), false);
  }
  assert.equal(isNeonArbiter(SOL_ARBITER), true);
  assert.equal(isNeonArbiter(OPUS_ARBITER), true);
  // Неправильный/отсутствующий reasoningLevel, чужая модель или провайдер,
  // pi-обёртки, строки и пустые формы — не утверждены.
  for (const bad of [
    { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'low' },
    { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'xhigh' },
    { provider: 'agy', model: 'claude-opus-5.5' },
    { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'MEDIUM' },
    { provider: 'agy', model: 'claude-opus-5.5x', reasoningLevel: 'medium' },
    { provider: 'agy', model: 'gpt-6.2-sol', reasoningLevel: 'medium' },
    { provider: 'AGY', model: 'claude-opus-5.5', reasoningLevel: 'medium' },
    { provider: 'pi', model: 'agy/claude-opus-5.5', reasoningLevel: 'medium' },
    { provider: 'anthropic', model: 'claude-opus-5.5', reasoningLevel: 'medium' },
    { provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel: 'low' },
    { provider: 'openai', model: 'gpt-6.2-sol' },
    { provider: 'openai', model: 'gpt-6.2-astra', reasoningLevel: 'medium' },
    { provider: 'pi', model: 'openai/gpt-6.2-sol', reasoningLevel: 'medium' },
    NEON_PI_ARBITER,
    { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'high' },
    { provider: 'acp-devin', model: 'swe-2-high', reasoningLevel: 'medium' },
    'agy/claude-opus-5.5',
    {},
    null,
    undefined,
  ]) {
    assert.equal(isOpusArbiter(bad), false, JSON.stringify(bad));
    assert.equal(isSolArbiter(bad), false, JSON.stringify(bad));
    assert.equal(isNeonArbiter(bad), false, JSON.stringify(bad));
  }
});

test('arbiter score: every ruling carries its own 1..5 integer without scoring critic verdicts', () => {
  assert.equal(typeof reviewPolicy.validateArbiterScore, 'function', 'score validation belongs to arbitration');
  for (const decision of ['accept_with_notes', 'directed_rework', 'escalate_owner']) {
    for (const score of [1, 2, 3, 4, 5]) {
      const ruling = Object.freeze({ decision, acceptor_score: score, rationale: 'Measured impact.' });
      assert.equal(reviewPolicy.validateArbiterScore(ruling), ruling);
    }
    for (const score of [undefined, null, 0, 6, 1.5, '5']) {
      assert.throws(() => reviewPolicy.validateArbiterScore({ decision, acceptor_score: score, rationale: 'Measured impact.' }),
        { code: 'arbiter_score_invalid' });
    }
  }
  assert.throws(() => reviewPolicy.validateArbiterScore({ verdict: 'PASS', acceptor_score: 5 }), { code: 'arbiter_score_invalid' });
});

test('scored arbiter binds the requested score to an attested ruling, not a critic receipt', async t => {
  const piRoot = await mkdtemp(join(tmpdir(), 'score-arbiter-'));
  t.after(() => rm(piRoot, { recursive: true, force: true }));
  await writeFile(join(piRoot, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'fixture' } }));
  const subject_digest = 'c'.repeat(64);
  const req = { task_id: '7', subject_digest, arbiter: SOL_ARBITER };
  for (const score of [3, 6]) {
    const ruling = { subject_digest, decision: 'directed_rework', directive: 'Check bounds.', acceptor_score: score, rationale: 'Incorrect bounds.' };
    const run = reviewPolicy.scoredArbiterRunner({ piRoot, sandbox: async opts => {
      assert.match(opts.argv.at(-1), /acceptor_score/);
      const message = { type: 'message_end', message: { role: 'assistant', ...SOL_ARBITER,
        thinkingLevel: 'medium', responseId: 'resp_fixture', stopReason: 'stop',
        content: [{ type: 'text', text: JSON.stringify(ruling) }] } };
      return { code: 0, stdout: [message, { type: 'agent_settled', aborted: false }].map(x => JSON.stringify(x)).join('\n') };
    } });
    if (score === 3) assert.deepEqual(await run(req), { ...ruling, usage: null });
    else await assert.rejects(run(req), { code: 'arbiter_score_invalid' });
  }
});

test('Devin Pro critics and arbiters: exact 14-pin catalog, suffix reasoningLevel, no fusion, admitted by isNeonArbiter', () => {
  assert.equal(reviewPolicy.DEVIN_ISOLATION, 'docker-ro-pack+host-devin-landlock-ro-v1');
  assert.equal(typeof reviewPolicy.isDevinReview, 'function');
  assert.equal(typeof reviewPolicy.isDevinArbiter, 'function');
  const expectedModels = [
    ['claude-opus-5-5-high', 'high'],
    ['claude-opus-5-5-medium', 'medium'],
    ['claude-opus-5-5-xhigh', 'xhigh'],
    ['claude-sonnet-5-5-high', 'high'],
    ['claude-sonnet-5-5-medium', 'medium'],
    ['gpt-6-2-astra-high', 'high'],
    ['gpt-6-2-astra-medium', 'medium'],
    ['gpt-6-2-sol-high', 'high'],
    ['gpt-6-2-sol-medium', 'medium'],
    ['swe-2-1-high', 'high'],
    ['swe-2-1-medium', 'medium'],
    ['swe-2-1-xhigh', 'xhigh'],
    ['swe-2-high', 'high'],
    ['swe-2-medium', 'medium'],
  ];
  assert.deepEqual(
    new Set(reviewPolicy.APPROVED_DEVIN_CRITICS.map(pin => JSON.stringify([pin.provider, pin.model, pin.reasoningLevel]))),
    new Set(expectedModels.map(([model, level]) => JSON.stringify(['devin', model, level]))),
  );
  assert.deepEqual(reviewPolicy.DEVIN_OPUS_CRITIC, {
    provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high',
  });
  for (const pin of reviewPolicy.APPROVED_DEVIN_CRITICS) {
    assert.equal(reviewPolicy.isDevinReview(pin), true, pin.model);
    assert.equal(reviewPolicy.isDevinArbiter(pin), true, pin.model);
    assert.equal(reviewPolicy.isDevinArbiter({ provider: 'devin', model: pin.model }), true, pin.model);
    assert.equal(isNeonArbiter(pin), true, pin.model);
    assert.equal(reviewPolicy.isDevinReview({ provider: 'devin', model: pin.model, reasoningLevel: 'low' }), false);
    assert.equal(reviewPolicy.isDevinArbiter({ provider: 'devin', model: pin.model, reasoningLevel: 'low' }), false);
  }
  for (const bad of [
    { provider: 'devin', model: 'fusion-gpt-6-2-astra-high-sidekick-swe-2-1-medium', reasoningLevel: 'high' },
    { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'medium' },
    { provider: 'devin', model: 'swe-2-1-max', reasoningLevel: 'max' },
    { provider: 'devin', model: 'swe-2-1-fake', reasoningLevel: 'high' },
    { provider: 'DEVIN', model: 'claude-opus-5-5-high', reasoningLevel: 'high' },
    { provider: 'pi', model: 'devin/claude-opus-5-5-high', reasoningLevel: 'high' },
    null,
    undefined,
  ]) {
    assert.equal(reviewPolicy.isDevinReview(bad), false, JSON.stringify(bad));
    assert.equal(reviewPolicy.isDevinArbiter(bad), false, JSON.stringify(bad));
  }
});

test('reviewPanelPolicy: allowSameFamily and preferredSecondarySeats validation and freezing', () => {
  assert.deepEqual(reviewPolicy.reviewPanelPolicy(), { mode: 'dynamic', size: 2 });
  assert.deepEqual(reviewPolicy.reviewPanelPolicy({ size: 3 }), { mode: 'dynamic', size: 3 });

  const withSame = reviewPolicy.reviewPanelPolicy({
    mode: 'panel',
    size: 2,
    allowSameFamily: true,
    preferredSecondarySeats: [
      reviewPolicy.NEON_CRITIC,
      reviewPolicy.DEVIN_SWE_CRITIC,
      reviewPolicy.PI_SOL_CRITIC,
      reviewPolicy.ZCODE_PI_CRITIC,
    ],
  });
  assert.equal(withSame.mode, 'panel');
  assert.equal(withSame.size, 2);
  assert.equal(withSame.allowSameFamily, true);
  assert.equal(Object.isFrozen(withSame.preferredSecondarySeats), true);
  assert.equal(withSame.preferredSecondarySeats.length, 4);
  for (const seat of withSame.preferredSecondarySeats) {
    assert.equal(Object.isFrozen(seat), true);
  }
  assert.deepEqual(withSame.preferredSecondarySeats[0], reviewPolicy.NEON_CRITIC);

  const explicitFalse = reviewPolicy.reviewPanelPolicy({ allowSameFamily: false });
  assert.deepEqual(explicitFalse, { mode: 'dynamic', size: 2, allowSameFamily: false });

  // Sparse array must fail closed.
  const sparse = new Array(2);
  sparse[0] = reviewPolicy.NEON_CRITIC;

  for (const bad of [
    { allowSameFamily: 'true' },
    { allowSameFamily: 1 },
    { allowSameFamily: null },
    { allowSameFamily: undefined },
    { preferredSecondarySeats: [] },
    { preferredSecondarySeats: 'google/gemini-4-neon' },
    { preferredSecondarySeats: null },
    { preferredSecondarySeats: sparse },
    { preferredSecondarySeats: [
      reviewPolicy.NEON_CRITIC,
      reviewPolicy.DEVIN_SWE_CRITIC,
      reviewPolicy.DEVIN_OPUS_CRITIC,
      reviewPolicy.ZCODE_PI_CRITIC,
      reviewPolicy.DEEPSEEK_PI_CRITIC,
    ] },
    { preferredSecondarySeats: [{ provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'low' }] },
    { preferredSecondarySeats: [{ provider: 'devin', model: 'unapproved-model', reasoningLevel: 'high' }] },
    { preferredSecondarySeats: [{ ...reviewPolicy.NEON_CRITIC, extra: true }] },
    { preferredSecondarySeats: [null] },
    { unknownKey: true },
    { mode: undefined },
    { size: undefined },
    { mode: undefined, size: undefined },
  ]) {
    assert.throws(() => reviewPolicy.reviewPanelPolicy(bad), /review_panel_policy_invalid/, JSON.stringify(bad));
  }
  assert.deepEqual(reviewPolicy.reviewPanelPolicy(), { mode: 'dynamic', size: 2 });
  assert.deepEqual(reviewPolicy.reviewPanelPolicy(undefined), { mode: 'dynamic', size: 2 });
});
