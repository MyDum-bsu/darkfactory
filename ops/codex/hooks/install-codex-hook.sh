#!/usr/bin/env bash
set -euo pipefail
umask 077

# Safely install or merge the Darkfactory Codex post-compaction restore hook
# into a target CODEX_HOME (default: $HOME/.codex) without following symlinks
# in ANY parent directory component or overwriting custom hooks. Runs inline
# Python strictly in isolated mode (`python3 -I`).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_PY="${SCRIPT_DIR}/post_compact_skill_restore.py"
SRC_TEMPLATE="${SCRIPT_DIR}/hooks.json"
CODEX_HOME_DIR="${1:-${CODEX_HOME:-$HOME/.codex}}"

exec python3 -I - "${CODEX_HOME_DIR}" "${SRC_PY}" "${SRC_TEMPLATE}" <<'PY'
import hashlib
import json
import os
import pathlib
import secrets
import shlex
import stat
import sys

codex_home_raw, src_py_raw, src_tpl_raw = sys.argv[1:4]
uid = os.geteuid()
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
MAX_JSON_BYTES = 65536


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


# Fail closed if source script or template is missing or invalid.
src_py_bytes = read_regular_nofollow_chain(pathlib.Path(src_py_raw))
src_tpl_bytes = read_regular_nofollow_chain(pathlib.Path(src_tpl_raw), max_bytes=MAX_JSON_BYTES)
try:
    tpl_doc = json.loads(src_tpl_bytes.decode("utf-8"), parse_constant=_reject_const)
    if not isinstance(tpl_doc, dict) or not isinstance(tpl_doc.get("hooks"), dict):
        raise ValueError("missing hooks object")
except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
    raise SystemExit(f"FATAL: invalid hooks.json template: {exc}")

codex_home = pathlib.Path(codex_home_raw)
codex_fd = open_or_create_dir_chain(codex_home)
try:
    hooks_fd = open_sub_dir(codex_fd, "hooks")
    try:
        atomic_replace_dirfd(hooks_fd, "post_compact_skill_restore.py", src_py_bytes, 0o700)
    finally:
        os.close(hooks_fd)

    dest_py = codex_home / "hooks" / "post_compact_skill_restore.py"
    cmd = f"python3 -I {shlex.quote(str(dest_py))}"

    doc: dict = {}
    try:
        rfd = os.open("hooks.json", FILE_FLAGS, dir_fd=codex_fd)
    except FileNotFoundError:
        rfd = -1
    except OSError as exc:
        raise SystemExit(f"FATAL: refusing symlink or unreadable hooks.json: {exc}")

    if rfd >= 0:
        try:
            st = os.fstat(rfd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o022) != 0:
                raise SystemExit("FATAL: existing hooks.json must be a user-owned non-writable regular file")
            if st.st_size > MAX_JSON_BYTES:
                raise SystemExit("FATAL: existing hooks.json exceeds 64KiB")
            chunks = []
            total = 0
            while True:
                chunk = os.read(rfd, 8192)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_JSON_BYTES:
                    raise SystemExit("FATAL: existing hooks.json exceeds 64KiB")
                chunks.append(chunk)
            try:
                doc = json.loads(b"".join(chunks).decode("utf-8"), parse_constant=_reject_const)
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                raise SystemExit(f"FATAL: invalid JSON in existing hooks.json: {exc}")
            if not isinstance(doc, dict):
                raise SystemExit("FATAL: existing hooks.json is not a JSON object")
        finally:
            os.close(rfd)

    hooks = doc.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise SystemExit("FATAL: existing hooks.json has non-object 'hooks'")

    desired = [
        ("SessionStart", "^(startup|resume|compact|clear|fork)$"),
        ("PostCompact", "^(manual|auto)$"),
        ("PostToolUse", "^Bash$"),
    ]
    for event_name, matcher in desired:
        entries = hooks.setdefault(event_name, [])
        if not isinstance(entries, list):
            raise SystemExit(f"FATAL: hooks[{event_name!r}] is not a list")
        found = False
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            sub = entry.get("hooks")
            if not isinstance(sub, list):
                continue
            for h in sub:
                if isinstance(h, dict) and "post_compact_skill_restore.py" in str(h.get("command", "")):
                    entry["matcher"] = matcher
                    h["type"] = "command"
                    h["command"] = cmd
                    h["timeout"] = 15
                    h["additionalContextLimit"] = 0
                    found = True
        if not found:
            entries.append(
                {
                    "matcher": matcher,
                    "hooks": [
                        {
                            "type": "command",
                            "command": cmd,
                            "timeout": 15,
                            "additionalContextLimit": 0,
                        }
                    ],
                }
            )

    rendered = (json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    atomic_replace_dirfd(codex_fd, "hooks.json", rendered, 0o600)
finally:
    os.close(codex_fd)

sha_short = hashlib.sha256(src_py_bytes).hexdigest()[:12]
print(
    f"codex_hook_installed hooks={codex_home / 'hooks.json'} "
    f"script={codex_home / 'hooks' / 'post_compact_skill_restore.py'} "
    f"sha256={sha_short} additionalContextLimit=0"
)
PY
