#!/usr/bin/env bash
set -euo pipefail

# Idempotently seed isolated df3 CLI project homes with host OAuth/auth links,
# Antigravity first-run config, and verified Codex post-compaction restore hooks.
# Walks EVERY component from `/` -> $HOME -> cli_root with O_NOFOLLOW|O_DIRECTORY,
# runs inline Python strictly in isolated mode (`python3 -I`), fails closed if
# canonical hook sources are missing, and verifies + atomically refreshes stale
# hook scripts or hooks.json entries (`additionalContextLimit == 0`).

HOME_DIR="${HOME:?HOME must be set}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODEX_HOOK_SRC="${DF3_CODEX_HOOK_SRC:-${SCRIPT_DIR}/../../../ops/codex/hooks/post_compact_skill_restore.py}"
CODEX_HOOKS_TPL="${DF3_CODEX_HOOKS_TEMPLATE:-${SCRIPT_DIR}/../../../ops/codex/hooks/hooks.json}"
FLEET_JSON="${1:-$HOME_DIR/projects/darkfactory/v3/ops/cutover/fleet-prod.json}"
CLI_ROOT="${2:-$HOME_DIR/.local/state/df3-live/cli}"

umask 077
python3 -I - "$HOME_DIR" "$FLEET_JSON" "$CLI_ROOT" "$CODEX_HOOK_SRC" "$CODEX_HOOKS_TPL" <<'PY'
import hashlib
import json
import os
import pathlib
import re
import secrets
import shlex
import stat
import sys

home_raw = pathlib.Path(sys.argv[1])
fleet_json = pathlib.Path(sys.argv[2])
cli_root = pathlib.Path(sys.argv[3])
codex_hook_src = pathlib.Path(sys.argv[4])
codex_hooks_tpl = pathlib.Path(sys.argv[5])
uid = os.geteuid()
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
SAFE_NAME_RE = re.compile(r"\A[A-Za-z0-9._-]{1,64}\Z")
MAX_JSON_BYTES = 65536
REQUIRED_HOOK_EVENTS = (
    ("SessionStart", "^(startup|resume|compact|clear|fork)$"),
    ("PostToolUse", "^Bash$"),
)
PI_SETTINGS_ALLOWLIST = (
    "defaultProvider",
    "defaultModel",
    "defaultThinkingLevel",
    "theme",
    "compaction",
    "hideThinkingBlock",
    "quietStartup",
    "enabledModels",
    "modelThinkingLevels",
)


def _reject_const(c: str) -> None:
    raise ValueError(f"non-standard JSON constant {c!r}")


def is_exact_int(val: object, expected: int) -> bool:
    """Strictly match integer value; reject JSON booleans (since bool is a subclass of int in Python)."""
    return isinstance(val, int) and not isinstance(val, bool) and val == expected


def assert_single_component(name: str) -> None:
    if not SAFE_NAME_RE.fullmatch(name) or name in (".", ".."):
        raise SystemExit(f"FATAL: unsafe path component {name!r}")


def read_regular_nofollow_chain(path: pathlib.Path, max_bytes: int = 256 * 1024) -> bytes:
    # Normalize lexical `..` segments WITHOUT dereferencing symlinks so O_NOFOLLOW catches any symlink component.
    normalized = pathlib.Path(os.path.normpath(str(path)))
    if not normalized.is_absolute() or ".." in normalized.parts or len(normalized.parts) < 2:
        raise SystemExit(f"FATAL: invalid source path {path}")
    parent_fd = os.open("/", DIR_FLAGS)
    try:
        for comp in normalized.parts[1:-1]:
            nxt = os.open(comp, DIR_FLAGS, dir_fd=parent_fd)
            os.close(parent_fd)
            parent_fd = nxt
        fd = os.open(normalized.parts[-1], FILE_FLAGS, dir_fd=parent_fd)
    except OSError as exc:
        raise SystemExit(f"FATAL: required source file unavailable {path}: {exc}")
    finally:
        os.close(parent_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            raise SystemExit(f"FATAL: source file {path} is not a bounded regular file")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 16384)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise SystemExit(f"FATAL: source file {path} exceeds limit")
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def open_dir_nofollow_chain(target: pathlib.Path) -> int:
    if not target.is_absolute() or ".." in target.parts or len(target.parts) < 2:
        raise SystemExit(f"FATAL: invalid directory path {target}")
    cur_fd = os.open("/", DIR_FLAGS)
    try:
        for comp in target.parts[1:]:
            try:
                nxt_fd = os.open(comp, DIR_FLAGS, dir_fd=cur_fd)
            except OSError as exc:
                raise SystemExit(f"FATAL: refusing symlink or invalid directory component {comp!r} in {target}: {exc}")
            os.close(cur_fd)
            cur_fd = nxt_fd
        return cur_fd
    except BaseException:
        os.close(cur_fd)
        raise


