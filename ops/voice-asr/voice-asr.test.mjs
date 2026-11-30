import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));

test('voice ASR Python contract suite passes offline without skips', () => {
  const result = spawnSync(process.env.PYTHON ?? 'python3', [
    '-B', '-m', 'unittest', 'discover', '-s', here, '-p', 'test_voice_asr.py', '-v',
  ], { encoding: 'utf8' });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /skipped=\d+/);
});
