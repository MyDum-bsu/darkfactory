#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_HOME="${HOME}"
SOURCE_HOME="${HOME}"
IMAGE_TAG="df3-l1-sandbox:local"
TOOLS_DIR=""
REBUILD_IMAGE=0
SYNC_TOOLS=1
SYNC_GOMODCACHE=1
PRINT_JSON=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --home)
      TARGET_HOME="$2"; shift 2 ;;
    --source-home)
      SOURCE_HOME="$2"; shift 2 ;;
    --image-tag)
      IMAGE_TAG="$2"; shift 2 ;;
    --tools-dir)
      TOOLS_DIR="$2"; shift 2 ;;
    --rebuild-image)
      REBUILD_IMAGE=1; shift ;;
    --no-tools)
      SYNC_TOOLS=0; shift ;;
    --no-gomodcache)
      SYNC_GOMODCACHE=0; shift ;;
    --json)
      PRINT_JSON=1; shift ;;
    -h|--help)
      cat <<'EOF'
Usage: prepare-l1-sandbox.sh [options]
  Prepares the rootless Docker L1 sandbox image (df3-l1-sandbox:local) and a
  curated read-only tools bundle (go, node, uv, offline gomodcache) without
  mounting host HOME or credentials.
EOF
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

if [ -z "${TOOLS_DIR}" ]; then
  TOOLS_DIR="${TARGET_HOME}/.local/state/df3-live/tools"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "FATAL: docker CLI not found in PATH" >&2
  exit 1
fi
if [ -z "${DOCKER_HOST:-}" ] && [ -S "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock" ]; then
  export DOCKER_HOST="unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock"
fi

SEC_OPTS="$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null || true)"
if [[ "${SEC_OPTS}" != *'"name=rootless"'* ]]; then
  echo "FATAL: rootless Docker daemon is required for df3 L1 sandbox; got: ${SEC_OPTS}" >&2
  exit 1
fi

IMAGE_ID="$(docker image inspect --format '{{.Id}}' "${IMAGE_TAG}" 2>/dev/null || true)"
if [ "$REBUILD_IMAGE" -eq 1 ] || [ -z "${IMAGE_ID}" ]; then
  docker build --quiet -f "${SCRIPT_DIR}/Dockerfile.l1" -t "${IMAGE_TAG}" "${SCRIPT_DIR}" >/dev/null
  IMAGE_ID="$(docker image inspect --format '{{.Id}}' "${IMAGE_TAG}")"
fi

if [[ ! "${IMAGE_ID}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  echo "FATAL: invalid resolved Docker image ID: ${IMAGE_ID}" >&2
  exit 1
fi

sync_tree() {
  local src="$1"
  local dst="$2"
  local stamp="${dst}.source_stamp"
  local sig
  sig="$(stat -c '%Y:%s' "${src}" 2>/dev/null || echo 0)"
  if [ -d "${dst}" ] && [ -f "${stamp}" ] && [ "$(cat "${stamp}" 2>/dev/null || true)" = "${sig}" ]; then
    return 0
  fi
  local tmp="${dst}.new.$$"
  rm -rf "${tmp}"
  cp -a "${src}" "${tmp}"
  if [ -d "${dst}" ]; then
    chmod -R u+w "${dst}" 2>/dev/null || true
    rm -rf "${dst}"
  fi
  mv "${tmp}" "${dst}"
  printf '%s\n' "${sig}" > "${stamp}"
}

if [ "$SYNC_TOOLS" -eq 1 ]; then
  mkdir -p "${TOOLS_DIR}/bin"
  chmod 0700 "${TOOLS_DIR}"

  GO_SRC="${TARGET_HOME}/.local/go"
  [ ! -d "${GO_SRC}" ] && GO_SRC="${SOURCE_HOME}/.local/go"
  if [ -x "${GO_SRC}/bin/go" ]; then
    sync_tree "${GO_SRC}" "${TOOLS_DIR}/go"
  else
    echo "FATAL: Go toolchain not found at ${GO_SRC}/bin/go" >&2
    exit 1
  fi

  NODE_SRC="${TARGET_HOME}/.local/opt/node24"
  [ ! -d "${NODE_SRC}" ] && NODE_SRC="${SOURCE_HOME}/.local/opt/node24"
  if [ -x "${NODE_SRC}/bin/node" ]; then
    sync_tree "${NODE_SRC}" "${TOOLS_DIR}/node"
  else
    echo "FATAL: Node 24 toolchain not found at ${NODE_SRC}/bin/node" >&2
    exit 1
  fi

  UV_SRC="${TARGET_HOME}/.local/bin/uv"
  [ ! -x "${UV_SRC}" ] && UV_SRC="${SOURCE_HOME}/.local/bin/uv"
  if [ -x "${UV_SRC}" ]; then
    cp -L "${UV_SRC}" "${TOOLS_DIR}/bin/uv"
    chmod 0755 "${TOOLS_DIR}/bin/uv"
  fi

  if [ "$SYNC_GOMODCACHE" -eq 1 ]; then
    MOD_SRC="${TARGET_HOME}/go/pkg/mod"
    [ ! -d "${MOD_SRC}" ] && MOD_SRC="${SOURCE_HOME}/go/pkg/mod"
    if [ -d "${MOD_SRC}" ]; then
      sync_tree "${MOD_SRC}" "${TOOLS_DIR}/gomodcache"
    fi
  fi
fi

if [ "$PRINT_JSON" -eq 1 ]; then
  python3 - "${IMAGE_TAG}" "${IMAGE_ID}" "${TOOLS_DIR}" <<'PY'
import json, sys
print(json.dumps({"image_tag": sys.argv[1], "image": sys.argv[2], "tools": sys.argv[3]}))
PY
else
  printf 'image=%s tools=%s\n' "${IMAGE_ID}" "${TOOLS_DIR}"
fi
