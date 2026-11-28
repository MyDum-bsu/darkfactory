#!/usr/bin/env bash
# Sync the fixed Board token and local profile set to explicit fleet hosts.
set -euo pipefail
umask 077
export LC_ALL=C

usage() { echo "usage: ${0##*/} [--dry-run|--apply] [user@]host ..." >&2; }
fail() { echo "sync_board_token_invalid: $1" >&2; exit 2; }

validate_hosts() {
  local host
  (($#)) || { usage; exit 2; }
  for host do
    [[ $host =~ ^([A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] ||
      fail 'expected explicit SSH host aliases'
  done
}

mode_has_no_group_or_other_write() {
  local mode
  mode=$(stat -c %a -- "$1") || return 1
  (( (8#$mode & 022) == 0 ))
}

safe_dir() {
  [[ -d $1 && ! -L $1 && -O $1 ]] || return 1
  mode_has_no_group_or_other_write "$1"
}

sync_files() {
  local root=${HOME:?}/.config dir path file receiver host
  local -a json files

  for dir in "$root" "$root/darkfactory" "$root/board" "$root/board/local"; do
    safe_dir "$dir" || fail 'unsafe configuration directory'
  done

  shopt -s nullglob
  json=("$root"/board/local/*.json)
  ((${#json[@]})) || fail 'no Board local profiles'

  files=(darkfactory/board-token darkfactory/dispatcher.env)
  for path in "${json[@]}"; do
    files+=("board/local/${path##*/}")
  done

  for file in "${files[@]}"; do
    path=$root/$file
    [[ -f $path && ! -L $path && -O $path && -r $path && -s $path && $(stat -c %h -- "$path") == 1 ]] ||
      fail 'missing or unsafe input file'
    mode_has_no_group_or_other_write "$path" || fail 'missing or unsafe input file'
  done

  # Refuse redirected or group-writable destination directories before rsync runs.
  # This constant remote fragment never contains a target, filename or secret.
  receiver='umask 077
uid=$(id -u) || exit 1
for d in .config .config/darkfactory .config/board .config/board/local; do
  [ ! -L "$d" ] || exit 1
  if [ -e "$d" ]; then
    [ -d "$d" ] || exit 1
    owner=$(stat -c %u -- "$d") || exit 1
    [ "$owner" = "$uid" ] || exit 1
    mode=$(stat -c %a -- "$d") || exit 1
    [ $((0$mode & 022)) -eq 0 ] || exit 1
  else
    mkdir -- "$d" || exit 1
  fi
done
exec rsync'

  for host do
    printf '%s\0' "${files[@]}" |
      rsync --from0 --files-from=- --relative --no-implied-dirs --perms --chmod=D700,F600 --ignore-times \
        --rsh='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no' \
        --rsync-path="$receiver" -- "$root/" "$host:.config/"
  done
}

case ${1:-} in
  --help) usage ;;
  --apply)
    shift
    validate_hosts "$@"
    sync_files "$@"
    ;;
  *)
    if [[ ${1:-} == --dry-run ]]; then shift; fi
    validate_hosts "$@"
    printf 'Would sync board-token, dispatcher.env and board/local/*.json to %s (no connection)\n' "$@"
    ;;
esac
