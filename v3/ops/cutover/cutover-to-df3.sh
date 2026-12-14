#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
V3_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
FLEET_JSON="${SCRIPT_DIR}/fleet-prod.json"
GENERATOR="${SCRIPT_DIR}/generate-fleet.sh"
SYSTEMD_SRC="${SCRIPT_DIR}/systemd"

DRY_RUN=1
SKIP_BUILD=0
FORCE=0
TARGET_HOME="${HOME}"
REGISTRY=""
MIN_PERSIST_VER="0.2.2"
BRIDGE_ADDR="127.0.0.1:18741"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1; shift ;;
    --apply)
      DRY_RUN=0; shift ;;
    --skip-build)
      SKIP_BUILD=1; shift ;;
    --force)
      FORCE=1; shift ;;
    --home)
      TARGET_HOME="$2"; shift 2 ;;
    --registry)
      REGISTRY="$2"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
Usage: cutover-to-df3.sh [--dry-run | --apply] [options]
  --dry-run        Default safe mode: run preflight checks and print exact cutover plan without mutating live services
  --apply          Execute atomic cutover: build/install df3, bind Hilbert Space, stop+mask v2 dispatcher, start df3-daemon + df3-hilbert-bridge, run health check
  --skip-build     Skip `make build` (use existing v3/bin/df3)
  --force          Proceed even if legacy v2 dispatcher currently reports active jobs
  --home DIR       Target home directory (default: $HOME)
  --registry FILE  Override Herdr docs.json path
EOF
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

export PATH="${TARGET_HOME}/.local/go/bin:${TARGET_HOME}/.local/opt/node24/bin:${TARGET_HOME}/.local/bin:${HOME}/.local/go/bin:${HOME}/.local/opt/node24/bin:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin"

STATE_DIR="${TARGET_HOME}/.local/state/df3-live"
CFG_DIR="${TARGET_HOME}/.config/df3"
FLEET_YAML="${CFG_DIR}/fleet-prod.yaml"
TOKEN_FILE="${CFG_DIR}/bridge.token"
BOOK_DB="${STATE_DIR}/book.db"
BIN_DEST="${TARGET_HOME}/.local/bin/df3"
UNIT_DIR="${TARGET_HOME}/.config/systemd/user"
if [ -z "$REGISTRY" ]; then
  REGISTRY="${TARGET_HOME}/.local/state/herdr-core/default/docs.json"
fi

log() {
  printf '[df3-cutover] %s\n' "$*"
}

check_semver_ge() {
  python3 - "$1" "$2" <<'PY'
import re, sys
def parse(v):
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", v)
    if not m:
        sys.exit(1)
    return tuple(int(x) for x in m.groups())
sys.exit(0 if parse(sys.argv[1]) >= parse(sys.argv[2]) else 1)
PY
}

log "mode=$( [ "$DRY_RUN" -eq 1 ] && echo DRY-RUN || echo APPLY ) v3_dir=${V3_DIR}"

# 1. Verify toolchain and agy-persist >= 0.2.2
if ! command -v agy-persist >/dev/null 2>&1; then
  echo "FATAL: agy-persist binary not found in PATH" >&2
  exit 1
fi
PERSIST_VER="$(agy-persist --version 2>&1 | head -n 1)"
if ! check_semver_ge "$PERSIST_VER" "$MIN_PERSIST_VER"; then
  echo "FATAL: agy-persist >= ${MIN_PERSIST_VER} required, found: ${PERSIST_VER}" >&2
  exit 1
fi
log "preflight ok: ${PERSIST_VER}"

for bin in agy hc python3; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "FATAL: required binary '${bin}' not found in PATH" >&2
    exit 1
  fi
done
if [ "$SKIP_BUILD" -eq 0 ]; then
  for bin in go npm; do
    if ! command -v "$bin" >/dev/null 2>&1; then
      echo "FATAL: build toolchain '${bin}' not found in PATH" >&2
      exit 1
    fi
  done
fi

# 2. Validate fleet manifest & inspect Herdr registry spaces (read-only)
bash "${GENERATOR}" --input "${FLEET_JSON}" --home "${TARGET_HOME}" --validate-only
if [ -f "${REGISTRY}" ]; then
  bash "${GENERATOR}" --input "${FLEET_JSON}" --home "${TARGET_HOME}" --registry "${REGISTRY}" --check-registry
