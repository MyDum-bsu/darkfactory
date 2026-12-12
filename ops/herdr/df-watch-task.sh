#!/usr/bin/env bash
# df-watch-task.sh — multi-slot live monitor for the Darkfactory hc runtime.
#
# Scans `daemon-state*/attempt.json` and `daemon*.log` once per refresh.
# Lists numbered slots and named fleet projects separately. Streams the
# worker session for each selected attempt via `hc read -- <threadId>`.
#
# Read-only: the script never writes into state directories, never signals
# workers, and never mutates the board. JSON extraction uses the host Node
# runtime (Node >= 22 is a factory host requirement), so no extra tooling is
# needed beyond bash, coreutils and the hc CLI.
#
# Usage:
#   df-watch-task.sh [TASK_ID] [--state-root DIR] [--slot N] [--lines N]
#                    [--interval SEC] [--once|--watch] [--no-stream]
#
# Options:
#   TASK_ID            show this Board task only, without shared logs
#   --state-root DIR   daemon state root (default: $DF_STATE_ROOT or
#                      ${XDG_STATE_HOME:-~/.local/state}/darkfactory)
#   --slot N           show only slot N (any positive integer); default
#                      shows all discovered slots
#   --lines N          lines of log / live output per slot (default: 20)
#   --interval SEC     refresh delay in watch mode (default: 5)
#   --once             render once and exit (default)
#   --watch            re-render in a loop, clearing the screen each pass
#   --no-stream        skip `hc read` live streaming (state + logs only)

set -euo pipefail
LC_ALL=C
export LC_ALL

state_root=''
slot_filter=''
task_filter=''
lines=20
interval=5
watch_mode=false
stream=true

usage() {
  sed -n '1d; /^#/!q; s/^# \{0,1\}//p' -- "$0" >&2
}

while (($#)); do
  case "$1" in
    --state-root)
      if (($# < 2)) || [[ -z "$2" ]]; then usage; exit 2; fi
      state_root="$2"; shift 2 ;;
    --slot)
      if (($# < 2)) || [[ -z "$2" ]]; then usage; exit 2; fi
      slot_filter="$2"; shift 2 ;;
    --lines)
      if (($# < 2)) || [[ -z "$2" ]]; then usage; exit 2; fi
      lines="$2"; shift 2 ;;
    --interval)
      if (($# < 2)) || [[ -z "$2" ]]; then usage; exit 2; fi
      interval="$2"; shift 2 ;;
    --once) watch_mode=false; shift ;;
    --watch) watch_mode=true; shift ;;
    --no-stream) stream=false; shift ;;
    # Bare `exit` propagates the status of the usage printout itself.
    -h|--help) usage; exit ;;
    [0-9]*)
      if [[ -n "$task_filter" || ! "$1" =~ ^[1-9][0-9]{0,14}$ ]]; then usage; exit 2; fi
      task_filter="$1"; shift ;;
    *) usage; exit 2 ;;
  esac
done

if [[ -z "$state_root" ]]; then
  if [[ -n "${DF_STATE_ROOT:-}" ]]; then
    state_root="$DF_STATE_ROOT"
  else
    state_root="${XDG_STATE_HOME:-$HOME/.local/state}/darkfactory"
  fi
fi

# --slot accepts any positive integer: the factory is not capped at four
# slots, and two-digit workers (S8/S9/S10+) are first-class. Leading zeroes
# are canonicalized so `04` and `4` address the same slot.
if [[ -n "$slot_filter" ]]; then
  if [[ ! "$slot_filter" =~ ^0*[1-9][0-9]*$ ]]; then
    printf 'df-watch-task: --slot must be a positive integer >= 1\n' >&2
    exit 2
  fi
fi

# --lines and --interval are interpolated into tail/sleep invocations, so
# they must be plain positive integers: anything else is a usage error
# (exit 2) instead of a half-broken render loop.
if [[ ! "$lines" =~ ^0*[1-9][0-9]*$ ]]; then
  printf 'df-watch-task: --lines must be a positive integer >= 1\n' >&2
  exit 2
fi
if [[ ! "$interval" =~ ^0*[1-9][0-9]*$ ]]; then
  printf 'df-watch-task: --interval must be a positive integer >= 1\n' >&2
  exit 2
fi

# One process and a single state-root scan per refresh. Keep the installed
# monitor self-contained. Only log tails and explicitly enabled hc reads
# need child processes, both with fixed argv and a bounded output buffer.
render_once() {
  node --input-type=module - "$state_root" "$slot_filter" "$lines" "$stream" "$task_filter" <<'NODE'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';

const [root, filter, lines, stream, task] = process.argv.slice(2);
const canonical = digits => digits.replace(/^0+(?=\d)/, '');
const slots = new Map();
const rule = '-'.repeat(60);
const label = text => text
  .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
  .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g, '')
  .replace(/\x1b[@-Z\\-_]/g, '')
  .replace(/[\r\n]+/g, ' ')
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function rowFor(stem) {
  // Unnumbered fleet projects are independent of the legacy S1 layout.
  // Never let the newest project overwrite another project's active task.
  const fleet = /^daemon-(?:state-)?fleet-(.+)$/s.exec(stem)?.[1];
  const digit = /(?:-s|slot-?)([0-9]+)$/.exec(stem)?.[1];
  const slot = canonical(digit ?? (fleet ? '' : '1'));
  if (slot === '0' || (filter && slot !== canonical(filter))) return null;
  const id = fleet ? 'Fleet ' + fleet : 'S' + slot;
  if (!slots.has(id)) slots.set(id, { id, slot, fleet });
  return slots.get(id);
}

