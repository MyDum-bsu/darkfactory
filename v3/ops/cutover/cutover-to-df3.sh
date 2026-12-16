#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
V3_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
FLEET_JSON="${SCRIPT_DIR}/fleet-prod.json"
GENERATOR="${SCRIPT_DIR}/generate-fleet.sh"
PREPARE_SANDBOX="${SCRIPT_DIR}/prepare-l1-sandbox.sh"
SYSTEMD_SRC="${SCRIPT_DIR}/systemd"

DRY_RUN=1
SKIP_BUILD=0
FORCE=0
TARGET_HOME="${HOME}"
REGISTRY=""
TOOLS_DIR=""
SANDBOX_IMAGE=""
MIN_PERSIST_VER="0.2.2"
BRIDGE_ADDR="127.0.0.1:18741"
STOP_WAIT_ITERS="${DF3_STOP_WAIT_ITERS:-30}"
STOP_WAIT_SLEEP="${DF3_STOP_WAIT_SLEEP:-0.5}"
HEALTH_WAIT_ITERS="${DF3_HEALTH_WAIT_ITERS:-30}"
HEALTH_WAIT_SLEEP="${DF3_HEALTH_WAIT_SLEEP:-0.5}"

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
    --tools)
      TOOLS_DIR="$2"; shift 2 ;;
    --image)
      SANDBOX_IMAGE="$2"; shift 2 ;;
    --bridge-addr)
      BRIDGE_ADDR="$2"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
Usage: cutover-to-df3.sh [--dry-run | --apply] [options]
  --dry-run             Default safe mode: run preflight checks and print exact cutover plan without mutating live services
  --apply               Execute atomic cutover: build/install dfc (and df3 -> dfc symlink), verify L1 sandbox, bind Hilbert Space, safely stop+archive+mask v2 dispatcher, start df3-daemon + df3-hilbert-bridge, verify listener ownership & authenticated health check (auto-restoring v2 on failure)
  --skip-build          Skip `make build` (use existing v3/bin/dfc or v3/bin/df3)
  --force               Proceed even if legacy v2 dispatcher currently reports active jobs
  --home DIR            Target home directory (default: $HOME)
  --registry FILE       Override Herdr docs.json path
  --tools DIR           Override read-only L1 tools bundle directory
  --image SHA256        Override pinned rootless Docker L1 sandbox image ID (sha256:...)
  --bridge-addr H:P     Override loopback bridge address (default: 127.0.0.1:18741)
EOF
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

export PATH="${TARGET_HOME}/.local/go/bin:${TARGET_HOME}/.local/opt/node24/bin:${TARGET_HOME}/.local/bin:${HOME}/.local/go/bin:${HOME}/.local/opt/node24/bin:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin"
if [ -n "${DF3_PREPEND_PATH:-}" ]; then
  export PATH="${DF3_PREPEND_PATH}:${PATH}"
fi
if [ -z "${DOCKER_HOST:-}" ] && [ -S "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock" ]; then
  export DOCKER_HOST="unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock"
fi

STATE_DIR="${TARGET_HOME}/.local/state/df3-live"
CFG_DIR="${TARGET_HOME}/.config/df3"
FLEET_YAML="${CFG_DIR}/fleet-prod.yaml"
TOKEN_FILE="${CFG_DIR}/bridge.token"
BOOK_DB="${STATE_DIR}/book.db"
BIN_DIR="${TARGET_HOME}/.local/bin"
BIN_DEST="${BIN_DIR}/dfc"
BIN_COMPAT_LINK="${BIN_DIR}/df3"
UNIT_DIR="${TARGET_HOME}/.config/systemd/user"
V2_UNIT_NAME="darkfactory-dispatcher.service"
V2_UNIT_PATH="${UNIT_DIR}/${V2_UNIT_NAME}"
V2_BACKUP_DIR="${TARGET_HOME}/.local/state/df3/v2-backup"
V2_UNIT_BACKUP="${V2_BACKUP_DIR}/${V2_UNIT_NAME}"
V2_META_FILE="${V2_BACKUP_DIR}/v2-unit-meta.json"

if [ -z "${TOOLS_DIR}" ]; then
  TOOLS_DIR="${STATE_DIR}/tools"
fi
if [ -z "${REGISTRY}" ]; then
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

