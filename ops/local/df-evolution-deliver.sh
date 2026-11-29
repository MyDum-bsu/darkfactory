#!/usr/bin/env bash
# The only durable writes are this run's private reports. The dream recall index
# is disposable; neither the nightly index nor any owner policy is updated.
set -euo pipefail
umask 077
fail() { printf 'evolution_deliver_%s\n' "$1" >&2; exit 2; }
case $#:${1-} in
  0:|1:--dry-run) mode=dry-run ;;
  1:--send) mode=send ;;
  *) fail 'usage: df-evolution-deliver.sh [--dry-run|--send]' ;;
esac
for key in DF_ARCHIVE_DB DF_BOARD_TASKS DF_OWNER_SESSION DF_TELEMETRY; do
  [[ -n ${!key:-} && ${!key} != @*@ ]] || fail "missing_config: $key"
done
# Even --dry-run queries release metadata: never implicitly permit egress.
[[ ${DF_ALLOW_RELEASE_LOOKUP:-} == 1 ]] || fail 'release_lookup_not_authorized'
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
run_node "$ops/df-dream.mjs" --archive "$DF_ARCHIVE_DB" --owner-session "$DF_OWNER_SESSION" \
  --board-tasks "$DF_BOARD_TASKS" --state-dir "$stage/index" >"$stage/dream.json"
rm -rf -- "$stage/index"
run_node "$ops/df-release-radar.mjs" --dry-run --json >"$stage/release-radar.json"
run_node "$ops/df-weekly-audit.mjs" --telemetry "$DF_TELEMETRY" --dream "$stage/dream.json" \
  --release-radar "$stage/release-radar.json" >"$stage/weekly-audit.json"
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
  if [[ $mode == dry-run ]]; then
    printf '%s\n' "$prompt"
  else
    addr=${DF_CTO_ADDR:-}
    [[ $addr =~ ^t[0-9a-z]{1,12}$ && -n ${DF_CTO_SPACE:-} && $DF_CTO_SPACE != @*@ ]] || fail 'cto_target_missing'
    hc get --json -- "$addr" | run_node -e '
      try {
        const t = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const [addr, space] = process.argv.slice(1);
        if (t.address !== addr || t.state !== "live" ||
            t.labels?.["herdr.space"] !== space || t.labels?.["herdr.tab"] !== "CTO") process.exitCode = 1;
      } catch { process.exitCode = 1; }
    ' -- "$addr" "$DF_CTO_SPACE" || fail 'cto_target_mismatch'
    hc send "$addr" -- "$prompt" >/dev/null
  fi
fi