def open_sub_dir(parent_fd: int, name: str, create: bool = True, enforce_mode: int | None = 0o700) -> int:
    assert_single_component(name)
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent_fd)
        except FileExistsError:
            pass
    try:
        fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    except OSError as exc:
        raise SystemExit(f"FATAL: untrusted or symlinked directory component {name!r}: {exc}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o022) != 0:
            raise SystemExit(f"FATAL: untrusted or writable directory component {name!r}")
        if enforce_mode is not None:
            os.fchmod(fd, enforce_mode)
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_cli_root_from_home(base: pathlib.Path, target: pathlib.Path) -> int:
    if not base.is_absolute() or ".." in base.parts:
        raise SystemExit(f"FATAL: invalid HOME {base}")
    if not target.is_absolute() or ".." in target.parts:
        raise SystemExit(f"FATAL: invalid cli_root {target}")
    try:
        rel = target.relative_to(base)
    except ValueError:
        raise SystemExit(f"FATAL: cli_root {target} must lie strictly inside {base}")
    if not rel.parts:
        raise SystemExit("FATAL: cli_root must be a subdirectory under HOME")
    # Walk EVERY parent component from `/` down to HOME with O_NOFOLLOW|O_DIRECTORY.
    cur_fd = open_dir_nofollow_chain(base)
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


def read_existing_regular(parent_fd: int, name: str, max_bytes: int = 256 * 1024) -> tuple[bytes, os.stat_result]:
    rfd = os.open(name, FILE_FLAGS, dir_fd=parent_fd)
    try:
        st = os.fstat(rfd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o022) != 0:
            raise SystemExit(f"FATAL: untrusted existing file {name!r}")
        if st.st_size > max_bytes:
            raise SystemExit(f"FATAL: existing {name!r} exceeds limit")
        chunks = []
        total = 0
        while True:
            chunk = os.read(rfd, 16384)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise SystemExit(f"FATAL: existing {name!r} exceeds limit")
            chunks.append(chunk)
        return b"".join(chunks), st
    finally:
        os.close(rfd)


def verify_existing_file(parent_fd: int, name: str) -> None:
    try:
        data, _ = read_existing_regular(parent_fd, name, max_bytes=MAX_JSON_BYTES if name == "config.json" else 256 * 1024)
    except FileNotFoundError:
        raise
    except OSError as exc:
        raise SystemExit(f"FATAL: untrusted existing config file {name!r}: {exc}")
    if name == "config.json":
        try:
            parsed = json.loads(data.decode("utf-8"), parse_constant=_reject_const)
        except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
            raise SystemExit(f"FATAL: invalid JSON in existing {name!r}")
        if not isinstance(parsed, dict) or parsed.get("hasSeenWelcome") is not True:
            raise SystemExit(f"FATAL: existing {name!r} missing required hasSeenWelcome=true")


def atomic_replace_dirfd(parent_fd: int, name: str, content: bytes, mode: int) -> None:
    assert_single_component(name)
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


def write_if_missing(parent_fd: int, name: str, content: bytes, mode: int = 0o600) -> None:
    assert_single_component(name)
    try:
        verify_existing_file(parent_fd, name)
        return
    except FileNotFoundError:
        pass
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


def sync_regular_file(parent_fd: int, name: str, desired: bytes, mode: int) -> None:
    """Verify existing regular file SHA-256 + mode and atomically refresh if stale or missing."""
    assert_single_component(name)
    want_sha = hashlib.sha256(desired).hexdigest()
    try:
        existing, st = read_existing_regular(parent_fd, name)
    except FileNotFoundError:
        atomic_replace_dirfd(parent_fd, name, desired, mode)
        return
    except OSError as exc:
        raise SystemExit(f"FATAL: refusing symlink or untrusted entry {name!r}: {exc}")
    if hashlib.sha256(existing).hexdigest() == want_sha and (st.st_mode & 0o777) == mode:
        return
    atomic_replace_dirfd(parent_fd, name, desired, mode)


def sync_codex_hooks_json(cx_fd: int, hook_script_abs: pathlib.Path) -> None:
    """Verify existing hooks.json integrity & additionalContextLimit==0; atomically refresh when stale."""
    cmd = f"python3 -I {shlex.quote(str(hook_script_abs))}"
    doc: dict = {}
    existed = False
    try:
        raw, st = read_existing_regular(cx_fd, "hooks.json", max_bytes=MAX_JSON_BYTES)
        existed = True
    except FileNotFoundError:
        raw = b""
        st = None
    except OSError as exc:
        raise SystemExit(f"FATAL: refusing symlink or untrusted hooks.json: {exc}")

    if existed:
        try:
            doc = json.loads(raw.decode("utf-8"), parse_constant=_reject_const)
        except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
            raise SystemExit(f"FATAL: invalid JSON in existing hooks.json: {exc}")
        if not isinstance(doc, dict):
            raise SystemExit("FATAL: existing hooks.json must be a JSON object")
    else:
        doc = {
            "description": "Darkfactory Codex post-compaction skill and instruction restore hooks (additionalContextLimit=0).",
        }

    hooks = doc.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise SystemExit("FATAL: existing hooks.json missing required hooks object")

    changed = not existed or (st is not None and (st.st_mode & 0o777) != 0o600)

    # Strip stale legacy post_compact_skill_restore.py entries from obsolete PostCompact
    # while preserving any unrelated custom hooks.
    if "PostCompact" in hooks and isinstance(hooks["PostCompact"], list):
        kept_entries = []
        pc_changed = False
        for entry in hooks["PostCompact"]:
            if not isinstance(entry, dict) or not isinstance(entry.get("hooks"), list):
                kept_entries.append(entry)
                continue
            orig_sub = entry["hooks"]
            kept_sub = [
                h
                for h in orig_sub
                if not (isinstance(h, dict) and "post_compact_skill_restore.py" in str(h.get("command", "")))
            ]
            if len(kept_sub) != len(orig_sub):
                pc_changed = True
                if kept_sub:
                    updated_entry = dict(entry)
                    updated_entry["hooks"] = kept_sub
                    kept_entries.append(updated_entry)
            else:
                kept_entries.append(entry)
        if pc_changed:
            changed = True
            if kept_entries:
                hooks["PostCompact"] = kept_entries
            else:
                del hooks["PostCompact"]

    for event_name, matcher in REQUIRED_HOOK_EVENTS:
        entries = hooks.get(event_name)
        if entries is None:
            entries = []
            hooks[event_name] = entries
            changed = True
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
                    found = True
                    if (
                        h.get("type") != "command"
                        or h.get("command") != cmd
                        or not is_exact_int(h.get("timeout"), 15)
                        or not is_exact_int(h.get("additionalContextLimit"), 0)
                        or entry.get("matcher") != matcher
                    ):
                        entry["matcher"] = matcher
                        h["type"] = "command"
                        h["command"] = cmd
                        h["timeout"] = 15
                        h["additionalContextLimit"] = 0
                        changed = True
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
            changed = True

    if changed:
        rendered = (json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        atomic_replace_dirfd(cx_fd, "hooks.json", rendered, 0o600)


def sync_pi_settings_json(pa_fd: int, host_settings: pathlib.Path) -> None:
    """Safely read host ~/.pi/agent/settings.json and write a sanitized 0600 regular file."""
    if not os.path.lexists(host_settings):
        try:
            st = os.lstat("settings.json", dir_fd=pa_fd)
        except FileNotFoundError:
            return
        if stat.S_ISLNK(st.st_mode) and os.readlink("settings.json", dir_fd=pa_fd) == str(host_settings):
            os.unlink("settings.json", dir_fd=pa_fd)
            os.fsync(pa_fd)
        return

    raw = read_regular_nofollow_chain(host_settings, max_bytes=256 * 1024)
    try:
        doc = json.loads(raw.decode("utf-8"), parse_constant=_reject_const)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise SystemExit(f"FATAL: invalid JSON in host pi settings {host_settings}: {exc}")
    if not isinstance(doc, dict):
        raise SystemExit(f"FATAL: host pi settings {host_settings} must be a JSON object")

    sanitized = {k: doc[k] for k in PI_SETTINGS_ALLOWLIST if k in doc}
    rendered = (json.dumps(sanitized, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    want_sha = hashlib.sha256(rendered).hexdigest()

    try:
        st = os.lstat("settings.json", dir_fd=pa_fd)
    except FileNotFoundError:
        atomic_replace_dirfd(pa_fd, "settings.json", rendered, 0o600)
        return

    if stat.S_ISLNK(st.st_mode):
        atomic_replace_dirfd(pa_fd, "settings.json", rendered, 0o600)
        return

    if not stat.S_ISREG(st.st_mode):
        raise SystemExit("FATAL: refusing non-regular existing .pi/agent/settings.json")

    try:
        existing, reg_st = read_existing_regular(pa_fd, "settings.json", max_bytes=256 * 1024)
    except OSError as exc:
        raise SystemExit(f"FATAL: untrusted existing .pi/agent/settings.json: {exc}")

    if hashlib.sha256(existing).hexdigest() == want_sha and (reg_st.st_mode & 0o777) == 0o600:
        return
    atomic_replace_dirfd(pa_fd, "settings.json", rendered, 0o600)


# Fail closed if canonical Codex post-compaction hook source or template is missing or malformed!
codex_hook_bytes = read_regular_nofollow_chain(codex_hook_src)
codex_tpl_bytes = read_regular_nofollow_chain(codex_hooks_tpl, max_bytes=MAX_JSON_BYTES)
try:
    tpl_doc = json.loads(codex_tpl_bytes.decode("utf-8"), parse_constant=_reject_const)
    tpl_hooks = tpl_doc.get("hooks") if isinstance(tpl_doc, dict) else None
    if not isinstance(tpl_hooks, dict):
        raise ValueError("missing hooks object")
    for ev_name, _ in REQUIRED_HOOK_EVENTS:
        ev_entries = tpl_hooks.get(ev_name)
        if not isinstance(ev_entries, list) or not ev_entries:
            raise ValueError(f"missing {ev_name} in template")
        for entry in ev_entries:
            for h in entry.get("hooks", []):
                if not is_exact_int(h.get("additionalContextLimit"), 0):
                    raise ValueError(f"{ev_name} template missing integer additionalContextLimit=0")
except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
    raise SystemExit(f"FATAL: invalid canonical Codex hooks.json template {codex_hooks_tpl}: {exc}")

data = json.loads(fleet_json.read_text(encoding="utf-8"))
cli_root_fd = open_cli_root_from_home(home_raw, cli_root)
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
                    if not safe_symlink(ac_fd, "antigravity-oauth-token", home_raw / ".gemini" / "antigravity-cli" / "antigravity-oauth-token", allow_regular_refresh=True):
                        missing_agy_auth = True
                    write_if_missing(ac_fd, "settings.json", b'{"altScreenMode":"never","toolPermission":"always-proceed","useG1Credits":false}\n')
                    cache_fd = open_sub_dir(ac_fd, "cache")
                    try:
                        write_if_missing(cache_fd, "onboarding.json", b'{"consumerOnboardingComplete":true,"enterpriseOnboardingComplete":false,"onboardingComplete":true}\n')
                    finally:
                        os.close(cache_fd)
                    pl_fd = open_sub_dir(ac_fd, "plugins")
                    try:
                        safe_symlink(pl_fd, "agy-persist", home_raw / ".gemini" / "antigravity-cli" / "plugins" / "agy-persist")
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
                safe_symlink(c_fd, "antigravity", home_raw / ".config" / "antigravity")
                safe_symlink(c_fd, "devin", home_raw / ".config" / "devin")
            finally:
                os.close(c_fd)

            host_devin_creds = home_raw / ".local" / "share" / "devin" / "credentials.toml"
            if host_devin_creds.exists():
                loc_fd = open_sub_dir(h_fd, ".local")
                try:
                    sh_fd = open_sub_dir(loc_fd, "share")
                    try:
                        dv_fd = open_sub_dir(sh_fd, "devin")
                        try:
                            safe_symlink(dv_fd, "credentials.toml", host_devin_creds, allow_regular_refresh=True)
                        finally:
                            os.close(dv_fd)
                    finally:
                        os.close(sh_fd)
                finally:
                    os.close(loc_fd)

            cx_fd = open_sub_dir(h_fd, ".codex")
            try:
                safe_symlink(cx_fd, "auth.json", home_raw / ".codex" / "auth.json")
                write_if_missing(cx_fd, "config.toml", b"[tui]\nscreen_reader_detection_done = true\n")
                hk_fd = open_sub_dir(cx_fd, "hooks")
                try:
                    sync_regular_file(hk_fd, "post_compact_skill_restore.py", codex_hook_bytes, mode=0o700)
                finally:
                    os.close(hk_fd)
                hook_script_abs = cli_root / pid / ".codex" / "hooks" / "post_compact_skill_restore.py"
                sync_codex_hooks_json(cx_fd, hook_script_abs)
            finally:
                os.close(cx_fd)

            host_pi_agent = home_raw / ".pi" / "agent"
            if (host_pi_agent / "auth.json").exists():
                pi_fd = open_sub_dir(h_fd, ".pi")
                try:
                    pa_fd = open_sub_dir(pi_fd, "agent")
                    try:
                        safe_symlink(pa_fd, "auth.json", host_pi_agent / "auth.json", allow_regular_refresh=True)
                        if (host_pi_agent / "models-store.json").exists():
                            safe_symlink(pa_fd, "models-store.json", host_pi_agent / "models-store.json")
                        sync_pi_settings_json(pa_fd, host_pi_agent / "settings.json")
                    finally:
                        os.close(pa_fd)
                finally:
                    os.close(pi_fd)

            write_if_missing(h_fd, ".gitconfig", b"[user]\n\tname = Factory\n\temail = factory@localhost\n")
        finally:
            os.close(h_fd)
finally:
    os.close(cli_root_fd)

status = "provision_cli_homes_warn_missing_agy_auth" if missing_agy_auth else "provision_cli_homes_ok"
print(f"{status} root={cli_root}")
PY
