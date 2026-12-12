import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { interactiveRecovery, resume7577 } from './resume-7577.mjs';

const config = { pid: 77, seconds: 1234, ref: 'a'.repeat(32), token: 'test-value',
  helper: '/opt/bin/df-herdr-resume', cwd: '/test' };

test('OSC 7577 authenticates exact bytes, each argv element and a separate clear', () => {
  const body = 'pid=77:time=1234:argv=L29wdC9iaW4vZGYtaGVyZHItcmVzdW1l,YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE=:cwd=L3Rlc3Q=';
  const frame = text => '\x1b]7577;' + text + ':mac=' + createHash('sha256').update(text + ':test-value').digest('hex') + '\x1b\\';
  assert.equal(resume7577(config).toString(), frame(body));
  assert.equal(resume7577({ ...config, clear: true }).toString(), frame('pid=77:time=1234:clear=1'));
  for (const change of [{ token: null }, { cwd: '../tmp' }, { helper: '/bin/bash' }, { ref: 'run this' },
    { pid: -1 }, { seconds: NaN }, { cwd: '/' + 'x'.repeat(8000) }, { cwd: '/a\nb' }]) {
    assert.throws(() => resume7577({ ...config, ...change }), /resume_denied/);
  }
  assert.ok(!resume7577(config).includes(config.token));
});

test('only qualified interactive roles may arm keep and a durable close precedes keep off and clear', async () => {
  let keep = false, valid = true, badReceipt = false;
  const actions = [];
  const binding = { address: 't5', role: 'lead', createdMs: 100, cwd: '/test', ref: config.ref, rebootQualified: true };
  const params = { binding, env: { OSC7577_TOKEN: config.token }, helper: config.helper, verified: () => valid,
    closeDurably: () => { actions.push('closed'); return true; },
    write: frame => actions.push(frame.includes('clear=1') ? 'clear' : 'set'),
    hc: args => {
      assert.equal(args.at(-1), 't5');
      if (args[0] === 'keep') {
        if (!badReceipt) keep = !args.includes('--off');
        actions.push(keep ? 'on' : 'off');
      }
      return { state: 'live', address: 't5', created_ms: 100, cwd: binding.cwd, keep,
        labels: { 'darkfactory.role': 'lead', 'darkfactory.registration': binding.ref } };
    } };
  for (const change of [{ role: 'worker' }, { role: 'critic' }, { rebootQualified: false }]) {
    assert.throws(() => interactiveRecovery({ ...params, env: { ...params.env }, binding: { ...binding, ...change } }));
  }
  const api = interactiveRecovery(params);
  assert.deepEqual(params.env, {});
  valid = false;
  await assert.rejects(api.refresh(), /denied/);
  valid = true;
  await api.refresh();
  await api.refresh();
  badReceipt = true;
  await assert.rejects(api.close(), /denied/);
  assert.deepEqual(actions, ['set', 'on', 'set', 'closed', 'on']);
  badReceipt = false;
  await api.close();
  await assert.rejects(api.refresh(), /denied/);
  assert.deepEqual(actions.slice(-2), ['off', 'clear']);
});
