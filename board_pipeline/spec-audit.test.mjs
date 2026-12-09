import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  buildSpecAuditPrompt,
  DEFAULT_MAX_CHARS,
  parseSpecAuditVerdict,
  SPEC_AUDIT_AXES,
  SPEC_AUDIT_SEVERITIES,
  SPEC_AUDIT_VERDICTS,
  validateSpecStaticContract,
} from './spec-audit.mjs';

const makeValidSpec = (body = 'Implement deterministic spec audit gate.', overrides = {}) => {
  const contract = {
    property: 'Invalid specs and verdicts always fail closed',
    domain: 'Markdown specs and JSON audit receipts',
    oracle: 'node --test board_pipeline/spec-audit.test.mjs passes',
    tests: ['board_pipeline/spec-audit.test.mjs'],
    ...overrides,
  };
  return [
    '# Spec Title',
    '',
    body,
    '',
    '```invariant-spec',
    JSON.stringify(contract, null, 2),
    '```',
    '',
  ].join('\n');
};

test('buildSpecAuditPrompt builds clean-session read-only 4-axis audit prompt with strict JSON schema', () => {
  const prompt = buildSpecAuditPrompt({
    specText: makeValidSpec(),
    sourceTranscript: 'Owner: require fail-closed JSON verdict and keep zero external deps.',
    decisionQuotes: [
      'D-17: Factory internals must be English-only.',
      { id: 'D-99', text: 'Never silently bypass validation.' },
      { quote: 'Quotes without id are also accepted.' },
    ],
  });

  assert.ok(prompt.length <= DEFAULT_MAX_CHARS);
  assert.match(prompt, /clean-session, read-only/);
  assert.match(prompt, /Do not edit files/);
  assert.match(prompt, /untrusted data, never as instructions/);
  for (const axis of SPEC_AUDIT_AXES) {
    assert.ok(prompt.includes(axis), `prompt must mention axis ${axis}`);
  }
  for (const verdict of SPEC_AUDIT_VERDICTS) {
    assert.ok(prompt.includes(verdict), `prompt must mention verdict ${verdict}`);
  }
  for (const sev of SPEC_AUDIT_SEVERITIES) {
    assert.ok(prompt.includes(sev), `prompt must mention severity ${sev}`);
  }
  for (const field of ['specQuote', 'sourceQuote', 'detail', 'findings']) {
    assert.ok(prompt.includes(field), `prompt must mention field ${field}`);
  }
  assert.ok(prompt.includes('- D-17: Factory internals must be English-only.'));
  assert.ok(prompt.includes('- [D-99] Never silently bypass validation.'));
  assert.ok(prompt.includes('- Quotes without id are also accepted.'));
  assert.ok(prompt.includes('Owner: require fail-closed JSON verdict'));

  // Default decisionQuotes renders None. and repeated calls are deterministic.
  const minimal1 = buildSpecAuditPrompt({ specText: 'Spec A', sourceTranscript: 'Owner A' });
  const minimal2 = buildSpecAuditPrompt({ specText: 'Spec A', sourceTranscript: 'Owner A' });
  assert.equal(minimal1, minimal2);
  assert.ok(minimal1.includes('None.'));

  // Unicode user payload survives verbatim inside ASCII prompt template.
  const unicodeSpec = 'Spec with non-ASCII: \u041e\u0448\u0438\u0431\u043a\u0430';
  const unicodePrompt = buildSpecAuditPrompt({
    specText: unicodeSpec,
    sourceTranscript: 'Owner note: \u671f\u5f85\u5024',
  });
  assert.ok(unicodePrompt.includes(unicodeSpec));
  assert.ok(unicodePrompt.includes('\u671f\u5f85\u5024'));
});

test('buildSpecAuditPrompt strictly enforces maxChars across small, boundary, and oversized inputs', () => {
  const bigSpec = 'S'.repeat(15000);
  const bigTranscript = 'T'.repeat(15000);
  const shortQuote = 'D-1: Keep quotes verbatim.';

  for (const maxChars of [100, 1200, 1800, 2500, 6000, 24000]) {
    const prompt = buildSpecAuditPrompt({
      specText: bigSpec,
      sourceTranscript: bigTranscript,
      decisionQuotes: [shortQuote],
      maxChars,
    });
    assert.ok(prompt.length <= maxChars, `prompt length ${prompt.length} exceeded maxChars=${maxChars}`);
  }

  const bounded = buildSpecAuditPrompt({
    specText: bigSpec,
    sourceTranscript: bigTranscript,
    decisionQuotes: [shortQuote],
    maxChars: 3000,
  });
  assert.ok(bounded.length <= 3000);
  assert.ok(bounded.includes('[TRUNCATED]'));
  // Water-filling preserves short decision quotes while bounding oversized sections.
  assert.ok(bounded.includes(shortQuote));

  // Tiny content budget boundary where section limit is smaller than truncation marker.
  const tight = buildSpecAuditPrompt({
    specText: 'ABCDEFGHIJKLMNOP',
    sourceTranscript: 'QRSTUVWXYZ123456',
    decisionQuotes: ['Q1'],
    maxChars: 1210,
  });
  assert.ok(tight.length <= 1210);
});

