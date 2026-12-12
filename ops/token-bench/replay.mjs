// Each array element is a model input boundary. Count each UTF-8 message
// independently, without a chat template, hidden system messages or outputs.
import { countTokens, encode } from 'gpt-tokenizer/encoding/o200k_base';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const options = { disallowedSpecial: new Set() };
export const measure = text => ({ bytes: Buffer.byteLength(text), tokens: countTokens(text, options) });
// Longest common token prefix within one role on one project. This is a
// cache opportunity only. Do not subtract it from any ledger.
export function sharedPrefix(messages) {
  const [first, ...others] = messages.map(text => encode(text, options));
  let n = first.length;
  for (const ids of others) {
    let i = 0;
    while (i < n && ids[i] === first[i]) i++;
    n = i;
  }
  return n;
}

export function ledger() {
  const rows = {};
  return {
    rows,
    session(turns) {
      for (const [i, [role, ...messages]] of turns.entries()) {
        const row = rows[role] ??= { tokens: 0, bytes: 0, historyTokens: 0, historyBytes: 0 };
        for (const message of messages) {
          const { tokens, bytes } = measure(message);
          row.tokens += tokens;
          row.bytes += bytes;
          row.historyTokens += tokens * (turns.length - i - 1);
          row.historyBytes += bytes * (turns.length - i - 1);
        }
      }
    },
  };
}

export function totals(rows) {
  const sum = key => Object.values(rows).reduce((n, r) => n + r[key], 0);
  const tokens = sum('tokens'), bytes = sum('bytes');
  return { tokens, bytes, withHistory: tokens + sum('historyTokens'), bytesWithHistory: bytes + sum('historyBytes') };
}

// Match each retained response to one budget. Clamp source, inventory and
// search responses to real available bytes. Each extra source request
// cycles through available files. Never pad a response to reach its cap. The active patch must survive even if the cap is smaller.
export async function corpus(p) {
  const ext = p.py ? '.py' : '.mjs';
  const names = p.scopes.map(scope => p.directory + '/adapter_' + scope + ext);
  const paths = [...p.allowedPaths, p.dependency, ...names.sort()];
  const text = await Promise.all(paths.map(path => readFile(join(p.tree, path), 'utf8')));
  const caller = text[3].split(p.py ? '\ndef ' : '\nexport function ')[1];
  const probe = [text[2], (p.py ? 'def ' : 'export function ') + caller];
  const searches = [p.key, 'record', 'context', 'if ', 'selected', 'scope', 'return', 'eligible'].map(term =>
    text.flatMap((body, i) => body.split('\n').flatMap((line, n) =>
      line.includes(term) ? [`${paths[i]}:${n + 1}:${line}`] : [])).join('\n'));
  return { probe, files: [text[1], ...text.slice(3), text[0]], searches,
    inventory: JSON.stringify(paths.map(path => 'candidate/' + path).sort()) };
}

const clip = (text, cap) => Buffer.from(text).subarray(0, cap).toString('utf8');

// D full patch, R round, I inventory, S source, G search, O unclassified.
// A bar separates assistant steps, spaces separate simultaneous requests.
// Split paginated diff reads into disjoint pages: a repeated path alone
// does not prove repeated bytes. O contributes no payload on either side.
export function recordedReads(trace, original, context) {
  if (trace === null) return [[original.active, ...context.probe]]; // AGY has no recoverable response bodies.
  const steps = trace.split('|').map(group => group ? group.split(' ') : []);
  assert.equal(steps.pop().length, 0, 'expected a final verdict');
  const pending = { D: original.full, R: original.active };
  const all = steps.flat();
  assert.ok(all.some(t => t[0] === (original.path.startsWith('round.') ? 'R' : 'D')));
  const left = { D: 0, R: 0 };
  for (const call of all) if (Object.hasOwn(left, call[0])) left[call[0]]++;
  let source = 0, search = 0;
  const outputs = steps.map(group => group.flatMap(call => {
    const type = call[0], n = Number(call.slice(1));
    assert.match(call, /^[DRISGO]\d+$/);
    if (type === 'O') return [];
    if (type === 'I') return [clip(context.inventory, n)];
    if (type === 'S') return [clip(context.files[source++ % context.files.length], n)];
    if (type === 'G') return [clip(context.searches[search++ % context.searches.length], n)];
    const rest = pending[type];
    const end = --left[type] === 0 ? rest.length : Math.min(n, rest.length);
    pending[type] = rest.slice(end);
    return [rest.slice(0, end)];
  }));
  // Both revisions see an identical independent caller and validation helper.
  outputs.at(-1).push(...context.probe);
  return outputs;
}

export function packedReads(packet, context) {
  assert.match(packet.text, /Batch targeted reads/);
  assert.ok(packet.packet.startsWith(packet.active));
  // Read exactly what the production packet and named parts specify.
  // A missing definition or call site is a benchmark failure, not a saving.
  for (const probe of context.probe) assert.ok(packet.packet.includes(probe.trim()), 'uncovered dependency or caller');
  // Charge a full call per file even if the reviewer can request them in parallel.
  assert.ok(packet.parts.length > 0);
  const pages = packet.parts.map(({ path, content }, i) => {
    if (packet.parts.length > 1) assert.equal(path, `review-${i + 1}.pack`);
    assert.ok(packet.text.includes(path), 'packet part not in prompt');
    assert.ok(content && Buffer.byteLength(content) <= 16 * 1024, 'unbounded page');
    return [content];
  });
  assert.equal(pages.flat().join(''), packet.packet);
  return pages;
}

export function reviewTurns(prompt, results) {
  return [['critic', prompt], ...results.map(messages => ['reviewContext', ...messages])];
}
