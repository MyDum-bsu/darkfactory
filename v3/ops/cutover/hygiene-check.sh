#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
V3_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

WITH_DOCTOR=0
PASS_ARGS=()

for arg in "$@"; do
  case "$arg" in
    --with-doctor)
      WITH_DOCTOR=1
      ;;
    *)
      PASS_ARGS+=("$arg")
      ;;
  esac
done

resolve_dfc_bin() {
  if [ -n "${DFC_BIN:-}" ]; then
    if [ -x "${DFC_BIN}" ]; then
      printf '%s\n' "${DFC_BIN}"
      return 0
    fi
    echo "hygiene-check.sh: DFC_BIN is not executable: ${DFC_BIN}" >&2
    return 1
  fi

  local candidate
  for candidate in \
    "${V3_DIR}/bin/dfc" \
    "${HOME}/.local/bin/dfc" \
    "${V3_DIR}/bin/df3" \
    "${HOME}/.local/bin/df3"
  do
    if [ -x "${candidate}" ]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done

  if command -v dfc >/dev/null 2>&1; then
    command -v dfc
    return 0
  fi
  if command -v df3 >/dev/null 2>&1; then
    command -v df3
    return 0
  fi

  echo "hygiene-check.sh: could not find executable dfc or df3 binary" >&2
  return 1
}

DFC_CMD="$(resolve_dfc_bin)"

if [ "${#PASS_ARGS[@]}" -eq 0 ]; then
  "${DFC_CMD}" hygiene-check --help
  exit 0
fi

"${DFC_CMD}" hygiene-check "${PASS_ARGS[@]}"

if [ "${WITH_DOCTOR}" -eq 1 ]; then
  DOCTOR_BIN="${HC_SPACE_DOCTOR_BIN:-${HOME}/.local/bin/hc-space-doctor}"
  if [ ! -x "${DOCTOR_BIN}" ]; then
    echo "hygiene-check.sh: --with-doctor requested but not executable: ${DOCTOR_BIN}" >&2
    exit 1
  fi
  "${DOCTOR_BIN}"
fi