is_stopped_state() {
  case "$1" in
    inactive|failed|dead|not-found)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

# Query systemd unit active state without mapping empty stdout or query errors (e.g. exit 1)
# to inactive. Prints the non-empty state token and returns 0 only for recognized systemd
# is-active responses (exit 0 for active states, exit 3/4 for non-active/not-found).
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

query_unit_enabled() {
  local unit="$1"
  local out=""
  local rc=0
  out="$(systemctl --user is-enabled "${unit}" 2>/dev/null)" || rc=$?
  out="${out%$'\r'}"
  if [ -z "${out}" ]; then
    return 1
  fi
  case "${out}" in
    enabled|enabled-runtime|linked|linked-runtime|alias|masked|masked-runtime|static|disabled|indirect|generated|transient|bad|not-found)
      printf '%s' "${out}"
      return 0 ;;
    *)
      return 1 ;;
  esac
}

inspect_v2_state() {
  V2_UNIT_LAYOUT="absent_or_system"
  if [ -L "${V2_UNIT_PATH}" ]; then
    local link_target
    link_target="$(readlink "${V2_UNIT_PATH}" || true)"
    if [ "${link_target}" = "/dev/null" ]; then
      V2_UNIT_LAYOUT="masked"
    else
      V2_UNIT_LAYOUT="user_symlink"
    fi
  elif [ -f "${V2_UNIT_PATH}" ]; then
    V2_UNIT_LAYOUT="user_regular_file"
  elif [ -e "${V2_UNIT_PATH}" ]; then
    echo "FATAL: unexpected non-regular systemd unit entry at ${V2_UNIT_PATH}" >&2
    return 1
  fi

  V2_ACTIVE="unknown"
  V2_ENABLED="unknown"
  if command -v systemctl >/dev/null 2>&1; then
    local st=""
    if st="$(query_unit_state "${V2_UNIT_NAME}")"; then
      V2_ACTIVE="${st}"
    fi
    local en=""
    if en="$(query_unit_enabled "${V2_UNIT_NAME}")"; then
      V2_ENABLED="${en}"
    fi
  fi
  return 0
}

wait_unit_stopped() {
  local unit="$1"
  local state=""
  for _ in $(seq 1 "${STOP_WAIT_ITERS}"); do
    if state="$(query_unit_state "${unit}")" && is_stopped_state "${state}"; then
      return 0
    fi
    sleep "${STOP_WAIT_SLEEP}"
  done
  return 1
}

