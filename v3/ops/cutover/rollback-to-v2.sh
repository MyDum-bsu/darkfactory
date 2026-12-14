#!/usr/bin/env bash
set -euo pipefail
umask 077

DRY_RUN=0
TARGET_HOME="${HOME}"
STOP_WAIT_ITERS="${DF3_STOP_WAIT_ITERS:-30}"
STOP_WAIT_SLEEP="${DF3_STOP_WAIT_SLEEP:-0.5}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1; shift ;;
    --apply)
      DRY_RUN=0; shift ;;
    --home)
      TARGET_HOME="$2"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
Usage: rollback-to-v2.sh [--dry-run | --apply] [--home DIR]
  Clean 1-command rollback from df3 to legacy v2 darkfactory-dispatcher.service.
  Refuses to unmask/start v2 until BOTH df3 services are confirmed stopped.
  Preserves df3 Book and spools untouched as audit evidence; does not revive v2 Board.
EOF
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

if [ -n "${DF3_PREPEND_PATH:-}" ]; then
  export PATH="${DF3_PREPEND_PATH}:${PATH}"
fi

STATE_DIR="${TARGET_HOME}/.local/state/df3-live"
STOP_FILE="${STATE_DIR}/STOP"
UNIT_DIR="${TARGET_HOME}/.config/systemd/user"
V2_UNIT_NAME="darkfactory-dispatcher.service"
V2_UNIT_PATH="${UNIT_DIR}/${V2_UNIT_NAME}"
V2_BACKUP_DIR="${TARGET_HOME}/.local/state/df3/v2-backup"
V2_UNIT_BACKUP="${V2_BACKUP_DIR}/${V2_UNIT_NAME}"
V2_META_FILE="${V2_BACKUP_DIR}/v2-unit-meta.json"

log() {
  printf '[df3-rollback] %s\n' "$*"
}

is_stopped_state() {
  case "$1" in
    inactive|failed|dead|not-found|"")
      return 0 ;;
    *)
      return 1 ;;
  esac
}

stop_and_verify_df3_unit() {
  local unit="$1"
  local state
  state="$(systemctl --user is-active "${unit}" 2>/dev/null || true)"
  if ! is_stopped_state "${state}" || systemctl --user is-active --quiet "${unit}" 2>/dev/null; then
    if ! systemctl --user stop "${unit}"; then
      state="$(systemctl --user is-active "${unit}" 2>/dev/null || true)"
      if ! is_stopped_state "${state}" || systemctl --user is-active --quiet "${unit}" 2>/dev/null; then
        echo "FATAL: systemctl --user stop ${unit} failed and unit remains state=${state}; refusing to restore v2" >&2
        return 1
      fi
    fi
  fi

  local confirmed=0
  for _ in $(seq 1 "${STOP_WAIT_ITERS}"); do
    state="$(systemctl --user is-active "${unit}" 2>/dev/null || true)"
    if is_stopped_state "${state}" && ! systemctl --user is-active --quiet "${unit}" 2>/dev/null; then
      confirmed=1
      break
    fi
    sleep "${STOP_WAIT_SLEEP}"
  done

  if [ "${confirmed}" -ne 1 ]; then
    echo "FATAL: ${unit} did not reach stopped state (state=${state}); refusing to restore/start ${V2_UNIT_NAME}" >&2
    return 1
  fi

  systemctl --user disable "${unit}" 2>/dev/null || true
  log "confirmed ${unit} stopped (state=${state:-inactive})"
  return 0
}

if [ "$DRY_RUN" -eq 1 ]; then
  log "DRY-RUN rollback plan (no live services modified):"
  log "  1. Create fleet stop file ${STOP_FILE} to fence new df3 admissions"
  log "  2. Stop & disable df3-hilbert-bridge.service and df3-daemon.service and confirm BOTH are stopped (fail closed if still active)"
  log "  3. Preserve df3 Book & spools untouched under ${STATE_DIR}"
  log "  4. Unmask ${V2_UNIT_NAME}, restore archived user unit from ${V2_UNIT_BACKUP} if present, then enable & start ${V2_UNIT_NAME}"
  log "  5. Verify ${V2_UNIT_NAME} is active and df3 services remain stopped"
  log "DRY-RUN PASSED"
  exit 0
fi

# 1. Fence new df3 admissions immediately (Book and spools preserved untouched)
mkdir -p "${STATE_DIR}"
chmod 0700 "${STATE_DIR}"
: > "${STOP_FILE}"
chmod 0600 "${STOP_FILE}"
log "created df3 stop fence at ${STOP_FILE}"

# 2. Explicitly stop BOTH df3 services and verify confirmed shutdown BEFORE touching v2
stop_and_verify_df3_unit df3-hilbert-bridge.service
stop_and_verify_df3_unit df3-daemon.service

# Double-check neither df3 unit is active before unmasking/restoring v2
for unit in df3-hilbert-bridge.service df3-daemon.service; do
  st="$(systemctl --user is-active "${unit}" 2>/dev/null || true)"
  if ! is_stopped_state "${st}" || systemctl --user is-active --quiet "${unit}" 2>/dev/null; then
    echo "FATAL: ${unit} is still active (state=${st}); refusing to restore ${V2_UNIT_NAME}" >&2
    exit 1
  fi
done
log "verified both df3 services stopped (Book and spools preserved)"

# 3. Unmask & restore archived user unit (if present) for legacy v2 dispatcher
if [ -L "${V2_UNIT_PATH}" ] && [ "$(readlink "${V2_UNIT_PATH}" 2>/dev/null || true)" = "/dev/null" ]; then
  systemctl --user unmask "${V2_UNIT_NAME}"
else
  systemctl --user unmask "${V2_UNIT_NAME}" 2>/dev/null || true
fi

if [ ! -e "${V2_UNIT_PATH}" ] && [ -f "${V2_UNIT_BACKUP}" ]; then
  RESTORE_MODE="0644"
  if [ -f "${V2_META_FILE}" ] && command -v python3 >/dev/null 2>&1; then
    RESTORE_MODE="$(python3 - "${V2_META_FILE}" <<'PY'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        m = str(json.load(fh).get("mode", "644")).strip()
    if m.isdigit() and 3 <= len(m) <= 4:
        print(m)
    else:
        print("0644")
except Exception:
    print("0644")
PY
)"
  fi
  mkdir -p "${UNIT_DIR}"
  install -m "${RESTORE_MODE}" "${V2_UNIT_BACKUP}" "${V2_UNIT_PATH}"
  log "restored archived user unit ${V2_UNIT_PATH} from ${V2_UNIT_BACKUP} (mode ${RESTORE_MODE})"
fi

systemctl --user daemon-reload
systemctl --user enable --now "${V2_UNIT_NAME}"

# 4. Final verification
if ! systemctl --user is-active --quiet "${V2_UNIT_NAME}"; then
  echo "FATAL: ${V2_UNIT_NAME} failed to become active during rollback" >&2
  exit 1
fi
if systemctl --user is-active --quiet df3-daemon.service || systemctl --user is-active --quiet df3-hilbert-bridge.service; then
  echo "FATAL: df3 services still active after rollback" >&2
  exit 1
fi

log "ROLLBACK COMPLETE: ${V2_UNIT_NAME} ACTIVE, df3 services STOPPED (Book and spools preserved)"
