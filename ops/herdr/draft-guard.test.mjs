import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildRestoreText,
  chooseDraftForContext,
  draftAppearedInTranscript,
  extractHarnessDraft,
  isHarnessProgram,
  isShellProgram,
  reconcileDraftText,
  stripImagePills,
} from './app/mods/draft-guard/parser.js';

const here = dirname(fileURLToPath(import.meta.url));
const helperPath = join(here, 'app/mods/draft-guard/helper.py');

test('extractHarnessDraft extracts multiline agy prompt and strips image pills', () => {
  const screen = [
    'Assistant finished previous reply.',
    '────────────────────────────────────────────────────────────────────────',
    '> [Image #1] Check the layout bug on the second tab',
    '  and also verify the Russian text rendering cleanly.',
    '────────────────────────────────────────────────────────────────────────',
    '? for shortcuts                                      Gemini 4 Neon · xhigh',
  ].join('\n');

  const res = extractHarnessDraft(screen, 'antigravity');
  assert.ok(res);
  assert.equal(res.harness, 'antigravity');
  assert.equal(res.imagePills, 1);
  assert.equal(res.text, 'Check the layout bug on the second tab\nand also verify the Russian text rendering cleanly.');
});

test('extractHarnessDraft extracts devin prompt and ignores devin placeholders', () => {
  const realDevin = [
    '────────────────────────────────────────────────────────────',
    '❭ Refactor the parser to handle quoted paths safely',
    '────────────────────────────────────────────────────────────',
    'SWE-2.1 High · bypass                      Context: 22k / 262k',
  ].join('\n');
  const parsed = extractHarnessDraft(realDevin, 'devin');
  assert.ok(parsed);
  assert.equal(parsed.harness, 'devin');
  assert.equal(parsed.text, 'Refactor the parser to handle quoted paths safely');

  const placeholderDevin = [
    '────────────────────────────────────────────────────────────',
    '❭ Ask Devin to build features, fix bugs, or work on your code',
    '────────────────────────────────────────────────────────────',
    'SWE-2.1 High · bypass                      Context: 22k / 262k',
  ].join('\n');
  assert.equal(extractHarnessDraft(placeholderDevin, 'devin'), null);
});

test('extractHarnessDraft ignores empty agy prompts and interactive quiz screens', () => {
  const emptyAgy = [
    'Some output',
    '────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────',
    '? for shortcuts                     Gemini 4 Neon · xhigh',
  ].join('\n');
  assert.equal(extractHarnessDraft(emptyAgy, 'antigravity'), null);

  const quizScreen = [
    'Question',
    '────────────────────────────────────────────────────────',
    'Question 1/1: Pick an option?',
    '> 1. (Recommended) Option A',
    '  2. Option B',
    '  enter Select · esc Skip',
    'esc to cancel                       Gemini 4 Neon · xhigh',
  ].join('\n');
  assert.equal(extractHarnessDraft(quizScreen, 'antigravity'), null);
});