function newest(row, key, path) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isFile() && (!row[key] || stat.mtimeNs > row[key].mtimeNs)) {
      row[key] = { path, mtimeNs: stat.mtimeNs };
    }
  } catch { /* A concurrent rotation may remove a snapshot. */ }
}

let entries = [];
try { entries = readdirSync(root, { withFileTypes: true }); }
catch (error) {
  if (error.code !== 'ENOENT') {
    console.error('df-watch-task: cannot read state root');
    process.exit(1);
  }
}
for (const dirent of entries) {
  const { name } = dirent;
  const state = dirent.isDirectory() && name.startsWith('daemon-state');
  const log = dirent.isFile() && name.startsWith('daemon') && name.endsWith('.log');
  if (!state && !log) continue;
  const row = rowFor(log ? name.slice(0, -4) : name);
  if (row) newest(row, state ? 'attempt' : 'log', state ? join(root, name, 'attempt.json') : join(root, name));
}
if (filter && !task && !slots.size) rowFor('daemon-state-s' + filter);

function regular(file, read) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (stat.isFile()) return read(fd, stat);
  } catch { /* Keep the other slots visible if this file vanished or is invalid. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

function field(data, ...keys) {
  for (const key of keys) {
    const value = data?.[key];
    if (typeof value === 'string' && value) return value;
    if (Number.isFinite(value)) return String(value);
  }
  return '';
}

function tail(command, args, fd = 'ignore') {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10_000,
    killSignal: 'SIGKILL', maxBuffer: 2 ** 20, stdio: [fd, 'pipe', 'ignore'] });
  if (result.status !== 0 || result.error) return false;
  const rows = result.stdout.split('\n');
  if (rows.at(-1) === '') rows.pop();
  for (const line of rows.slice(-Number(lines))) console.log('  ' + label(line));
  return true;
}

const numeric = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
const rows = [...slots.values()].sort((a, b) => Number(Boolean(a.fleet)) - Number(Boolean(b.fleet)) ||
  (a.fleet ? a.id.localeCompare(b.id) : numeric(a.slot, b.slot)));
let found = false;
for (const { id, attempt, log } of rows) {
  const data = attempt && regular(attempt.path, (fd, stat) =>
    stat.size <= 4 * 1024 * 1024 ? JSON.parse(readFileSync(fd, 'utf8')) : null);
  const taskId = field(data, 'task_id', 'taskId');
  if (task && taskId !== task) continue;
  console.log(rule);
  console.log('%s  (state root: %s)', label(id), label(root));
  console.log(rule);
  if (!attempt) console.log('  no daemon-state*/attempt.json for this slot');
  else if (!data || typeof data !== 'object' || Array.isArray(data)) console.log('  (attempt unreadable)');
  else {
    found = true;
    const thread = field(data, 'thread_id', 'threadId', 'worker_thread_id', 'hc_thread_id', 'runtime_id', 'runtimeId');
    const phase = field(data, 'phase', 'status', 'state');
    const worktree = field(data, 'worktree', 'cwd');
    console.log('  attempt:  ' + label(attempt.path));
    console.log('  task:     ' + label(taskId || '—'));
    console.log('  phase:    ' + label(phase || '—'));
    console.log('  thread:   ' + label(thread || '—'));
    console.log('  worktree: ' + label(worktree || '—'));
    if (stream === 'true' && thread) {
      console.log('  --- live session (hc read) ---');
      // Validate the original value. Terminal sanitization must never
      // transform an invalid id into another session's valid address.
      if (!/^[A-Za-z0-9._:-]+$/.test(thread)) console.log('  (invalid thread id — stream skipped)');
      else if (!tail('hc', ['read', '--', thread])) console.log('  (hc read unavailable or timed out)');
    }
  }
  // A controller log may span several tasks. Keep task views scoped.
  if (log && !task) {
    console.log('  --- controller log: %s (tail %s) ---', label(basename(log.path)), lines);
    if (!regular(log.path, fd => tail('tail', ['-n', lines], fd))) console.log('  (log unreadable)');
  }
  console.log();
}
if (task && !found) console.error('df-watch-task: no active attempt for task ' + task);
else if (filter && !found) console.error('df-watch-task: slot S' + canonical(filter) + ' has no active attempt snapshot');
else if (!rows.length) console.log('no daemon-state*/ directories or daemon*.log files under state root');
NODE
}

if [[ "$watch_mode" == true ]]; then
  while true; do
    clear 2>/dev/null || printf '\033[2J\033[H'
    printf 'df-watch-task — %s (refresh %ss, Ctrl-C to exit)\n\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$interval"
    render_once
    sleep "$interval"
  done
else
  render_once
fi
