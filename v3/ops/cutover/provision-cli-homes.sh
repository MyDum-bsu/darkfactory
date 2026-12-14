#!/usr/bin/env bash
set -euo pipefail

# Idempotently seed isolated df3 CLI project homes with host OAuth/auth links and
# Antigravity first-run config so `agy -i` never blocks on login or theme-picker.
# Walks every component from $HOME with O_NOFOLLOW|O_DIRECTORY, validates strict
# single-component project IDs, and atomically publishes missing config files.

HOME_DIR="${HOME:?HOME must be set}"
FLEET_JSON="${1:-$HOME_DIR/projects/darkfactory/v3/ops/cutover/fleet-prod.json}"
CLI_ROOT="${2:-$HOME_DIR/.local/state/df3-live/cli}"

umask 077
python3 - "$HOME_DIR" "$FLEET_JSON" "$CLI_ROOT" <<'PY'
import json
import os
import pathlib
import re
import secrets
import stat
import sys

home_dir = pathlib.Path(sys.argv[1]).resolve()
fleet_json = pathlib.Path(sys.argv[2])
cli_root = pathlib.Path(sys.argv[3])
uid = os.geteuid()
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
SAFE_NAME_RE = re.compile(r"\A[A-Za-z0-9._-]{1,64}\Z")


def assert_single_component(name: str) -> None:
    if not SAFE_NAME_RE.fullmatch(name) or name in (".", ".."):
        raise SystemExit(f"FATAL: unsafe path component {name!r}")


def open_sub_dir(parent_fd: int, name: str, create: bool = True, enforce_mode: int | None = 0o700) -> int:
    assert_single_component(name)
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent_fd)
        except FileExistsError:
            pass
    fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o022) != 0:
            raise SystemExit(f"FATAL: untrusted or writable directory component {name!r}")
        if enforce_mode is not None:
            os.fchmod(fd, enforce_mode)
        return fd
    except Exception:
        os.close(fd)
        raise


def open_cli_root_from_home(base: pathlib.Path, target: pathlib.Path) -> int:
    try:
        rel = target.relative_to(base)
    except ValueError:
        raise SystemExit(f"FATAL: cli_root {target} must lie strictly inside {base}")
    if not rel.parts:
        raise SystemExit("FATAL: cli_root must be a subdirectory under HOME")
    cur_fd = os.open(str(base), DIR_FLAGS)
    st = os.fstat(cur_fd)
    if st.st_uid != uid or (st.st_mode & 0o022) != 0:
        os.close(cur_fd)
        raise SystemExit(f"FATAL: untrusted home directory {base}")
    for idx, part in enumerate(rel.parts):
        is_last = idx == len(rel.parts) - 1
        nxt_fd = open_sub_dir(cur_fd, part, create=True, enforce_mode=0o700 if is_last else None)
        os.close(cur_fd)
        cur_fd = nxt_fd
    return cur_fd


def safe_symlink(parent_fd: int, name: str, target: pathlib.Path, allow_regular_refresh: bool = False) -> bool:
    assert_single_component(name)
    if not target.exists():
        try:
            st = os.lstat(name, dir_fd=parent_fd)
        except FileNotFoundError:
            return False
        if allow_regular_refresh and stat.S_ISREG(st.st_mode) and st.st_uid == uid and (st.st_mode & 0o077) == 0:
            return True
        if not stat.S_ISLNK(st.st_mode) or os.readlink(name, dir_fd=parent_fd) != str(target):
            raise SystemExit(f"FATAL: unexpected entry {name!r} while host credential is absent")
        return False
    try:
        os.symlink(str(target), name, dir_fd=parent_fd)
    except FileExistsError:
        st = os.lstat(name, dir_fd=parent_fd)
        if not stat.S_ISLNK(st.st_mode):
            if allow_regular_refresh and stat.S_ISREG(st.st_mode) and st.st_uid == uid and (st.st_mode & 0o077) == 0:
                return True
            raise SystemExit(f"FATAL: refusing to replace non-symlink entry {name!r}")
        if os.readlink(name, dir_fd=parent_fd) != str(target):
            raise SystemExit(f"FATAL: symlink {name!r} points to unexpected target")
    return True