test('reconcileDraftText preserves long scrolled pasted text without truncation', () => {
  const longPaste = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}: detailed specification sentence with concrete data.`).join('\n');
  const visibleTail = longPaste.slice(-180);
  const reconciled = reconcileDraftText(visibleTail, [longPaste]);
  assert.equal(reconciled, longPaste);

  const withExtra = `${visibleTail}\nPlease prioritize item 12.`;
  const merged = reconcileDraftText(withExtra, [longPaste]);
  assert.ok(merged.startsWith('Paragraph 1:'));
  assert.ok(merged.includes('Please prioritize item 12.'));
});

test('draftAppearedInTranscript distinguishes submitted prompts from empty clears', () => {
  const draft = 'Investigate why the sqlite backup check slowed down on boot';
  const submittedScreen = [
    'User: Investigate why the sqlite backup check slowed down on boot',
    'Thinking...',
    '────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────',
    'esc to cancel                       Gemini 4 Neon · xhigh',
  ].join('\n');
  assert.equal(draftAppearedInTranscript(submittedScreen, draft), true);

  const clearedScreen = [
    'Previous unrelated turn',
    '────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────',
    '? for shortcuts                     Gemini 4 Neon · xhigh',
  ].join('\n');
  assert.equal(draftAppearedInTranscript(clearedScreen, draft), false);
});

test('chooseDraftForContext prioritizes rescued same-tab/space drafts within 24h', () => {
  const now = 1_700_000_000_000;
  const state = {
    active: {
      other: { id: 'a1', status: 'active', space: 'sp2', tab: 'tb2', cwd: '/b', text: 'other active', updatedAt: now - 1000 },
    },
    history: [
      { id: 'r1', status: 'rescued', space: 'sp1', tab: 'tb1', cwd: '/a', text: 'my rescued draft', updatedAt: now - 5000 },
      { id: 's1', status: 'sent', space: 'sp1', tab: 'tb1', cwd: '/a', text: 'already sent', updatedAt: now - 500 },
    ],
  };
  const best = chooseDraftForContext(state, { space: 'sp1', tab: 'tb1', cwd: '/a' }, now);
  assert.equal(best?.id, 'r1');
  assert.equal(buildRestoreText('[Image #1] hello world', ['/tmp/a.png']), '/tmp/a.png hello world');
  assert.equal(stripImagePills('[Image #1] [Attachment #2] actual text'), 'actual text');
  assert.equal(isShellProgram('bash'), true);
  assert.equal(isHarnessProgram('antigravity'), true);
});

test('helper.py copies files durably, deduplicates media, persists state atomically, and GCs orphans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'df-draft-guard-test-'));
  try {
    const srcImg = join(dir, 'diagram.png');
    const payload = Buffer.from('\x89PNG\r\n\x1a\nfake-png-content-123456', 'binary');
    writeFileSync(srcImg, payload);

    const draftDir = join(dir, 'drafts');
    const saveOut1 = JSON.parse(execFileSync('python3', [helperPath, 'save-files', draftDir, srcImg], { encoding: 'utf8' }));
    assert.equal(saveOut1.ok, true);
    assert.equal(saveOut1.attachments.length, 1);
    const savedPath = saveOut1.attachments[0].localPath;
    assert.equal(existsSync(savedPath), true);
    assert.equal(saveOut1.attachments[0].kind, 'image');

    // Original file deleted -> durable copy still intact!
    rmSync(srcImg);
    assert.equal(existsSync(savedPath), true);
    assert.deepEqual(readFileSync(savedPath), payload);

    // Save an orphan file and backdate its mtime > 2h so GC cleans it, while referenced survives.
    const orphanSrc = join(dir, 'orphan.txt');
    writeFileSync(orphanSrc, 'temporary orphan file');
    const orphanRes = JSON.parse(execFileSync('python3', [helperPath, 'save-files', draftDir, orphanSrc], { encoding: 'utf8' }));
    const orphanPath = orphanRes.attachments[0].localPath;
    const oldTime = new Date(Date.now() - 3 * 3600 * 1000);
    utimesSync(orphanPath, oldTime, oldTime);

    const pendingState = join(dir, 'pending.json');
    writeFileSync(pendingState, JSON.stringify({
      version: 1,
      active: {},
      history: [{ id: 'd1', status: 'rescued', text: 'survived', attachments: saveOut1.attachments, updatedAt: Date.now() }],
    }));

    const storeRes = JSON.parse(execFileSync('python3', [helperPath, 'store-save', draftDir, pendingState], { encoding: 'utf8' }));
    assert.equal(storeRes.ok, true);
    assert.equal(storeRes.gcRemoved, 1);
    assert.equal(existsSync(pendingState), false);
    assert.equal(existsSync(orphanPath), false);
    assert.equal(existsSync(savedPath), true);

    const loaded = JSON.parse(execFileSync('python3', [helperPath, 'store-load', draftDir], { encoding: 'utf8' }));
    assert.equal(loaded.history.length, 1);
    assert.equal(loaded.history[0].text, 'survived');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keys.json and darkfactory layouts wire draft-guard cleanly with zero docked panels', () => {
  const keys = JSON.parse(readFileSync(join(here, 'app/keys.json'), 'utf8'));
  assert.equal(keys.terminal['ctrl-v'], 'draft-guard.paste');
  assert.equal(keys.terminal['ctrl-shift-v'], 'draft-guard.paste');
  assert.equal(keys.terminal['shift-insert'], 'draft-guard.paste');
  assert.equal(keys.global['alt-r'], 'draft-guard.restore');
  assert.equal(keys.global['alt-shift-r'], 'draft-guard.history');
  assert.equal(keys.global['alt-a'], 'draft-guard.attach');
  assert.equal(keys.global['ctrl-shift-w'], 'draft-guard.safe-close-tab');
  assert.equal(keys.global['ctrl-shift-x'], 'draft-guard.safe-close-pane');

  for (const layoutFile of ['app/layouts/darkfactory.json', 'app/layouts/darkfactory-wide.json']) {
    const layout = JSON.parse(readFileSync(join(here, layoutFile), 'utf8'));
    const work = layout.children.find((c) => c.id === 'work');
    const block = work?.children?.find((c) => c.id === 'draft-guard');
    assert.ok(block, `${layoutFile} missing draft-guard block`);
    assert.equal(block.content.mod, 'draft-guard');
    assert.equal(block.size.px, 0, `${layoutFile} draft-guard must be 0px invisible daemon`);
  }
});
