#!/usr/bin/env bash
set -euo pipefail
umask 077

# Usage: install-codex-hook.sh [--set-compact-limit N] [CODEX_HOME]
# Safely install or merge the Darkfactory Codex post-compaction restore hook
# into a target CODEX_HOME (default: $HOME/.codex) without following symlinks
# in ANY parent directory component or overwriting custom hooks. Runs inline
# Python 3.11+ strictly in isolated mode (`python3 -I`).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_PY="${SCRIPT_DIR}/post_compact_skill_restore.py"
SRC_TEMPLATE="${SCRIPT_DIR}/hooks.json"
exec python3 -I - "$SRC_PY" "$SRC_TEMPLATE" "$@" <<'PY'
import argparse
import fcntl
import hashlib
import json
import os
import pathlib
import re
import secrets
import shlex
import stat
import sys
import tomllib

src_py_raw, src_tpl_raw = sys.argv[1:3]
parser = argparse.ArgumentParser(prog="install-codex-hook.sh", allow_abbrev=False)
parser.add_argument("codex_home", nargs="?", default=os.environ.get("CODEX_HOME") or pathlib.Path.home() / ".codex")
parser.add_argument("--set-compact-limit", metavar="N", default="400000",
                    help="set the top-level auto-compaction threshold (default 400000)")
args = parser.parse_args(sys.argv[3:])
if not re.fullmatch(r"[1-9][0-9]{0,18}", args.set_compact_limit) or int(args.set_compact_limit) >= 2**63:
    parser.error("--set-compact-limit must be a positive signed 64-bit integer")
limit = int(args.set_compact_limit)
uid = os.geteuid()
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
MAX_JSON_BYTES = 65536
MAX_CONFIG_BYTES = 1024 * 1024
LIMIT_KEY = "model_auto_compact_token_limit"
LIMIT_LINE = re.compile(
    rf"""^[ \t]*(?:{LIMIT_KEY}|"{LIMIT_KEY}"|'{LIMIT_KEY}')[ \t]*=[ \t]*"""
    r"([+-]?[0-9][0-9a-fA-F_xo]*)(?=[ \t]*(?:#.*)?\r?$)", re.MULTILINE,
)


def _reject_const(c: str) -> None:
    raise ValueError(f"non-standard JSON constant {c!r}")


def read_regular_nofollow_chain(path: pathlib.Path, max_bytes: int = 256 * 1024) -> bytes:
    if not path.is_absolute() or ".." in path.parts or len(path.parts) < 2:
        raise SystemExit(f"FATAL: invalid source path {path}")
    parent_fd = os.open("/", DIR_FLAGS)
    try:
        for comp in path.parts[1:-1]:
            nxt = os.open(comp, DIR_FLAGS, dir_fd=parent_fd)
            os.close(parent_fd)
            parent_fd = nxt
        fd = os.open(path.parts[-1], FILE_FLAGS, dir_fd=parent_fd)
    except OSError as exc:
        raise SystemExit(f"FATAL: cannot safely open source {path}: {exc}")
    finally:
        os.close(parent_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            raise SystemExit(f"FATAL: source {path} is not a bounded regular file")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 16384)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise SystemExit(f"FATAL: source {path} exceeds limit")
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def open_or_create_dir_chain(target: pathlib.Path) -> int:
    if not target.is_absolute() or ".." in target.parts or len(target.parts) < 2:
        raise SystemExit(f"FATAL: target CODEX_HOME must be a clean absolute path, got {target}")
    cur_fd = os.open("/", DIR_FLAGS)
    parts = target.parts[1:]
    try:
        for idx, comp in enumerate(parts):
            is_leaf = idx == len(parts) - 1
            try:
                nxt_fd = os.open(comp, DIR_FLAGS, dir_fd=cur_fd)
            except FileNotFoundError:
                if not is_leaf:
                    raise SystemExit(f"FATAL: missing parent directory component {comp!r} in {target}")
                os.mkdir(comp, 0o700, dir_fd=cur_fd)
                nxt_fd = os.open(comp, DIR_FLAGS, dir_fd=cur_fd)
            except OSError as exc:
                raise SystemExit(f"FATAL: refusing symlink or untrusted directory component {comp!r}: {exc}")
            os.close(cur_fd)
            cur_fd = nxt_fd
            if is_leaf:
                st = os.fstat(cur_fd)
                if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o022) != 0:
                    raise SystemExit(f"FATAL: untrusted target directory {target}")
                os.fchmod(cur_fd, 0o700)
        return cur_fd
    except BaseException:
        os.close(cur_fd)
        raise


