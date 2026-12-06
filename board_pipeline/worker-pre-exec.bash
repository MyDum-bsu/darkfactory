# Sourced by noninteractive Bash before evaluating a worker's -c payload.
# Pass the entire string as data: no eval and no partial execution on denial.
if [[ -n ${BASH_EXECUTION_STRING:-} ]]; then
  "${DF_GUARD_NODE:?}" "${BASH_SOURCE[0]%/*}/cmd-guard.mjs" --enforce "$BASH_EXECUTION_STRING" || exit 2
fi
