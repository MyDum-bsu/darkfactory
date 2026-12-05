#!/usr/bin/env bash
# The only durable writes are this run's private reports. The dream recall index
# is disposable; neither the nightly index nor any owner policy is updated.
set -euo pipefail
umask 077
fail() { printf 'evolution_deliver_%s\n' "$1" >&2; exit 2; }
case $#:${1-} in
  0:|1:--dry-run) mode=dry-run ;;
  1:--send) mode=send ;;
  1:--offline) mode=offline ;;
  *) fail 'usage: df-evolution-deliver.sh [--dry-run|--send|--offline]' ;;
esac
for key in DF_ARCHIVE_DB DF_TELEMETRY; do
  [[ -n ${!key:-} && ${!key} != @*@ ]] || fail "missing_config: $key"
done
settable() { [[ -n ${!1:-} && ${!1} != @*@ ]]; }
# The Board feed is either a pinned snapshot or the live channel pair.
board_args=()
if settable DF_BOARD_TASKS; then
  board_args=(--board-tasks "$DF_BOARD_TASKS")
elif settable DF_BOARD_URL && settable DF_BOARD_CHANNEL; then
  board_args=(--board-url "$DF_BOARD_URL" --channel "$DF_BOARD_CHANNEL")
else
  fail 'missing_config: DF_BOARD_TASKS or DF_BOARD_URL+DF_BOARD_CHANNEL'
fi
# Owner sessions are discovered dynamically unless one is explicitly pinned.
owner_args=()
if settable DF_OWNER_SESSION; then
  owner_args=(--owner-session "$DF_OWNER_SESSION")
fi
# Even --dry-run queries release metadata: never implicitly permit egress.
if [[ $mode != offline ]]; then
  [[ ${DF_ALLOW_RELEASE_LOOKUP:-} == 1 ]] || fail 'release_lookup_not_authorized'
fi
node=${DF_NODE:-node}
ops=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
state=${HOME:?}
for part in .local state darkfactory reports; do
  state=$state/$part
  [[ -d $state ]] || mkdir -- "$state"
  [[ ! -L $state && -O $state ]] || fail 'unsafe_report_directory'
  perm=$(stat -c %a -- "$state")
  (( (8#$perm & 022) == 0 )) || fail 'unsafe_report_directory'
done
stamp=$(date -u +%Y%m%dT%H%M%SZ)
stage=$(mktemp -d -- "$state/.pending-$stamp.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -- "$stage/index"
run_node() { "$node" --disable-warning=ExperimentalWarning "$@"; }
run_node "$ops/df-dream.mjs" --archive "$DF_ARCHIVE_DB" "${owner_args[@]}" \
  "${board_args[@]}" --state-dir "$stage/index" >"$stage/dream.json"
rm -rf -- "$stage/index"
audit_args=(--telemetry "$DF_TELEMETRY" --dream "$stage/dream.json")
if settable DF_CANON_REPORT; then
  audit_args+=(--canon-report "$DF_CANON_REPORT")
fi
if [[ $mode != offline ]]; then
  run_node "$ops/df-release-radar.mjs" --dry-run --json >"$stage/release-radar.json"
  audit_args+=(--release-radar "$stage/release-radar.json")
fi
run_node "$ops/df-weekly-audit.mjs" "${audit_args[@]}" >"$stage/weekly-audit.json"
report_dir=$state/${stage##*/.pending-}
[[ ! -e $report_dir && ! -L $report_dir ]] || fail 'report_collision'
mv -T -- "$stage" "$report_dir"
trap - EXIT
prompt=$(run_node "$ops/df-weekly-audit.mjs" --cto-brief "$report_dir/weekly-audit.json" | run_node -e '
  try {
    const { actionable, brief } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (actionable === true && typeof brief === "string" && brief.trim()) process.stdout.write(brief);
    else if (actionable !== false || brief !== null) process.exitCode = 1;
  } catch { process.exitCode = 1; }
') || fail 'invalid_cto_brief'
if [[ -n $prompt ]]; then
  if [[ $mode != send ]]; then
    printf '%s\n' "$prompt"
  else
    space=${DF_CTO_SPACE:-}
    [[ -n $space && $space != @*@ ]] || fail 'cto_target_missing'
    addr=$(hc ls --json | run_node -e '
      try {
        const parsed = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.terminals) ? parsed.terminals : []);
        const [space] = process.argv.slice(1);
        const matches = rows.filter(t => t?.state === "live" &&
          t.labels?.["herdr.tab"] === "CTO" &&
          t.labels?.["herdr.space"] === space &&
          /^t[0-9a-z]{1,12}$/.test(t.address ?? ""));
        if (matches.length === 1) process.stdout.write(matches[0].address);
        else process.exitCode = 1;
      } catch { process.exitCode = 1; }
    ' -- "$space") || fail 'cto_target_mismatch'
    hc send "$addr" -- "$prompt" >/dev/null
  fi
fi