def open_sub_dir(parent_fd: int, name: str) -> int:
    try:
        os.mkdir(name, 0o700, dir_fd=parent_fd)
    except FileExistsError:
        pass
    try:
        fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    except OSError as exc:
        raise SystemExit(f"FATAL: refusing symlink or invalid subdir {name!r}: {exc}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o022) != 0:
            raise SystemExit(f"FATAL: untrusted subdir {name!r}")
        os.fchmod(fd, 0o700)
        return fd
    except BaseException:
        os.close(fd)
        raise


def atomic_replace_dirfd(parent_fd: int, name: str, content: bytes, mode: int) -> None:
    tmp_name = f".tmp-{secrets.token_hex(8)}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(tmp_name, flags, mode, dir_fd=parent_fd)
    try:
        try:
            view = memoryview(content)
            written = 0
            while written < len(view):
                n = os.write(fd, view[written:])
                if n <= 0:
                    raise OSError("short write")
                written += n
            os.fchmod(fd, mode)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp_name, name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
        os.fsync(parent_fd)
    except BaseException:
        try:
            os.unlink(tmp_name, dir_fd=parent_fd)
        except FileNotFoundError:
            pass
        raise


def read_existing(parent_fd: int, name: str, max_bytes: int) -> bytes | None:
    try:
        fd = os.open(name, FILE_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise SystemExit(f"FATAL: refusing symlink or unreadable {name}: {exc}")
    with os.fdopen(fd, "rb") as file:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or st.st_mode & 0o022 or st.st_nlink != 1:
            raise SystemExit(f"FATAL: untrusted existing {name}")
        data = file.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise SystemExit(f"FATAL: existing {name} exceeds size limit")
        return data


def update_limit(raw: bytes) -> bytes:
    """Edit one integer token, leaving all unrelated TOML and comments byte-for-byte intact."""
    try:
        text = raw.decode("utf-8")
        original = tomllib.loads(text)
    except (ValueError, RecursionError):
        raise SystemExit("FATAL: invalid config.toml")
    if LIMIT_KEY not in original:
        newline = "\r\n" if "\r\n" in text else "\n"
        return f"{LIMIT_KEY} = {limit}{newline}".encode() + raw
    if type(original[LIMIT_KEY]) is not int:
        raise SystemExit(f"FATAL: {LIMIT_KEY} must be a TOML integer")
    if original[LIMIT_KEY] == limit:
        return raw
    # A line inside a triple-quoted string or nested table can look identical.
    # Commit a candidate only when TOML parsing confirms the top-level change.
    for i, match in enumerate(LIMIT_LINE.finditer(text)):
        if i >= 32:
            break
        candidate = text[:match.start(1)] + str(limit) + text[match.end(1):]
        try:
            if tomllib.loads(candidate).get(LIMIT_KEY) == limit:
                return candidate.encode("utf-8")
        except (ValueError, RecursionError):
            continue
    raise SystemExit(f"FATAL: cannot safely update {LIMIT_KEY}")


def merge_hooks(hooks: dict, templates: dict, cmd: str) -> None:
    """Replace only our exact commands, leaving other handlers and their matchers intact."""
    commands = (cmd, templates["SessionStart"][0]["hooks"][0]["command"])
    # PostCompact cannot emit additionalContext. Retire our old registration
    # on upgrades. SessionStart with source=compact handles the continuation.
    for event in (*templates, "PostCompact"):
        entries = hooks.get(event, [])
        if not isinstance(entries, list):
            raise SystemExit(f"FATAL: hooks[{event!r}] is not a list")
        merged = []
        for entry in entries:
            if not isinstance(entry, dict) or not isinstance(entry.get("hooks"), list):
                merged.append(entry)
                continue
            keep = [
                h for h in entry["hooks"]
                if not (isinstance(h, dict) and h.get("type") == "command" and h.get("command") in commands)
            ]
            if keep or not entry["hooks"]:
                merged.append({**entry, "hooks": keep})
        for group in templates.get(event, []):
            merged.append({**group, "hooks": [{**h, "command": cmd} for h in group["hooks"]]})
        if merged:
            hooks[event] = merged
        elif entries:
            del hooks[event]


# Fail closed if source script or template is missing or invalid.
src_py_bytes = read_regular_nofollow_chain(pathlib.Path(src_py_raw))
src_tpl_bytes = read_regular_nofollow_chain(pathlib.Path(src_tpl_raw), max_bytes=MAX_JSON_BYTES)
try:
    tpl_doc = json.loads(src_tpl_bytes.decode("utf-8"), parse_constant=_reject_const)
    if not isinstance(tpl_doc, dict) or not isinstance(tpl_doc.get("hooks"), dict):
        raise ValueError("missing hooks object")
except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
    raise SystemExit(f"FATAL: invalid hooks.json template: {exc}")

codex_home = pathlib.Path(args.codex_home)
codex_fd = open_or_create_dir_chain(codex_home)
try:
    fcntl.flock(codex_fd, fcntl.LOCK_EX)
    old_config = read_existing(codex_fd, "config.toml", MAX_CONFIG_BYTES)
    new_config = update_limit(old_config or b"")
    dest_py = codex_home / "hooks" / "post_compact_skill_restore.py"
    cmd = f"python3 -I {shlex.quote(str(dest_py))}"

    doc: dict = {}
    old_hooks = read_existing(codex_fd, "hooks.json", MAX_JSON_BYTES)
    if old_hooks is not None:
        try:
            doc = json.loads(old_hooks.decode("utf-8"), parse_constant=_reject_const)
        except (ValueError, RecursionError):
            raise SystemExit("FATAL: invalid JSON in existing hooks.json")
        if not isinstance(doc, dict):
            raise SystemExit("FATAL: existing hooks.json is not a JSON object")

    hooks = doc.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise SystemExit("FATAL: existing hooks.json has non-object 'hooks'")

    merge_hooks(hooks, tpl_doc["hooks"], cmd)

    rendered = (json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    if len(rendered) > MAX_JSON_BYTES or len(new_config) > MAX_CONFIG_BYTES:
        raise SystemExit("FATAL: merged configuration exceeds size limit")
    hooks_fd = open_sub_dir(codex_fd, "hooks")
    try:
        read_existing(hooks_fd, dest_py.name, 256 * 1024)
        atomic_replace_dirfd(hooks_fd, dest_py.name, src_py_bytes, 0o700)
    finally:
        os.close(hooks_fd)
    atomic_replace_dirfd(codex_fd, "hooks.json", rendered, 0o600)
    if new_config != old_config:
        atomic_replace_dirfd(codex_fd, "config.toml", new_config, 0o600)
finally:
    os.close(codex_fd)

sha_short = hashlib.sha256(src_py_bytes).hexdigest()[:12]
print(
    f"codex_hook_installed hooks={codex_home / 'hooks.json'} "
    f"script={codex_home / 'hooks' / 'post_compact_skill_restore.py'} "
    f"sha256={sha_short} additionalContextLimit=0 {LIMIT_KEY}={limit}"
)
print("Review hook trust in Codex /hooks before use.")
PY
