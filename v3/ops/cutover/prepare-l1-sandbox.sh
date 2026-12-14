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
[ -x "$HOME/.local/bin/agy-persist" ] && install -m 0755 "$HOME/.local/bin/agy-persist" "$TOOLS_DIR/bin/agy-persist" || true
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
[ -x "$HOME/.local/bin/agy-persist" ] && install -m 0755 "$HOME/.local/bin/agy-persist" "$TOOLS_DIR/bin/agy-persist" || true
  [ ! -x "${UV_SRC}" ] && UV_SRC="${SOURCE_HOME}/.local/bin/uv"
[ -x "$HOME/.local/bin/agy-persist" ] && install -m 0755 "$HOME/.local/bin/agy-persist" "$TOOLS_DIR/bin/agy-persist" || true
  if [ -x "${UV_SRC}" ]; then
    cp -L "${UV_SRC}" "${TOOLS_DIR}/bin/uv"
[ -x "$HOME/.local/bin/agy-persist" ] && install -m 0755 "$HOME/.local/bin/agy-persist" "$TOOLS_DIR/bin/agy-persist" || true
    chmod 0755 "${TOOLS_DIR}/bin/uv"
[ -x "$HOME/.local/bin/agy-persist" ] && install -m 0755 "$HOME/.local/bin/agy-persist" "$TOOLS_DIR/bin/agy-persist" || true
  fi

  if [ "$SYNC_GOMODCACHE" -eq 1 ]; then
    MOD_SRC="${TARGET_HOME}/go/pkg/mod"
    [ ! -d "${MOD_SRC}" ] && MOD_SRC="${SOURCE_HOME}/go/pkg/mod"
    if [ -d "${MOD_SRC}" ]; then
      sync_tree "${MOD_SRC}" "${TOOLS_DIR}/gomodcache"
    fi
  fi

  # Pre-warm a read-only Go stdlib build cache inside the exact rootless Docker
  # image so offline L1 checks reuse compiled stdlib objects instead of rebuilding
  # runtime/testing/os from scratch on every run.
  GOCACHE_STAMP="${TOOLS_DIR}/gocache.source_stamp"
  GOCACHE_SIG="${IMAGE_ID}:$(cat "${TOOLS_DIR}/go.source_stamp" 2>/dev/null || echo 0)"
  if [ ! -d "${TOOLS_DIR}/gocache" ] || [ ! -f "${GOCACHE_STAMP}" ] || [ "$(cat "${GOCACHE_STAMP}" 2>/dev/null || true)" != "${GOCACHE_SIG}" ]; then
    WARM_DIR="$(mktemp -d "${TMPDIR:-/tmp}/df3-gocache-warm.XXXXXX")"
    chmod 0700 "${WARM_DIR}"
    mkdir -p "${WARM_DIR}/work" "${WARM_DIR}/cache"
    cat > "${WARM_DIR}/work/go.mod" <<'EOF'
module df3warm

go 1.24
EOF
    cat > "${WARM_DIR}/work/warm_test.go" <<'EOF'
package df3warm

import "testing"

func TestWarm(t *testing.T) {}
EOF
    if docker run --rm --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
      --tmpfs /tmp:rw,nosuid,nodev,noexec,size=512m \
      --tmpfs /run/df3-go:rw,nosuid,nodev,exec,size=384m \
      -e HOME=/tmp -e GOTMPDIR=/run/df3-go -e GOCACHE=/warm -e GOPATH=/tmp/gopath -e GOPROXY=off \
      -e PATH=/tools/bin:/tools/go/bin:/tools/node/bin:/usr/local/bin:/usr/bin:/bin \
      -e GOROOT=/tools/go \
      --mount "type=bind,src=${WARM_DIR}/work,dst=/work,readonly" \
      --mount "type=bind,src=${TOOLS_DIR},dst=/tools,readonly" \
      --mount "type=bind,src=${WARM_DIR}/cache,dst=/warm" \
      -w /work "${IMAGE_ID}" /bin/bash -ec 'go vet ./... && go test -count=1 ./...' >/dev/null; then
      TMP_GC="${TOOLS_DIR}/gocache.new.$$"
      rm -rf "${TMP_GC}"
      mv "${WARM_DIR}/cache" "${TMP_GC}"
      rm -rf "${TOOLS_DIR}/gocache"
      mv "${TMP_GC}" "${TOOLS_DIR}/gocache"
      printf '%s\n' "${GOCACHE_SIG}" > "${GOCACHE_STAMP}"
    fi
    rm -rf "${WARM_DIR}"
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