def verify_existing_file(parent_fd: int, name: str) -> None:
    rflags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    rfd = os.open(name, rflags, dir_fd=parent_fd)
    try:
        st = os.fstat(rfd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o022) != 0:
            raise SystemExit(f"FATAL: untrusted existing config file {name!r}")
        if name == "config.json":
            chunks = []
            total = 0
            while True:
                chunk = os.read(rfd, 8192)
                if not chunk:
                    break
                total += len(chunk)
                if total > 65536:
                    raise SystemExit(f"FATAL: existing {name!r} exceeds 64KiB")
                chunks.append(chunk)
            def _reject_const(c: str) -> None:
                raise ValueError(f"non-standard JSON constant {c!r}")
            try:
                parsed = json.loads(b"".join(chunks).decode("utf-8"), parse_constant=_reject_const)
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
                raise SystemExit(f"FATAL: invalid JSON in existing {name!r}")
            if not isinstance(parsed, dict) or parsed.get("hasSeenWelcome") is not True:
                raise SystemExit(f"FATAL: existing {name!r} missing required hasSeenWelcome=true")
    finally:
        os.close(rfd)


def write_if_missing(parent_fd: int, name: str, content: bytes) -> None:
    assert_single_component(name)
    try:
        verify_existing_file(parent_fd, name)
        return
    except FileNotFoundError:
        pass
    tmp_name = f".tmp-{secrets.token_hex(8)}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(tmp_name, flags, 0o600, dir_fd=parent_fd)
    try:
        try:
            view = memoryview(content)
            written = 0
            while written < len(view):
                n = os.write(fd, view[written:])
                if n <= 0:
                    raise OSError("short write")
                written += n
            os.fsync(fd)
        finally:
            os.close(fd)
        try:
            os.link(tmp_name, name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
        except FileExistsError:
            verify_existing_file(parent_fd, name)
    finally:
        try:
            os.unlink(tmp_name, dir_fd=parent_fd)
        except FileNotFoundError:
            pass
        os.fsync(parent_fd)


data = json.loads(fleet_json.read_text(encoding="utf-8"))
cli_root_fd = open_cli_root_from_home(home_dir, cli_root)
try:
    default_cfg = b'{"hasSeenWelcome":true,"theme":"dark","plugins":{"agy-persist":{"enabled":true}}}\n'
    missing_agy_auth = False
    for proj in data["projects"]:
        pid = proj["project"]
        h_fd = open_sub_dir(cli_root_fd, pid)
        try:
            g_fd = open_sub_dir(h_fd, ".gemini")
            try:
                ac_fd = open_sub_dir(g_fd, "antigravity-cli")
                try:
                    if not safe_symlink(ac_fd, "antigravity-oauth-token", home_dir / ".gemini" / "antigravity-cli" / "antigravity-oauth-token", allow_regular_refresh=True):
                        missing_agy_auth = True
                    write_if_missing(ac_fd, "settings.json", b'{"altScreenMode":"never","toolPermission":"always-proceed","useG1Credits":false}\n')
                    cache_fd = open_sub_dir(ac_fd, "cache")
                    try:
                        write_if_missing(cache_fd, "onboarding.json", b'{"consumerOnboardingComplete":true,"enterpriseOnboardingComplete":false,"onboardingComplete":true}\n')
                    finally:
                        os.close(cache_fd)
                    pl_fd = open_sub_dir(ac_fd, "plugins")
                    try:
                        safe_symlink(pl_fd, "agy-persist", home_dir / ".gemini" / "antigravity-cli" / "plugins" / "agy-persist")
                    finally:
                        os.close(pl_fd)
                finally:
                    os.close(ac_fd)
                cfg_fd = open_sub_dir(g_fd, "config")
                try:
                    write_if_missing(cfg_fd, "config.json", default_cfg)
                    write_if_missing(cfg_fd, ".migrated", b"")
                    write_if_missing(cfg_fd, "import_manifest.json", b'{"imported":true}\n')
                finally:
                    os.close(cfg_fd)
            finally:
                os.close(g_fd)

            c_fd = open_sub_dir(h_fd, ".config")
            try:
                safe_symlink(c_fd, "antigravity", home_dir / ".config" / "antigravity")
                safe_symlink(c_fd, "devin", home_dir / ".config" / "devin")
            finally:
                os.close(c_fd)

            cx_fd = open_sub_dir(h_fd, ".codex")
            try:
                safe_symlink(cx_fd, "auth.json", home_dir / ".codex" / "auth.json")
                write_if_missing(cx_fd, "config.toml", b"[tui]\nscreen_reader_detection_done = true\n")
            finally:
                os.close(cx_fd)

            write_if_missing(h_fd, ".gitconfig", b"[user]\n\tname = Factory\n\temail = factory@localhost\n")
        finally:
            os.close(h_fd)
finally:
    os.close(cli_root_fd)

status = "provision_cli_homes_warn_missing_agy_auth" if missing_agy_auth else "provision_cli_homes_ok"
print(f"{status} root={cli_root}")
PY
