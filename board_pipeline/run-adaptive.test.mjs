import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEVIN_OPUS_CRITIC, NEON_CRITIC } from './review-policy.mjs';
import { operatorReviewSetup } from './review-setup.mjs';
import { createTriadRouter } from './run-adaptive.mjs';

const KEYRING = '/org/freedesktop/secrets/collection/login/0';

test('P1 #1: createTriadRouter and policyFallbackTriads honor profile reviewPanel.allowSameFamily === true', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'run-adaptive-same-family-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const skillPath = join(dir, 'logika.md');
  await writeFile(skillPath, 'review skill\n');

  const prevKeyring = process.env.DF_AGY_KEYRING_ITEM;
  process.env.DF_AGY_KEYRING_ITEM = KEYRING;
  t.after(() => {
    if (prevKeyring === undefined) delete process.env.DF_AGY_KEYRING_ITEM;
    else process.env.DF_AGY_KEYRING_ITEM = prevKeyring;
  });

  const googleWorker = { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' };
  const devinWorker = { provider: 'acp-devin', model: 'swe-2-1-high' };
  const neonWithSkill = { ...NEON_CRITIC, skills: ['logika'] };

  // Base policy: primary devinWorker + NEON critic + NEON arbiter (same critic/arbiter) with googleWorker fallback.
  const basePolicy = {
    bb: devinWorker,
    arbiter: NEON_CRITIC,
    route: { checkProfile: 'unit' },
    profiles: {
      unit: {
        review: neonWithSkill,
        reviewPanel: { mode: 'panel', size: 2, allowSameFamily: true },
      },
    },
    reviewSkillFiles: { logika: skillPath },
    workerFallbacks: [googleWorker],
  };

  const reviewSetup = await operatorReviewSetup(basePolicy);
  const pinTriad = createTriadRouter({
    currentScorecard: async () => null,
    p: basePolicy,
    reviewSetup,
    ab: null,
    foreman: null,
    route: basePolicy.route,
  });
  const pinned = await pinTriad({ attempt: {} });
  assert.notEqual(pinned.outcome, 'rejected', pinned.reason ?? '');
  assert.equal(pinned.triads.length, 2);
  assert.deepEqual(pinned.triads[0].worker, devinWorker);
  assert.deepEqual(pinned.triads[1].worker, googleWorker);
  assert.deepEqual(pinned.triads[1].critic, neonWithSkill);
  assert.deepEqual(pinned.triads[1].arbiter, NEON_CRITIC);

  // Without allowSameFamily: true, a same-family workerFallback is rejected fail-closed.
  const strictPolicy = {
    bb: devinWorker,
    arbiter: DEVIN_OPUS_CRITIC,
    route: { checkProfile: 'unit' },
    profiles: {
      unit: {
        review: neonWithSkill,
        reviewPanel: { mode: 'panel', size: 2 },
      },
    },
    reviewSkillFiles: { logika: skillPath },
    workerFallbacks: [googleWorker],
  };
  const strictSetup = await operatorReviewSetup(strictPolicy);
  const strictPin = createTriadRouter({
    currentScorecard: async () => null,
    p: strictPolicy,
    reviewSetup: strictSetup,
    ab: null,
    foreman: null,
    route: strictPolicy.route,
  });
  const rejected = await strictPin({ attempt: {} });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.reason, 'review_same_family');
});
