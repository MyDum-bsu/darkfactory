import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Defer this import so non-enrolled controllers do not need the CLI package.
export function loadBoardCli(root = join(homedir(), '.local', 'share', 'vercel-board')) {
  const { vb } = createRequire(join(root, 'package.json'))('@vercel/board/cli');
  if (typeof vb !== 'function') throw new Error('board_embedded_cli_unavailable');
  return vb;
}

export function loadSdk(root = join(homedir(), '.local', 'share', 'vercel-board')) {
  const resolve = createRequire(join(root, 'package.json'));
  return {
    board: resolve('@vercel/board').board,
    local: resolve('@vercel/board/backend-local').local,
  };
}
