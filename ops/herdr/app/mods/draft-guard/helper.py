#!/usr/bin/env python3
"""Local clipboard, durable media, and atomic state helper for Herdr draft-guard."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import unquote, urlparse

MAX_MEDIA_BYTES = 50 * 1024 * 1024
MAX_TEXT_BYTES = 512 * 1024
MAX_HISTORY = 30
ORPHAN_GRACE_SEC = 3600

IMAGE_MIMES = [
    ("image/png", ".png"),
    ("image/jpeg", ".jpg"),
    ("image/webp", ".webp"),
    ("image/gif", ".gif"),
    ("image/bmp", ".bmp"),
    ("image/tiff", ".tiff"),
]


def _emit(payload: dict) -> int:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


def _ensure_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass
    return path


def _safe_filename(name: str, fallback: str = "file") -> str:
    base = os.path.basename(name or "").strip()
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._")
    if not cleaned:
        return fallback
    return cleaned[:80]


def _atomic_write_json(target: Path, data: dict) -> None:
    _ensure_dir(target.parent)
    fd, tmp_name = tempfile.mkstemp(prefix=".state-", suffix=".tmp", dir=str(target.parent))
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _has_wayland() -> bool:
    return bool(os.environ.get("WAYLAND_DISPLAY")) and shutil.which("wl-paste") is not None


def _has_x11() -> bool:
    return bool(os.environ.get("DISPLAY")) and shutil.which("xclip") is not None


def _run_bytes(cmd: list[str], timeout: float = 2.5) -> tuple[int, bytes]:
    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
        )
        return proc.returncode, proc.stdout
    except Exception:
        return 1, b""


def _clipboard_types() -> tuple[str, list[str]]:
    if _has_wayland():
        rc, out = _run_bytes(["wl-paste", "--list-types"])
        if rc == 0 and out:
            return "wayland", [line.strip() for line in out.decode("utf-8", "ignore").splitlines() if line.strip()]
    if _has_x11():
        rc, out = _run_bytes(["xclip", "-selection", "clipboard", "-t", "TARGETS", "-o"])
        if rc == 0 and out:
            return "x11", [line.strip() for line in out.decode("utf-8", "ignore").splitlines() if line.strip()]
    return "none", []


def _clipboard_read(backend: str, mime: str) -> bytes:
    if backend == "wayland":
        rc, out = _run_bytes(["wl-paste", "--no-newline", "-t", mime], timeout=3.0)
        return out if rc == 0 else b""
    if backend == "x11":
        rc, out = _run_bytes(["xclip", "-selection", "clipboard", "-t", mime, "-o"], timeout=3.0)
        return out if rc == 0 else b""
    return b""


def _save_bytes_to_media(media_dir: Path, raw: bytes, ext: str, display_name: str, kind: str) -> dict:
    _ensure_dir(media_dir)
    digest = hashlib.sha256(raw).hexdigest()
    short = digest[:12]
    safe = _safe_filename(display_name, f"pasted{ext}")
    if not safe.lower().endswith(ext.lower()) and ext:
        safe = f"{safe}{ext}"
    # Deduplicate by sha256 prefix inside media_dir if identical bytes already exist.
    for existing in media_dir.glob(f"*-{short}-*"):
        if existing.is_file() and existing.stat().st_size == len(raw):
            return {
                "id": f"att-{short}",
                "kind": kind,
                "name": display_name,
                "localPath": str(existing),
                "sha256": digest,
                "bytes": len(raw),
                "savedAt": int(time.time() * 1000),
            }
    ts_ms = int(time.time() * 1000)
    dest = media_dir / f"{ts_ms}-{short}-{safe}"
    fd, tmp_name = tempfile.mkstemp(prefix=".media-", suffix=".tmp", dir=str(media_dir))
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, dest)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return {
        "id": f"att-{short}",
        "kind": kind,
        "name": display_name,
        "localPath": str(dest),
        "sha256": digest,
        "bytes": len(raw),
        "savedAt": ts_ms,
    }


def _copy_file_to_media(media_dir: Path, src_path: str) -> dict | None:
    p = Path(src_path)
    try:
        st = p.stat()
    except OSError:
        return None
    if not p.is_file() or st.st_size <= 0 or st.st_size > MAX_MEDIA_BYTES:
        return None
    raw = p.read_bytes()
    ext = p.suffix or ""
    kind = "image" if ext.lower() in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff"} else "file"
    att = _save_bytes_to_media(media_dir, raw, ext, p.name, kind)
    att["origPath"] = str(p)
    return att


def cmd_capture_clipboard(draft_dir: Path) -> int:
    media_dir = _ensure_dir(draft_dir / "media")
    backend, types = _clipboard_types()
    if backend == "none" or not types:
        return _emit({"ok": True, "kind": "empty"})

    type_set = set(types)

    # 1. Copied file list (e.g. Ctrl+C in file manager).
    if "text/uri-list" in type_set:
        raw_uri = _clipboard_read(backend, "text/uri-list").decode("utf-8", "ignore")
        attachments = []
        for line in raw_uri.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parsed = urlparse(line)
            if parsed.scheme == "file" and parsed.path:
                att = _copy_file_to_media(media_dir, unquote(parsed.path))
                if att:
                    attachments.append(att)
        if attachments:
            return _emit({"ok": True, "kind": "files", "attachments": attachments})

    # 2. Clipboard image (screenshot / copied image).
    for mime, ext in IMAGE_MIMES:
        if mime in type_set:
            raw = _clipboard_read(backend, mime)
            if raw and len(raw) <= MAX_MEDIA_BYTES:
                stamp = time.strftime("%H%M%S", time.localtime())
                att = _save_bytes_to_media(media_dir, raw, ext, f"screenshot-{stamp}{ext}", "image")
                return _emit({"ok": True, "kind": "image", "attachments": [att]})

    # 3. Plain text clipboard (useful to preserve long pasted prompts).
    for mime in ("text/plain;charset=utf-8", "UTF8_STRING", "text/plain"):
        if mime in type_set:
            raw = _clipboard_read(backend, mime)
            if raw:
                if len(raw) > MAX_TEXT_BYTES:
                    raw = raw[:MAX_TEXT_BYTES]
                text = raw.decode("utf-8", "replace")
                if text.strip():
                    return _emit({"ok": True, "kind": "text", "text": text, "bytes": len(raw)})

    return _emit({"ok": True, "kind": "empty"})


def cmd_save_files(draft_dir: Path, paths: list[str]) -> int:
    media_dir = _ensure_dir(draft_dir / "media")
    attachments = []
    for src in paths:
        att = _copy_file_to_media(media_dir, src)
        if att:
            attachments.append(att)
    return _emit({"ok": True, "attachments": attachments})


def _default_state() -> dict:
    return {"version": 1, "active": {}, "history": []}


def cmd_store_load(draft_dir: Path) -> int:
    state_path = draft_dir / "state.json"
    if not state_path.is_file():
        return _emit(_default_state())
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return _emit(_default_state())
        data.setdefault("version", 1)
        if not isinstance(data.get("active"), dict):
            data["active"] = {}
        if not isinstance(data.get("history"), list):
            data["history"] = []
        return _emit(data)
    except Exception:
        return _emit(_default_state())


def _gc_media(draft_dir: Path, state: dict) -> int:
    media_dir = draft_dir / "media"
    if not media_dir.is_dir():
        return 0
    referenced: set[str] = set()
    entries = list(state.get("active", {}).values()) + list(state.get("history", []))
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        for att in entry.get("attachments") or []:
            if isinstance(att, dict) and att.get("localPath"):
                referenced.add(os.path.realpath(att["localPath"]))
    now = time.time()
    removed = 0
    for child in media_dir.iterdir():
        if not child.is_file() or child.name.startswith("."):
            continue
        try:
            rp = os.path.realpath(str(child))
            if rp not in referenced and (now - child.stat().st_mtime) > ORPHAN_GRACE_SEC:
                child.unlink()
                removed += 1
        except OSError:
            pass
    return removed


def cmd_store_save(draft_dir: Path, payload_file: Path) -> int:
    try:
        raw = payload_file.read_text(encoding="utf-8")
        data = json.loads(raw)
    finally:
        try:
            payload_file.unlink()
        except OSError:
            pass
    if not isinstance(data, dict):
        return _emit({"ok": False, "error": "invalid_state"})
    history = data.get("history") if isinstance(data.get("history"), list) else []
    data["version"] = 1
    data["active"] = data.get("active") if isinstance(data.get("active"), dict) else {}
    data["history"] = history[:MAX_HISTORY]
    _atomic_write_json(draft_dir / "state.json", data)
    removed = _gc_media(draft_dir, data)
    return _emit({"ok": True, "gcRemoved": removed})


def cmd_clip_backup(backup_file: Path) -> int:
    backend, types = _clipboard_types()
    type_set = set(types)
    for mime in ("text/plain;charset=utf-8", "UTF8_STRING", "text/plain"):
        if mime in type_set:
            raw = _clipboard_read(backend, mime)
            if raw and len(raw) <= MAX_TEXT_BYTES:
                _ensure_dir(backup_file.parent)
                backup_file.write_bytes(raw)
                try:
                    os.chmod(backup_file, 0o600)
                except OSError:
                    pass
                return _emit({"ok": True, "backedUp": True})
    return _emit({"ok": True, "backedUp": False})


def _set_clipboard_bytes(raw: bytes) -> bool:
    if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wl-copy"):
        proc = subprocess.Popen(
            ["wl-copy", "--type", "text/plain;charset=utf-8"],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            assert proc.stdin is not None
            proc.stdin.write(raw)
            proc.stdin.close()
            proc.wait(timeout=1.5)
            return proc.returncode == 0
        except subprocess.TimeoutExpired:
            # wl-copy keeps serving if --foreground; normal wl-copy forks immediately.
            return True
        except Exception:
            return False
    if os.environ.get("DISPLAY") and shutil.which("xclip"):
        proc = subprocess.Popen(
            ["xclip", "-selection", "clipboard", "-in"],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            assert proc.stdin is not None
            proc.stdin.write(raw)
            proc.stdin.close()
            proc.wait(timeout=1.5)
            return proc.returncode == 0
        except subprocess.TimeoutExpired:
            return True
        except Exception:
            return False
    return False


def cmd_clip_set_file(text_file: Path) -> int:
    try:
        raw = text_file.read_bytes()
    finally:
        try:
            text_file.unlink()
        except OSError:
            pass
    ok = _set_clipboard_bytes(raw)
    return _emit({"ok": ok})


def cmd_clip_restore(backup_file: Path) -> int:
    if not backup_file.is_file():
        return _emit({"ok": True, "restored": False})
    try:
        raw = backup_file.read_bytes()
    finally:
        try:
            backup_file.unlink()
        except OSError:
            pass
    ok = _set_clipboard_bytes(raw)
    return _emit({"ok": ok, "restored": ok})


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        return _emit({"ok": False, "error": "missing_command"})
    cmd = argv[1]
    try:
        if cmd == "capture-clipboard" and len(argv) >= 3:
            return cmd_capture_clipboard(Path(argv[2]))
        if cmd == "save-files" and len(argv) >= 4:
            return cmd_save_files(Path(argv[2]), argv[3:])
        if cmd == "store-load" and len(argv) >= 3:
            return cmd_store_load(Path(argv[2]))
        if cmd == "store-save" and len(argv) >= 4:
            return cmd_store_save(Path(argv[2]), Path(argv[3]))
        if cmd == "clip-backup" and len(argv) >= 3:
            return cmd_clip_backup(Path(argv[2]))
        if cmd == "clip-set-file" and len(argv) >= 3:
            return cmd_clip_set_file(Path(argv[2]))
        if cmd == "clip-restore" and len(argv) >= 3:
            return cmd_clip_restore(Path(argv[2]))
        return _emit({"ok": False, "error": f"unknown_command:{cmd}"})
    except Exception as exc:
        return _emit({"ok": False, "error": str(exc)})


if __name__ == "__main__":
    sys.exit(main(sys.argv))