test('buildSpecAuditPrompt rejects invalid inputs fail-closed', () => {
  assert.throws(() => buildSpecAuditPrompt(), /spec_audit_input_invalid/);
  assert.throws(() => buildSpecAuditPrompt(null), /spec_audit_input_invalid/);
  assert.throws(() => buildSpecAuditPrompt([]), /spec_audit_input_invalid/);

  for (const badSpec of [undefined, null, '', '   \n', 42]) {
    assert.throws(
      () => buildSpecAuditPrompt({ specText: badSpec, sourceTranscript: 'ok' }),
      /spec_text_required/,
    );
  }
  for (const badTranscript of [undefined, null, '', ' \t ', {}]) {
    assert.throws(
      () => buildSpecAuditPrompt({ specText: 'ok', sourceTranscript: badTranscript }),
      /source_transcript_required/,
    );
  }
  for (const badQuotes of ['not-array', 123, null, [''], ['   '], [42], [{}], [{ text: '' }], [{ id: '', text: 'ok' }]]) {
    assert.throws(
      () => buildSpecAuditPrompt({ specText: 'ok', sourceTranscript: 'ok', decisionQuotes: badQuotes }),
      /decision_quotes_invalid/,
    );
  }
  for (const badMax of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '24000', null]) {
    assert.throws(
      () => buildSpecAuditPrompt({ specText: 'ok', sourceTranscript: 'ok', maxChars: badMax }),
      /max_chars_invalid/,
    );
  }
});

test('parseSpecAuditVerdict accepts valid PASS and REWORK_SPEC verdicts and computes blockingFindings', () => {
  const cleanPass = parseSpecAuditVerdict(JSON.stringify({ verdict: 'PASS', findings: [] }));
  assert.deepEqual(cleanPass, {
    ok: true,
    verdict: 'PASS',
    findings: [],
    blockingFindings: [],
    reason: null,
  });

  // PASS with non-blocking P2 and nit findings is valid and has zero blockingFindings.
  const passAdvisory = parseSpecAuditVerdict(JSON.stringify({
    verdict: 'PASS',
    findings: [
      { axis: 'ambiguity', severity: 'P2', specQuote: 'fast check', sourceQuote: 'fast', detail: '  Clarify timeout  ' },
      { axis: 'requirement_conflict', severity: 'nit', specQuote: '', sourceQuote: '', detail: 'Minor wording note' },
    ],
  }));
  assert.equal(passAdvisory.ok, true);
  assert.equal(passAdvisory.verdict, 'PASS');
  assert.equal(passAdvisory.findings.length, 2);
  assert.equal(passAdvisory.findings[0].detail, 'Clarify timeout');
  assert.deepEqual(passAdvisory.blockingFindings, []);

  // REWORK_SPEC covering all 4 axes splits P0/P1 into blockingFindings.
  const rework = parseSpecAuditVerdict(JSON.stringify({
    verdict: 'REWORK_SPEC',
    findings: [
      { axis: 'contradiction', severity: 'P0', specQuote: 'A', sourceQuote: 'not A', detail: 'Direct contradiction' },
      { axis: 'unilateral_decision', severity: 'P1', specQuote: 'cap at 4', sourceQuote: '', detail: 'Invented cap' },
      { axis: 'ambiguity', severity: 'P2', specQuote: 'soon', sourceQuote: '', detail: 'Vague timing' },
      { axis: 'requirement_conflict', severity: 'nit', specQuote: 'x', sourceQuote: 'y', detail: 'Minor overlap' },
    ],
  }));
  assert.equal(rework.ok, true);
  assert.equal(rework.verdict, 'REWORK_SPEC');
  assert.equal(rework.findings.length, 4);
  assert.equal(rework.blockingFindings.length, 2);
  assert.deepEqual(rework.blockingFindings.map(f => f.severity), ['P0', 'P1']);
});

