// Short-lived trusted PTY program. Only a private file receives the model
// stream. The controller independently verifies the transcript and DAG.
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { status7501 } from './status-7501.mjs';

export function runIntake(output, argv, { write = bytes => process.stdout.write(bytes), spawn = spawnSync } = {}) {
  const report = (state, phase) => write(status7501({ role: 'intake' }, { state, phase }));
  let fd;
  try {
    if (!isAbsolute(output) || basename(output) !== 'transcript.jsonl' || argv[0] !== 'pi' ||
        !argv.includes('--no-tools') || !argv.includes('--no-extensions')) throw Error('invalid_intake');
    fd = openSync(output, 'wx', 0o600);
    report('working', 'plan');
    const { OSC7577_TOKEN, ...env } = process.env;
    const child = spawn('timeout', ['-k', '5s', '180s', ...argv], { env, stdio: ['ignore', fd, 'ignore'] });
    if (child.status !== 0 || child.error) throw Error('intake_failed');
    report('done', 'planned');
    return 0;
  } catch {
    report('error', 'failed');
    return 1;
  } finally { if (fd !== undefined) closeSync(fd); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = runIntake(process.argv[2], process.argv.slice(3));
}
