#!/usr/bin/env bash
set -euo pipefail

# Atomically install or sync canonical `ops/bin/pi-codex` into `~/.agents/bin/pi-codex`
# (or a custom destination via `--dest PATH`).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${SCRIPT_DIR}/pi-codex"
DEST="${HOME}/.agents/bin/pi-codex"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dest)
      [ "$#" -ge 2 ] || { echo "FATAL: --dest requires a path" >&2; exit 2; }
      DEST="$2"; shift 2 ;;
    --dest=*)
      DEST="${1#*=}"; shift ;;
    -h|--help)
      echo "Usage: install-pi-codex.sh [--dest PATH]"
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

if [ ! -f "${SRC}" ]; then
  echo "FATAL: source wrapper missing: ${SRC}" >&2
  exit 1
fi

bash -n "${SRC}"

DEST_DIR="$(dirname "${DEST}")"
mkdir -p -m 0755 "${DEST_DIR}"
TMP="$(mktemp "${DEST_DIR}/.pi-codex.XXXXXX")"
trap 'rm -f "${TMP:-}"' EXIT
cp "${SRC}" "${TMP}"
chmod 0755 "${TMP}"
mv -f "${TMP}" "${DEST}"
TMP=""

echo "pi_codex_installed dest=${DEST}"