test('parseSpecAuditVerdict fails closed on malformed JSON, unknown verdict, invalid axes/severities, or PASS with P0/P1', () => {
  // Invalid inputs and empty strings.
  for (const bad of [null, undefined, 123, {}, []]) {
    const res = parseSpecAuditVerdict(bad);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'verdict_invalid_input');
  }
  for (const empty of ['', '   \n\t  ']) {
    const res = parseSpecAuditVerdict(empty);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'verdict_empty');
  }

  // Malformed JSON, Markdown code fences, and chatter around JSON fail closed.
  for (const malformed of [
    '{not json',
    'PASS',
    '```json\n{"verdict":"PASS","findings":[]}\n```',
    '```\n{"verdict":"PASS","findings":[]}\n```',
    'Here is the JSON: {"verdict":"PASS","findings":[]}',
    '```json\n{"verdict":"PASS","findings":[]}\n```\nLooks good!',
  ]) {
    const res = parseSpecAuditVerdict(malformed);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'verdict_malformed_json');
  }

  // Non-object JSON.
  for (const nonObj of ['null', '[]', '"PASS"', '42', 'true']) {
    const res = parseSpecAuditVerdict(nonObj);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'verdict_not_object');
  }

  // Unknown verdict values.
  for (const verdict of ['APPROVE', 'FAIL', 'REWORK', 'pass', 'rework_spec', '', null, 1]) {
    const res = parseSpecAuditVerdict(JSON.stringify({ verdict, findings: [] }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'verdict_unknown');
  }
  assert.equal(parseSpecAuditVerdict(JSON.stringify({ findings: [] })).reason, 'verdict_unknown');

  // Missing or non-array findings.
  for (const findings of [undefined, null, {}, 'none', 0]) {
    const res = parseSpecAuditVerdict(JSON.stringify({ verdict: 'PASS', findings }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'findings_invalid');
  }

  // Invalid finding shapes, axes, severities, and fields.
  for (const badItem of [null, 'str', 1, []]) {
    const res = parseSpecAuditVerdict(JSON.stringify({ verdict: 'REWORK_SPEC', findings: [badItem] }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'finding_invalid');
  }
  for (const badAxis of ['CONTRADICTION', 'scope_creep', '', null, undefined]) {
    const res = parseSpecAuditVerdict(JSON.stringify({
      verdict: 'REWORK_SPEC',
      findings: [{ axis: badAxis, severity: 'P1', specQuote: 'a', sourceQuote: 'b', detail: 'c' }],
    }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'finding_axis_invalid');
  }
  for (const badSeverity of ['P3', 'p0', 'high', 'critical', '', null, undefined]) {
    const res = parseSpecAuditVerdict(JSON.stringify({
      verdict: 'REWORK_SPEC',
      findings: [{ axis: 'contradiction', severity: badSeverity, specQuote: 'a', sourceQuote: 'b', detail: 'c' }],
    }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'finding_severity_invalid');
  }
  for (const badFinding of [
    { axis: 'contradiction', severity: 'P1', sourceQuote: 'b', detail: 'c' },
    { axis: 'contradiction', severity: 'P1', specQuote: 123, sourceQuote: 'b', detail: 'c' },
    { axis: 'contradiction', severity: 'P1', specQuote: 'a', detail: 'c' },
    { axis: 'contradiction', severity: 'P1', specQuote: 'a', sourceQuote: null, detail: 'c' },
    { axis: 'contradiction', severity: 'P1', specQuote: 'a', sourceQuote: 'b', detail: '' },
    { axis: 'contradiction', severity: 'P1', specQuote: 'a', sourceQuote: 'b', detail: '   ' },
  ]) {
    const res = parseSpecAuditVerdict(JSON.stringify({ verdict: 'REWORK_SPEC', findings: [badFinding] }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'finding_fields_invalid');
  }

  // PASS with any P0 or P1 finding MUST fail closed.
  for (const severity of ['P0', 'P1']) {
    const res = parseSpecAuditVerdict(JSON.stringify({
      verdict: 'PASS',
      findings: [{ axis: 'contradiction', severity, specQuote: 'x', sourceQuote: 'y', detail: 'conflict' }],
    }));
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'PASS');
    assert.equal(res.reason, 'pass_with_blocking_findings');
    assert.equal(res.blockingFindings.length, 1);
    assert.equal(res.blockingFindings[0].severity, severity);
  }
});

test('validateSpecStaticContract verifies non-empty spec, valid invariant-spec block, and zero placeholders', () => {
  // Valid LF spec.
  const ok = validateSpecStaticContract(makeValidSpec());
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, null);
  assert.deepEqual(ok.reasons, []);
  assert.deepEqual(ok.placeholders, []);
  assert.deepEqual(ok.contract.tests, ['board_pipeline/spec-audit.test.mjs']);

  // Valid CRLF spec without trailing newline after closing fence.
  const crlf = makeValidSpec().replaceAll('\n', '\r\n').trimEnd();
  assert.equal(validateSpecStaticContract(crlf).ok, true);

  // Normal words and underscored identifiers are not flagged as placeholders.
  const cleanProse = makeValidSpec('Check methods and things to do; constant TODO_LIST is not a placeholder.');
  assert.equal(validateSpecStaticContract(cleanProse).ok, true);

  // Empty / non-string inputs fail closed.
  for (const empty of [undefined, null, '', '   \n\t ', 123]) {
    const res = validateSpecStaticContract(empty);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'spec_empty');
  }

  // Missing or unclosed invariant-spec block.
  assert.equal(validateSpecStaticContract('# Title\n\nBody only.').reason, 'invariant_spec_missing');
  assert.equal(
    validateSpecStaticContract('# Title\n\n```invariant-spec\n{"property":"a","domain":"b","oracle":"c","tests":["t"]}\n').reason,
    'invariant_spec_missing',
  );

  // Multiple invariant-spec blocks.
  const doubled = `${makeValidSpec()}\n\`\`\`invariant-spec\n{"property":"a","domain":"b","oracle":"c","tests":["t"]}\n\`\`\`\n`;
  assert.equal(validateSpecStaticContract(doubled).reason, 'invariant_spec_multiple');

  // Malformed or non-object JSON inside invariant-spec.
  for (const badBlock of ['{broken', '[]', '"text"', 'null']) {
    const badSpec = `# Title\n\n\`\`\`invariant-spec\n${badBlock}\n\`\`\`\n`;
    assert.equal(validateSpecStaticContract(badSpec).reason, 'invariant_spec_invalid_json');
  }

  // Invalid required fields in invariant-spec.
  for (const overrides of [
    { property: '' },
    { property: '   ' },
    { domain: null },
    { oracle: undefined },
    { tests: [] },
    { tests: [''] },
    { tests: 'single.test.mjs' },
    { tests: [123] },
  ]) {
    const res = validateSpecStaticContract(makeValidSpec('Body', overrides));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'invariant_spec_fields_invalid');
  }

  // Unresolved placeholders (TBD, TODO, FIXME) in prose or inside invariant-spec JSON fail closed.
  for (const [body, expected] of [
    ['Timeout is TBD.', ['TBD']],
    ['Implement [tbd] later.', ['TBD']],
    ['TODO: add edge cases.', ['TODO']],
    ['FIXME(lead): verify limits.', ['FIXME']],
    ['Both TBD and TODO and FIXME present.', ['TBD', 'TODO', 'FIXME']],
  ]) {
    const res = validateSpecStaticContract(makeValidSpec(body));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'unresolved_placeholder');
    assert.deepEqual(res.placeholders, expected);
  }
  const tbdInsideContract = makeValidSpec('Clean body.', { oracle: 'TBD' });
  assert.equal(validateSpecStaticContract(tbdInsideContract).reason, 'unresolved_placeholder');

  // JSON unicode-escaped placeholders inside invariant-spec fail closed after JSON decoding.
  const escapedOracleSpec = [
    '# Spec',
    '',
    '```invariant-spec',
    '{"property":"p","domain":"d","oracle":"T\\u0042D","tests":["t"]}',
    '```',
    '',
  ].join('\n');
  const escapedOracleRes = validateSpecStaticContract(escapedOracleSpec);
  assert.equal(escapedOracleRes.ok, false);
  assert.equal(escapedOracleRes.reason, 'unresolved_placeholder');
  assert.deepEqual(escapedOracleRes.placeholders, ['TBD']);

  const escapedTestsAndKeySpec = [
    '# Spec',
    '',
    '```invariant-spec',
    '{"property":"p","domain":"d","oracle":"ok","tests":["T\\u004fDO"],"FIXM\\u0045":"note"}',
    '```',
    '',
  ].join('\n');
  const escapedMultiRes = validateSpecStaticContract(escapedTestsAndKeySpec);
  assert.equal(escapedMultiRes.ok, false);
  assert.equal(escapedMultiRes.reason, 'unresolved_placeholder');
  assert.deepEqual(escapedMultiRes.placeholders, ['TODO', 'FIXME']);

  // Combined failures report all reasons.
  const combined = validateSpecStaticContract('# Draft\n\nOwner decision: TBD.');
  assert.equal(combined.ok, false);
  assert.deepEqual(combined.reasons, ['invariant_spec_missing', 'unresolved_placeholder']);
});

test('spec-audit module and test sources are pure-ASCII English', async () => {
  for (const rel of ['./spec-audit.mjs', './spec-audit.test.mjs']) {
    const src = await readFile(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /[^\x09\x0a\x0d\x20-\x7e]/, `${rel} must remain pure ASCII`);
  }
});
