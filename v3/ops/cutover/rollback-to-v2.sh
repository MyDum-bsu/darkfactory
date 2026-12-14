#!/usr/bin/env bash
set -euo pipefail
umask 077

DRY_RUN=0
TARGET_HOME="${HOME}"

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
  Preserves df3 Book and spools untouched as audit evidence; does not revive v2 Board.
EOF
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

STATE_DIR="${TARGET_HOME}/.local/state/df3-live"
STOP_FILE="${STATE_DIR}/STOP"

log() {
  printf '[df3-rollback] %s\n' "$*"
}

if [ "$DRY_RUN" -eq 1 ]; then
  log "DRY-RUN rollback plan (no live services modified):"
  log "  1. Create fleet stop file ${STOP_FILE} to fence new df3 admissions"
  log "  2. Stop & disable df3-hilbert-bridge.service and df3-daemon.service (preserving Book & spools)"
  log "  3. Unmask, enable & start darkfactory-dispatcher.service"
  log "  4. Verify darkfactory-dispatcher.service is active and df3 services are stopped"
  log "DRY-RUN PASSED"
  exit 0
fi

# 1. Fence new df3 admissions immediately
mkdir -p "${STATE_DIR}"
chmod 0700 "${STATE_DIR}"
: > "${STOP_FILE}"
chmod 0600 "${STOP_FILE}"
log "created df3 stop fence at ${STOP_FILE}"

# 2. Stop & disable df3 services (preserve Book & spools as immutable evidence)
systemctl --user stop df3-hilbert-bridge.service 2>/dev/null || true
systemctl --user disable df3-hilbert-bridge.service 2>/dev/null || true
systemctl --user stop df3-daemon.service 2>/dev/null || true
systemctl --user disable df3-daemon.service 2>/dev/null || true
log "stopped df3-hilbert-bridge.service and df3-daemon.service (Book and spools preserved)"

# 3. Unmask & restore legacy v2 dispatcher
systemctl --user unmask darkfactory-dispatcher.service 2>/dev/null || true
systemctl --user daemon-reload
systemctl --user enable --now darkfactory-dispatcher.service

# 4. Verify rollback
if ! systemctl --user is-active --quiet darkfactory-dispatcher.service; then
  echo "FATAL: darkfactory-dispatcher.service failed to become active during rollback" >&2
  exit 1
fi
if systemctl --user is-active --quiet df3-daemon.service || systemctl --user is-active --quiet df3-hilbert-bridge.service; then
  echo "FATAL: df3 services still active after rollback" >&2
  exit 1
fi

log "ROLLBACK COMPLETE: darkfactory-dispatcher.service ACTIVE, df3 services STOPPED"