else
  log "WARNING: Herdr registry not found at ${REGISTRY} (expected on cloud-worker)"
  if [ "$DRY_RUN" -eq 0 ]; then
    echo "FATAL: cannot apply cutover without Herdr registry ${REGISTRY}" >&2
    exit 1
  fi
fi

# 3. Verify systemd templates exist and DO NOT reference legacy v2 Board (:44100/api/board)
for unit in df3-daemon.service df3-hilbert-bridge.service; do
  if [ ! -f "${SYSTEMD_SRC}/${unit}" ]; then
    echo "FATAL: missing unit template ${SYSTEMD_SRC}/${unit}" >&2
    exit 1
  fi
done
if grep -qE "44100|/api/board|v2-board" "${SYSTEMD_SRC}/df3-daemon.service" "${SYSTEMD_SRC}/df3-hilbert-bridge.service"; then
  echo "FATAL: legacy v2 Board reference detected in df3 systemd units" >&2
  exit 1
fi

# 4. Inspect live v2 dispatcher status (read-only)
V2_ACTIVE="unknown"
if command -v systemctl >/dev/null 2>&1; then
  V2_ACTIVE="$(systemctl --user is-active darkfactory-dispatcher.service 2>/dev/null || true)"
  [ -z "$V2_ACTIVE" ] && V2_ACTIVE="inactive"
fi
log "legacy v2 darkfactory-dispatcher.service state=${V2_ACTIVE} (v2 Board stays retired)"

if [ "$DRY_RUN" -eq 1 ]; then
  TMP_DIR="$(mktemp -d)"
  chmod 0700 "${TMP_DIR}"
  trap 'rm -rf "${TMP_DIR}"' EXIT
  TMP_YAML="${TMP_DIR}/fleet-prod.yaml"
  bash "${GENERATOR}" --input "${FLEET_JSON}" --home "${TARGET_HOME}" --output "${TMP_YAML}"
  log "dry-run rendered fleet YAML ($(wc -l < "${TMP_YAML}") lines, mode 0600)"
  log "planned --apply actions (NOT executed in --dry-run):"
  log "  1. Build v3/bin/df3 and atomically install ${BIN_DEST}"
  log "  2. Create 0700 state dirs under ${STATE_DIR} and write 0600 ${FLEET_YAML}"
  log "  3. Ensure 0600 bridge bearer token at ${TOKEN_FILE}"
  log "  4. Atomically bind dedicated Hilbert Herdr Space (sp12eaba5b0ab7bd4373adf448a39b68b0) in ${REGISTRY} (with backup)"
  log "  5. Stop & mask legacy v2 darkfactory-dispatcher.service (v2 Board stays retired)"
  log "  6. Install & start df3-daemon.service and df3-hilbert-bridge.service"
  log "  7. Verify systemd active state, df3 status --book ${BOOK_DB} --json, and authenticated GET http://${BRIDGE_ADDR}/api/factory-status"
  log "DRY-RUN PASSED (zero live changes made)"
  exit 0
fi

# ── APPLY MODE ───────────────────────────────────────────────────────────────

if [ "$FORCE" -eq 0 ] && [ "$V2_ACTIVE" = "active" ]; then
  if pgrep -f "armwrestling.*v4|mo-v4-" >/dev/null 2>&1; then
    echo "FATAL: active Armwrestling/MO-v4 run detected; wait for completion or pass --force" >&2
    exit 1
  fi
fi

# Step A: Build & atomically install ~/.local/bin/df3
if [ "$SKIP_BUILD" -eq 0 ]; then
  log "building df3 binary in ${V3_DIR}"
  (
    cd "${V3_DIR}"
    if [ ! -d web/node_modules ]; then
      (cd web && npm ci --ignore-scripts)
    fi
    make build
  )
fi
if [ ! -x "${V3_DIR}/bin/df3" ]; then
  echo "FATAL: built binary ${V3_DIR}/bin/df3 not found" >&2
  exit 1
