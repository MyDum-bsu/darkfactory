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
    inactive|failed|dead|not-found)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

# Query systemd unit active state without treating empty stdout or query errors (e.g. exit 1)
# as proof of shutdown. Prints the non-empty state token and returns 0 only for recognized
# systemd is-active responses (exit 0 for active states, exit 3/4 for non-active/not-found).
query_unit_state() {
  local unit="$1"
  local out=""
  local rc=0
  out="$(systemctl --user is-active "${unit}" 2>/dev/null)" || rc=$?
  out="${out%$'\r'}"
  if [ -z "${out}" ]; then
    return 1
  fi
  case "${rc}" in
    0)
      case "${out}" in
        active|reloading|refreshing) ;;
        *) return 1 ;;
      esac
      ;;
    3|4)
      case "${out}" in
        inactive|failed|dead|not-found|activating|deactivating|maintenance) ;;
        *) return 1 ;;
      esac
      ;;
    *)
      return 1 ;;
  esac
  printf '%s' "${out}"
  return 0
}

stop_and_verify_df3_unit() {
  local unit="$1"
  local state=""
  if ! state="$(query_unit_state "${unit}")" || ! is_stopped_state "${state}"; then
    if ! systemctl --user stop "${unit}"; then
      state=""
      if ! state="$(query_unit_state "${unit}")" || ! is_stopped_state "${state}"; then
        echo "FATAL: systemctl --user stop ${unit} failed and unit is not confirmed stopped (state=${state:-<query-error>}); refusing to restore ${V2_UNIT_NAME}" >&2
        return 1
      fi
    fi
  fi

  local confirmed=0
  local last_state="<query-error>"
  for _ in $(seq 1 "${STOP_WAIT_ITERS}"); do
    state=""
    if state="$(query_unit_state "${unit}")"; then
      last_state="${state}"
      if is_stopped_state "${state}"; then
        confirmed=1
        break
      fi
    else
      last_state="<query-error>"
    fi
    sleep "${STOP_WAIT_SLEEP}"
  done

  if [ "${confirmed}" -ne 1 ]; then
    echo "FATAL: ${unit} did not reach confirmed stopped state (state=${last_state}); refusing to restore/start ${V2_UNIT_NAME}" >&2
    return 1
  fi

  systemctl --user disable "${unit}" 2>/dev/null || true
  log "confirmed ${unit} stopped (state=${last_state})"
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
  st=""
  if ! st="$(query_unit_state "${unit}")" || ! is_stopped_state "${st}"; then
    echo "FATAL: ${unit} is not in a confirmed stopped state (state=${st:-<query-error>}); refusing to restore ${V2_UNIT_NAME}" >&2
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
v2_final_state=""
if ! v2_final_state="$(query_unit_state "${V2_UNIT_NAME}")" || [ "${v2_final_state}" != "active" ]; then
  echo "FATAL: ${V2_UNIT_NAME} failed to become active during rollback (state=${v2_final_state:-<query-error>})" >&2
  exit 1
fi
for unit in df3-daemon.service df3-hilbert-bridge.service; do
  df3_final_state=""
  if ! df3_final_state="$(query_unit_state "${unit}")" || ! is_stopped_state "${df3_final_state}"; then
    echo "FATAL: ${unit} is not confirmed stopped after rollback (state=${df3_final_state:-<query-error>})" >&2
    exit 1
  fi
done

log "ROLLBACK COMPLETE: ${V2_UNIT_NAME} ACTIVE, df3 services STOPPED (Book and spools preserved)"