# Run a REAL L1 sandbox check through df3 batch against a disposable clean git repo
# to prove go test, pytest, and node --test execute inside the intended sandbox BEFORE stopping v2.
run_l1_sandbox_probe() {
  local df3_bin="$1"
  local image_id="$2"
  local tools_path="$3"

  if [ ! -x "${df3_bin}" ]; then
    echo "FATAL: L1 sandbox probe binary not executable: ${df3_bin}" >&2
    return 1
  fi
  if [ -z "${image_id}" ] && ! command -v bwrap >/dev/null 2>&1; then
    echo "FATAL: no sandbox image configured and bwrap unavailable" >&2
    return 1
  fi
  if [ -n "${image_id}" ] && [[ ! "${image_id}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    echo "FATAL: invalid sandbox image ID for L1 probe: ${image_id}" >&2
    return 1
  fi
  if [ ! -d "${tools_path}" ]; then
    echo "FATAL: L1 tools directory missing: ${tools_path}" >&2
    return 1
  fi

  local probe_dir
  probe_dir="$(mktemp -d "${TMPDIR:-/tmp}/df3-l1-probe.XXXXXX")"
  chmod 0700 "${probe_dir}"
  local rc=0
  (
    set -euo pipefail
    local repo="${probe_dir}/repo"
    mkdir -p "${repo}"
    cat > "${repo}/go.mod" <<'EOF'
module df3probe

go 1.24
EOF
    cat > "${repo}/probe_test.go" <<'EOF'
package df3probe

import "testing"

func TestSandboxProbe(t *testing.T) {}
EOF
    cat > "${repo}/test_probe.py" <<'EOF'
def test_sandbox_probe():
    assert 1 + 1 == 2
EOF
    cat > "${repo}/probe.test.mjs" <<'EOF'
import test from "node:test";
import assert from "node:assert/strict";
test("sandbox probe", () => assert.equal(1 + 1, 2));
EOF
    git -C "${repo}" init -q -b main
    git -C "${repo}" -c user.name=Probe -c user.email=probe@localhost add .
    git -C "${repo}" -c user.name=Probe -c user.email=probe@localhost commit -q -m "probe"
    local sha
    sha="$(git -C "${repo}" rev-parse HEAD)"
    local ticket="${probe_dir}/l1probe"
    python3 - "${ticket}" "${repo}" "${sha}" "${image_id}" "${tools_path}" "${df3_bin}" <<'PY'
import json, os, secrets, sys
ticket_path, repo, sha, image_id, tools_path, runner = sys.argv[1:]
nonce = secrets.token_hex(16)
payload = {
    "Runner": runner,
    "Image": image_id,
    "Tools": tools_path,
    "Nonce": nonce,
    "Wall": 60_000_000_000,
    "Idle": 60_000_000_000,
    "Job": {
        "ID": "l1probe",
        "Role": "check",
        "Tree": repo,
        "SHA": sha,
        "ReadOnly": True,
        "Seat": {"Provider": "codex", "Family": "openai", "Model": "gpt-6.3-astra"},
        "Args": [
            "command",
            "go version && gcc --version >/dev/null && node --version && npm --version >/dev/null && pytest --version && go vet ./... && go test -count=1 ./... && pytest -q && node --test probe.test.mjs",
        ],
    },
}
fd = os.open(ticket_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    json.dump(payload, fh)
PY
    "${df3_bin}" batch "${ticket}"
    python3 - "${ticket}.result" "${sha}" <<'PY'
import json, sys
res_path, want_sha = sys.argv[1:]
with open(res_path, "r", encoding="utf-8") as fh:
    r = json.load(fh)
if r.get("Verdict") != "DONE" or r.get("Exit") != 0 or r.get("SHA") != want_sha:
    out = (r.get("Output") or r.get("Reason") or "").strip()
    sys.exit(f"FATAL: L1 sandbox probe failed: verdict={r.get('Verdict')} exit={r.get('Exit')} output={out[:400]}")
PY
  ) || rc=$?
  rm -rf "${probe_dir}"
  return "${rc}"
}

# Verify that the TCP listener at BRIDGE_ADDR is owned by the current UID AND bound to
# df3-hilbert-bridge.service's MainPID BEFORE sending bearer credentials.
verify_bridge_listener_owner() {
  local addr="$1"
  local main_pid="$2"
  python3 - "${addr}" "${main_pid}" <<'PY'
import os, socket, struct, sys

addr, main_pid_str = sys.argv[1:]
try:
    main_pid = int(main_pid_str)
except ValueError:
    sys.exit(1)
if main_pid <= 1:
    sys.exit(1)

uid = os.getuid()
proc_dir = f"/proc/{main_pid}"
try:
    st = os.stat(proc_dir)
except OSError:
    sys.exit(1)
if st.st_uid != uid:
    sys.exit(1)

host, port_str = addr.rsplit(":", 1)
try:
    port = int(port_str)
    ip_bytes = socket.inet_aton(host)
except (ValueError, OSError):
    sys.exit(1)
ip_hex = f"{struct.unpack('<I', ip_bytes)[0]:08X}"
port_hex = f"{port:04X}"
target_local = f"{ip_hex}:{port_hex}"

matching_inodes = set()
try:
    with open("/proc/net/tcp", "r", encoding="utf-8") as fh:
        next(fh, None)
        for line in fh:
            cols = line.split()
            if len(cols) < 10:
                continue
            local_addr, state, sock_uid, inode = cols[1], cols[3], cols[7], cols[9]
            if local_addr == target_local and state == "0A":
                if int(sock_uid) != uid:
                    sys.exit(1)
                matching_inodes.add(inode)
except OSError:
    sys.exit(1)

if not matching_inodes:
    sys.exit(1)

fd_dir = f"{proc_dir}/fd"
try:
    for entry in os.listdir(fd_dir):
        try:
            target = os.readlink(os.path.join(fd_dir, entry))
        except OSError:
            continue
        if target.startswith("socket:[") and target.endswith("]"):
            inode = target[8:-1]
            if inode in matching_inodes:
                sys.exit(0)
except OSError:
    sys.exit(1)

sys.exit(1)
PY
}

# Perform authenticated GET /api/factory-status without placing the token in any process argv.
fetch_bridge_status_no_argv() {
  local addr="$1"
  local token_file="$2"
  local token=""
  IFS= read -r token < "${token_file}" || true
  token="${token%$'\r'}"
  if [ -z "${token}" ] || [[ ! "${token}" =~ ^[A-Za-z0-9._~+/-]+$ ]]; then
    return 1
  fi
  printf 'header = "Authorization: Bearer %s"\n' "${token}" \
    | curl -q --noproxy '*' -sf --max-time 5 --config - "http://${addr}/api/factory-status" 2>/dev/null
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

for bin in agy hc python3 curl; do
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

# 4. Preflight v2 user systemd unit layout & state (read-only; never maps empty output to inactive/disabled)
inspect_v2_state
log "legacy v2 ${V2_UNIT_NAME} layout=${V2_UNIT_LAYOUT} active=${V2_ACTIVE} enabled=${V2_ENABLED} (v2 Board stays retired)"

# Resolve sandbox image if available in read-only mode
if [ -z "${SANDBOX_IMAGE}" ] && command -v docker >/dev/null 2>&1; then
  SANDBOX_IMAGE="$(docker image inspect --format '{{.Id}}' df3-l1-sandbox:local 2>/dev/null || true)"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  TMP_DIR="$(mktemp -d)"
  chmod 0700 "${TMP_DIR}"
  trap 'rm -rf "${TMP_DIR}"' EXIT
  TMP_YAML="${TMP_DIR}/fleet-prod.yaml"
  GEN_ARGS=(--input "${FLEET_JSON}" --home "${TARGET_HOME}" --tools "${TOOLS_DIR}" --output "${TMP_YAML}")
  if [ -n "${SANDBOX_IMAGE}" ]; then
    GEN_ARGS+=(--image "${SANDBOX_IMAGE}")
  fi
  bash "${GENERATOR}" "${GEN_ARGS[@]}"
  log "dry-run rendered fleet YAML ($(wc -l < "${TMP_YAML}") lines, mode 0600)"

  PROBE_BIN=""
  if [ -x "${V3_DIR}/bin/dfc" ]; then
    PROBE_BIN="${V3_DIR}/bin/dfc"
  elif [ -x "${V3_DIR}/bin/df3" ]; then
    PROBE_BIN="${V3_DIR}/bin/df3"
  elif [ -x "${BIN_DEST}" ]; then
    PROBE_BIN="${BIN_DEST}"
  elif [ -x "${BIN_COMPAT_LINK}" ]; then
    PROBE_BIN="${BIN_COMPAT_LINK}"
  fi
  PROBE_TOOLS="${TOOLS_DIR}"
  if [ ! -x "${PROBE_TOOLS}/go/bin/go" ] && [ -x "${HOME}/.local/state/df3-live/tools/go/bin/go" ]; then
    PROBE_TOOLS="${HOME}/.local/state/df3-live/tools"
  fi
  if [ -n "${PROBE_BIN}" ] && [ -n "${SANDBOX_IMAGE}" ] && [ -x "${PROBE_TOOLS}/go/bin/go" ]; then
    log "running live read-only L1 sandbox preflight probe (${SANDBOX_IMAGE:0:19}... + ${PROBE_TOOLS})"
    run_l1_sandbox_probe "${PROBE_BIN}" "${SANDBOX_IMAGE}" "${PROBE_TOOLS}"
    log "L1 sandbox preflight probe PASSED (go test + pytest + node --test inside rootless Docker)"
  else
    log "L1 sandbox preflight deferred until --apply (prepare-l1-sandbox.sh will build/stage and verify BEFORE stopping v2)"
  fi

  log "planned --apply actions (NOT executed in --dry-run):"
  log "  1. Build v3/bin/dfc (+ v3/bin/df3 -> dfc) and atomically install ${BIN_DEST} (+ ${BIN_COMPAT_LINK} -> dfc)"
  log "  2. Provision rootless Docker L1 image + read-only tools bundle and verify real go/pytest/node L1 probe (fails closed BEFORE touching v2)"
  log "  3. Create 0700 state dirs under ${STATE_DIR}, write 0600 ${FLEET_YAML} (with default_profile + tools + image), ensure 0600 ${TOKEN_FILE}"
  log "  4. Safely bind dedicated Hilbert Herdr Space via Herdr Core doc.get/doc.set CAS RPC (zero unlocked docs.json clobber)"
  log "  5. Stop & disable legacy v2 ${V2_UNIT_NAME}, archive regular user unit to ${V2_UNIT_BACKUP} if present, then mask cleanly (with auto-restore trap)"
  log "  6. Install & start df3-daemon.service and df3-hilbert-bridge.service"
  log "  7. Verify systemd active state, df3 status --json, bridge listener UID+MainPID ownership, and stdin-authenticated GET http://${BRIDGE_ADDR}/api/factory-status"
  log "DRY-RUN PASSED (zero live changes made)"
  exit 0
fi

# ── APPLY MODE ───────────────────────────────────────────────────────────────

if ! command -v systemctl >/dev/null 2>&1; then
  echo "FATAL: systemctl binary not found in PATH" >&2
  exit 1
fi
if [ "${V2_ACTIVE}" = "unknown" ] || [ "${V2_ENABLED}" = "unknown" ]; then
  echo "FATAL: cannot determine live state/enablement of ${V2_UNIT_NAME} (active=${V2_ACTIVE} enabled=${V2_ENABLED}); aborting cutover before making changes" >&2
  exit 1
fi

if [ "$FORCE" -eq 0 ] && ! is_stopped_state "${V2_ACTIVE}"; then
  if pgrep -f "armwrestling.*v4|mo-v4-" >/dev/null 2>&1; then
    echo "FATAL: active Armwrestling/MO-v4 run detected; wait for completion or pass --force" >&2
    exit 1
  fi
fi

# Step A: Build & atomically install ~/.local/bin/dfc + ~/.local/bin/df3 -> dfc (never df)
if [ "$SKIP_BUILD" -eq 0 ]; then
  log "building dfc binary in ${V3_DIR}"
  (
    cd "${V3_DIR}"
    if [ ! -d web/node_modules ]; then
      (cd web && npm ci --ignore-scripts)
    fi
    make build
  )
fi
BUILT_BIN="${V3_DIR}/bin/dfc"
if [ ! -x "${BUILT_BIN}" ] && [ -x "${V3_DIR}/bin/df3" ]; then
  BUILT_BIN="${V3_DIR}/bin/df3"
fi
if [ ! -x "${BUILT_BIN}" ]; then
  echo "FATAL: built binary ${V3_DIR}/bin/dfc not found" >&2
  exit 1
fi
mkdir -p "${BIN_DIR}"
TMP_BIN="$(mktemp "${BIN_DEST}.new.XXXXXX")"
cp "${BUILT_BIN}" "${TMP_BIN}"
chmod 0755 "${TMP_BIN}"
mv -f "${TMP_BIN}" "${BIN_DEST}"
TMP_LINK="$(mktemp "${BIN_COMPAT_LINK}.new.XXXXXX")"
ln -sf dfc "${TMP_LINK}"
mv -Tf "${TMP_LINK}" "${BIN_COMPAT_LINK}"
log "installed ${BIN_DEST} and symlink ${BIN_COMPAT_LINK} -> dfc"

# Step B0: Prepare L1 sandbox (rootless Docker image + read-only tools) and run
# REAL L1 sandbox preflight probe BEFORE stopping or mutating v2!
if [ -z "${SANDBOX_IMAGE}" ] || [ ! -x "${TOOLS_DIR}/go/bin/go" ] || [ ! -x "${TOOLS_DIR}/node/bin/node" ]; then
  log "preparing rootless Docker L1 sandbox image and read-only tools bundle"
  PREP_JSON="$(bash "${PREPARE_SANDBOX}" --home "${TARGET_HOME}" --source-home "${HOME}" --tools-dir "${TOOLS_DIR}" --json)"
  if [ -z "${SANDBOX_IMAGE}" ]; then
    SANDBOX_IMAGE="$(printf '%s' "${PREP_JSON}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["image"])')"
  fi
fi

log "running mandatory L1 sandbox preflight probe BEFORE stopping v2"
if ! run_l1_sandbox_probe "${BIN_DEST}" "${SANDBOX_IMAGE}" "${TOOLS_DIR}"; then
  echo "FATAL: L1 sandbox preflight probe failed; aborting cutover BEFORE touching legacy v2 dispatcher" >&2
  exit 1
fi
log "L1 sandbox preflight probe PASSED"

# Step B1: Provision state dirs, generate fleet YAML, safely ensure Hilbert Space & bridge token
GEN_APPLY_ARGS=(
  --input "${FLEET_JSON}"
  --home "${TARGET_HOME}"
  --registry "${REGISTRY}"
  --tools "${TOOLS_DIR}"
  --ensure-spaces
  --mkdirs
  --output "${FLEET_YAML}"
)
if [ -n "${SANDBOX_IMAGE}" ]; then
  GEN_APPLY_ARGS+=(--image "${SANDBOX_IMAGE}")
fi
bash "${GENERATOR}" "${GEN_APPLY_ARGS[@]}"

if [ ! -f "${TOKEN_FILE}" ]; then
  python3 -c 'import secrets; print(secrets.token_hex(32))' > "${TOKEN_FILE}"
  chmod 0600 "${TOKEN_FILE}"
  log "created 0600 bridge bearer token at ${TOKEN_FILE}"
else
  chmod 0600 "${TOKEN_FILE}"
fi

# Recheck live v2 state & layout immediately before recording snapshot and switching
# (never rely on the stale pre-build snapshot from preflight).
inspect_v2_state
if [ "${V2_ACTIVE}" = "unknown" ] || [ "${V2_ENABLED}" = "unknown" ]; then
  echo "FATAL: cannot determine live state/enablement of ${V2_UNIT_NAME} immediately before cutover switch (active=${V2_ACTIVE} enabled=${V2_ENABLED}); aborting before touching v2" >&2
  exit 1
fi
if [ "$FORCE" -eq 0 ] && ! is_stopped_state "${V2_ACTIVE}"; then
  if pgrep -f "armwrestling.*v4|mo-v4-" >/dev/null 2>&1; then
    echo "FATAL: active Armwrestling/MO-v4 run detected immediately before switch; wait for completion or pass --force" >&2
    exit 1
  fi
fi
log "pre-switch recheck: legacy v2 ${V2_UNIT_NAME} layout=${V2_UNIT_LAYOUT} active=${V2_ACTIVE} enabled=${V2_ENABLED}"

# Record rollback snapshot before changing services
python3 - "${STATE_DIR}/pre-cutover-state.json" "${V2_ACTIVE}" "${V2_ENABLED}" "${V2_UNIT_LAYOUT}" "${V2_UNIT_BACKUP}" "${BIN_DEST}" "${FLEET_YAML}" "${BOOK_DB}" "${SANDBOX_IMAGE}" "${TOOLS_DIR}" <<'PY'
import json, os, sys, time
out, v2_active, v2_enabled, v2_layout, v2_backup, bin_dest, fleet_yaml, book_db, image, tools = sys.argv[1:]
payload = {
    "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "previous_v2_dispatcher_state": v2_active,
    "previous_v2_dispatcher_enabled": v2_enabled,
    "previous_v2_unit_layout": v2_layout,
    "v2_unit_backup": v2_backup,
    "df3_bin": bin_dest,
    "fleet_yaml": fleet_yaml,
    "book_db": book_db,
    "sandbox_image": image,
    "tools_dir": tools,
}
with open(out, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, indent=2)
    fh.write("\n")
os.chmod(out, 0o600)
PY

rm -f "${STATE_DIR}/STOP"

# Automatic failure recovery trap: once we touch v2, ANY failure before health checks
# pass stops df3, verifies df3 shutdown, unmasks & restores the archived v2 unit, and
# restarts darkfactory-dispatcher.service so cutover NEVER leaves both controllers down!
ROLLBACK_ON_FAIL=0
V2_WAS_ACTIVE=0
case "${V2_ACTIVE}" in
  active|activating|reloading|refreshing) V2_WAS_ACTIVE=1 ;;
esac
V2_WAS_ENABLED=0
[ "${V2_ENABLED}" = "enabled" ] && V2_WAS_ENABLED=1
V2_UNIT_ARCHIVED=0
V2_ORIG_MODE="0644"

restore_v2_on_failure() {
  local rc=$?
  trap - EXIT
  if [ "${rc}" -eq 0 ] || [ "${ROLLBACK_ON_FAIL}" -ne 1 ]; then
    exit "${rc}"
  fi
  set +e
  log "ERROR: cutover failed (exit=${rc}) after touching legacy v2; automatically restoring ${V2_UNIT_NAME}"
  mkdir -p "${STATE_DIR}"
  : > "${STATE_DIR}/STOP"
  chmod 0600 "${STATE_DIR}/STOP"
  systemctl --user stop df3-hilbert-bridge.service 2>/dev/null
  systemctl --user stop df3-daemon.service 2>/dev/null
  if ! wait_unit_stopped df3-hilbert-bridge.service || ! wait_unit_stopped df3-daemon.service; then
    echo "FATAL: auto-restore could not confirm df3 shutdown; refusing to double-start ${V2_UNIT_NAME}" >&2
    exit "${rc}"
  fi
  systemctl --user disable df3-hilbert-bridge.service 2>/dev/null
  systemctl --user disable df3-daemon.service 2>/dev/null

  if [ -L "${V2_UNIT_PATH}" ] && [ "$(readlink "${V2_UNIT_PATH}" 2>/dev/null || true)" = "/dev/null" ]; then
    systemctl --user unmask "${V2_UNIT_NAME}" 2>/dev/null || rm -f "${V2_UNIT_PATH}"
  else
    systemctl --user unmask "${V2_UNIT_NAME}" 2>/dev/null || true
  fi

  if [ "${V2_UNIT_ARCHIVED}" -eq 1 ] && [ -f "${V2_UNIT_BACKUP}" ] && [ ! -e "${V2_UNIT_PATH}" ]; then
    mkdir -p "${UNIT_DIR}"
    install -m "${V2_ORIG_MODE}" "${V2_UNIT_BACKUP}" "${V2_UNIT_PATH}"
    log "restored archived user unit ${V2_UNIT_PATH} from ${V2_UNIT_BACKUP}"
  fi

  systemctl --user daemon-reload 2>/dev/null
  if [ "${V2_WAS_ENABLED}" -eq 1 ]; then
    systemctl --user enable "${V2_UNIT_NAME}" 2>/dev/null
  fi
  if [ "${V2_WAS_ACTIVE}" -eq 1 ]; then
    systemctl --user start "${V2_UNIT_NAME}" 2>/dev/null
    local v2_restored_st=""
    if v2_restored_st="$(query_unit_state "${V2_UNIT_NAME}")" && [ "${v2_restored_st}" = "active" ]; then
      log "auto-restore succeeded: ${V2_UNIT_NAME} is ACTIVE again"
    else
      echo "FATAL: auto-restore failed to restart ${V2_UNIT_NAME} (state=${v2_restored_st:-<query-error>})" >&2
    fi
  fi
  exit "${rc}"
}
trap restore_v2_on_failure EXIT

# Step C: Safely stop, disable, archive regular user unit (if present), and mask v2 dispatcher
log "stopping, archiving (if user unit), and masking legacy v2 ${V2_UNIT_NAME}"
V2_LIVE_STATE=""
if ! V2_LIVE_STATE="$(query_unit_state "${V2_UNIT_NAME}")"; then
  echo "FATAL: failed to query live state of ${V2_UNIT_NAME} before stopping; aborting cutover before touching v2" >&2
  exit 1
fi
if ! is_stopped_state "${V2_LIVE_STATE}"; then
  case "${V2_LIVE_STATE}" in
    active|activating|reloading|refreshing) V2_WAS_ACTIVE=1 ;;
  esac
  ROLLBACK_ON_FAIL=1
  systemctl --user stop "${V2_UNIT_NAME}"
fi
if ! wait_unit_stopped "${V2_UNIT_NAME}"; then
  echo "FATAL: ${V2_UNIT_NAME} did not reach confirmed stopped state; refusing to start df3 alongside v2" >&2
  exit 1
fi
ROLLBACK_ON_FAIL=1
systemctl --user disable "${V2_UNIT_NAME}" 2>/dev/null || true

if [ "${V2_UNIT_LAYOUT}" = "user_regular_file" ] || [ "${V2_UNIT_LAYOUT}" = "user_symlink" ]; then
  mkdir -p "${V2_BACKUP_DIR}"
  chmod 0700 "${V2_BACKUP_DIR}"
  V2_ORIG_MODE="$(stat -L -c '%a' "${V2_UNIT_PATH}" 2>/dev/null || echo 644)"
  TMP_BAK="${V2_UNIT_BACKUP}.tmp.$$"
  cp -L "${V2_UNIT_PATH}" "${TMP_BAK}"
  chmod 0600 "${TMP_BAK}"
  if ! cmp -s "${V2_UNIT_PATH}" "${TMP_BAK}"; then
    rm -f "${TMP_BAK}"
    echo "FATAL: backup verification failed for ${V2_UNIT_PATH}" >&2
    exit 1
  fi
  mv -f "${TMP_BAK}" "${V2_UNIT_BACKUP}"
  python3 - "${V2_META_FILE}" "${V2_UNIT_LAYOUT}" "${V2_ORIG_MODE}" "${V2_UNIT_BACKUP}" "${V2_UNIT_PATH}" <<'PY'
import json, os, sys, time
meta_path, layout, mode, backup_path, unit_path = sys.argv[1:]
with open(meta_path, "w", encoding="utf-8") as fh:
    json.dump({
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "layout": layout,
        "mode": mode,
        "backup_path": backup_path,
        "unit_path": unit_path,
    }, fh, indent=2)
    fh.write("\n")
os.chmod(meta_path, 0o600)
PY
  rm -f "${V2_UNIT_PATH}"
  V2_UNIT_ARCHIVED=1
  systemctl --user daemon-reload
  log "archived user unit ${V2_UNIT_PATH} -> ${V2_UNIT_BACKUP} (mode ${V2_ORIG_MODE}) before masking"
fi

if [ "${V2_UNIT_LAYOUT}" != "masked" ]; then
  systemctl --user mask "${V2_UNIT_NAME}"
fi

# Step D: Install & start df3-daemon.service and df3-hilbert-bridge.service
mkdir -p "${UNIT_DIR}"
install -m 0600 "${SYSTEMD_SRC}/df3-daemon.service" "${UNIT_DIR}/df3-daemon.service"
install -m 0600 "${SYSTEMD_SRC}/df3-hilbert-bridge.service" "${UNIT_DIR}/df3-hilbert-bridge.service"
systemctl --user daemon-reload
systemctl --user enable --now df3-daemon.service
systemctl --user enable --now df3-hilbert-bridge.service

# Step E: Secure health checks (verify listener ownership BEFORE sending credentials via stdin config)
log "running live df3 health checks (verifying listener UID+MainPID before sending credentials)"
HEALTH_OK=0
for _ in $(seq 1 "${HEALTH_WAIT_ITERS}"); do
  if [ "$(query_unit_state df3-daemon.service || true)" = "active" ] && \
     [ "$(query_unit_state df3-hilbert-bridge.service || true)" = "active" ] && \
     [ -f "${BOOK_DB}" ] && \
     "${BIN_DEST}" status --book "${BOOK_DB}" --json >/dev/null 2>&1; then
    BRIDGE_PID="$(systemctl --user show -p MainPID --value df3-hilbert-bridge.service 2>/dev/null || true)"
    if verify_bridge_listener_owner "${BRIDGE_ADDR}" "${BRIDGE_PID}"; then
      RESP="$(fetch_bridge_status_no_argv "${BRIDGE_ADDR}" "${TOKEN_FILE}" || true)"
      if [ -n "${RESP}" ] && printf '%s' "${RESP}" | python3 -c '
import json, sys
raw = sys.stdin.read().encode("utf-8")
d = json.loads(raw)
ok = (
    d.get("ok") is True
    and len(raw) <= 4096
    and d.get("counts", {}).get("projects", 0) >= 9
    and d.get("profiles") == ["quick", "feature", "hardened", "research"]
)
sys.exit(0 if ok else 1)
'
      then
        HEALTH_OK=1
        break
      fi
    fi
  fi
  sleep "${HEALTH_WAIT_SLEEP}"
done

if [ "$HEALTH_OK" -ne 1 ]; then
  echo "FATAL: df3 health check failed (or bridge listener ownership unverified); auto-restoring v2" >&2
  exit 1
fi

ROLLBACK_ON_FAIL=0
log "CUTOVER COMPLETE: df3-daemon + df3-hilbert-bridge ACTIVE, legacy v2 dispatcher ARCHIVED+MASKED"