fi
mkdir -p "$(dirname "${BIN_DEST}")"
TMP_BIN="$(mktemp "${BIN_DEST}.new.XXXXXX")"
cp "${V3_DIR}/bin/df3" "${TMP_BIN}"
chmod 0755 "${TMP_BIN}"
mv -f "${TMP_BIN}" "${BIN_DEST}"
log "installed ${BIN_DEST}"

# Step B: Provision state dirs, generate fleet YAML, ensure Hilbert Space & bridge token
bash "${GENERATOR}" --input "${FLEET_JSON}" --home "${TARGET_HOME}" --registry "${REGISTRY}" --ensure-spaces --mkdirs --output "${FLEET_YAML}"

if [ ! -f "${TOKEN_FILE}" ]; then
  python3 -c 'import secrets; print(secrets.token_hex(32))' > "${TOKEN_FILE}"
  chmod 0600 "${TOKEN_FILE}"
  log "created 0600 bridge bearer token at ${TOKEN_FILE}"
else
  chmod 0600 "${TOKEN_FILE}"
fi

# Record rollback snapshot before changing services
python3 - "${STATE_DIR}/pre-cutover-state.json" "${V2_ACTIVE}" "${BIN_DEST}" "${FLEET_YAML}" "${BOOK_DB}" <<'PY'
import json, os, sys, time
out, v2_active, bin_dest, fleet_yaml, book_db = sys.argv[1:]
payload = {
    "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "previous_v2_dispatcher_state": v2_active,
    "df3_bin": bin_dest,
    "fleet_yaml": fleet_yaml,
    "book_db": book_db,
}
with open(out, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, indent=2)
    fh.write("\n")
os.chmod(out, 0o600)
PY

rm -f "${STATE_DIR}/STOP"

# Step C: Stop & mask legacy v2 darkfactory-dispatcher.service (leaving v2 Board retired)
log "stopping and masking legacy v2 darkfactory-dispatcher.service"
systemctl --user stop darkfactory-dispatcher.service 2>/dev/null || true
systemctl --user disable darkfactory-dispatcher.service 2>/dev/null || true
systemctl --user mask darkfactory-dispatcher.service

# Step D: Install & start df3-daemon.service and df3-hilbert-bridge.service
mkdir -p "${UNIT_DIR}"
install -m 0600 "${SYSTEMD_SRC}/df3-daemon.service" "${UNIT_DIR}/df3-daemon.service"
install -m 0600 "${SYSTEMD_SRC}/df3-hilbert-bridge.service" "${UNIT_DIR}/df3-hilbert-bridge.service"
systemctl --user daemon-reload
systemctl --user enable --now df3-daemon.service
systemctl --user enable --now df3-hilbert-bridge.service

# Step E: Health checks (wait up to 15s for Book enrollment + bridge listener)
log "running live df3 health checks"
TOKEN="$(tr -d '\r\n' < "${TOKEN_FILE}")"
HEALTH_OK=0
for _ in $(seq 1 30); do
  if systemctl --user is-active --quiet df3-daemon.service && \
     systemctl --user is-active --quiet df3-hilbert-bridge.service && \
     [ -f "${BOOK_DB}" ] && \
     "${BIN_DEST}" status --book "${BOOK_DB}" --json >/dev/null 2>&1; then
    RESP="$(curl -sf -H "Authorization: Bearer ${TOKEN}" "http://${BRIDGE_ADDR}/api/factory-status" || true)"
    if [ -n "${RESP}" ] && python3 - "${RESP}" <<'PY'
import json, sys
raw = sys.argv[1].encode("utf-8")
d = json.loads(raw)
ok = (
    d.get("ok") is True
    and len(raw) <= 4096
    and d.get("counts", {}).get("projects", 0) >= 9
    and d.get("profiles") == ["quick", "feature", "hardened", "research"]
)
sys.exit(0 if ok else 1)
PY
    then
      HEALTH_OK=1
      break
    fi
  fi
  sleep 0.5
done

if [ "$HEALTH_OK" -ne 1 ]; then
  echo "FATAL: df3 health check failed after cutover; run rollback-to-v2.sh to revert" >&2
  exit 1
fi

log "CUTOVER COMPLETE: df3-daemon + df3-hilbert-bridge ACTIVE, legacy v2 dispatcher MASKED"
