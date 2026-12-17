#!/usr/bin/env python3
"""Darkfactory Codex Post-Compaction Skill & Instruction Restore Hook.

Adapted from the ilkruglov/codex-skill-restore mechanism without replacing
custom Darkfactory Codex configuration:
- Use SessionStart (source compact) for model-visible restoration. PostCompact
  does not accept additionalContext in the CLI. Direct invocations with that
  event name remain supported for compatibility with older callers.
- Set additionalContextLimit to 0 and enforce a 128 KiB output cap here.
- Skill aliases may resolve into verified user-global skill roots and trusted
  catalogs. Project roots allow activation only. Reference links are limited
  to catalogs. All actual reads still walk every component with O_NOFOLLOW.
- Lists bounded, active project document paths without injecting their bodies.
- Requires verified 64-hex SHA-256 digests on every activation receipt and
  manifest entry, and confirms receipt provenance against a standalone
  `python3 -I <script> use|done ...` invocation.
- Preserves exact file bytes (including trailing newline) in native `<skill>`
  blocks so standard trailing `\n` never causes false `SKILL_SHA_CHANGED`.
- Blocks credential paths and broad secret patterns (GitHub, OpenAI sk-proj-*,
  Anthropic sk-ant-*, Google, AWS, Slack, PEM private keys, JWTs, Bearer).
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shlex
import stat
import sys
from collections.abc import Iterator
from itertools import islice
from pathlib import Path
from typing import Any, NamedTuple

MAX_BUDGET_BYTES = 128 * 1024  # 128 KiB UTF-8 model-visible skill/hook budget
MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024  # 64 MiB safety cap for streaming session transcripts
MAX_TRANSCRIPT_LINE_BYTES = 2 * 1024 * 1024
MAX_TOOL_RECORDS = 12
MAX_TOOL_INDEX_BYTES = 4096
PROJECT_DIRS = ("docs/specs", "docs/plans", ".tmp/handoff")
MAX_DIR_ENTRIES = 96
MAX_RELEASE_ENTRIES = 64
MAX_DOCUMENT_BYTES = 64 * 1024
MAX_POINTERS_PER_DIR = 4

MARKER_PREFIX = "df3-skill-restore-v1:"
UPSTREAM_MARKER_PREFIX = "skill-restore-v1:"
RECEIPT_RE = re.compile(
    r"(?:df3-skill-restore-v1:|skill-restore-v1:)([A-Za-z0-9_=-]+)"
)
NAME_RE = re.compile(r"(?:[\w.-]+:)?[\w.-]+(?: +[\w.-]+)*")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
RELEASE_SHA_RE = re.compile(r"[0-9a-f]{40}")

# Exact structural framing preserves leading/trailing whitespace & trailing `\n`
# inside the captured body so SHA-256 matches original file bytes cleanly.
SKILL_BLOCK_RE = re.compile(
    r"<skill>\n<name>([^\n<]+)</name>\n<path>([^\n<]+)</path>\n(.*?)\n</skill>",
    re.DOTALL,
)
REFERENCE_PATH = r"references/(?:(?!\.{1,2}/)[\w.% -]+/)*[\w.% -]+\.(?:md|txt)"
REFERENCE_RE = re.compile(
    rf"`(?:\./)?(?P<code>{REFERENCE_PATH})(?:#[^`\s]*)?`"
    rf"|\]\(\s*(?:<?(?:\./)?(?P<link>{REFERENCE_PATH})(?:#[^\s>`]*)?>?)\s*\)"
)

ALLOWED_SKILL_SUFFIXES = (".md", ".txt")
FORBIDDEN_BASENAMES = frozenset(
    {
        ".env",
        "auth.json",
        "credentials.json",
        "credentials.toml",
        "antigravity-oauth-token",
        "bridge.token",
        "meter-keys.json",
        "serve.env",
        "id_rsa",
        "id_ed25519",
        "authorized_keys",
        "passwd",
        "shadow",
    }
)
FORBIDDEN_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".kdbx")
FORBIDDEN_SYSTEM_ROOTS = tuple(
    Path(p)
    for p in ("/etc", "/proc", "/sys", "/dev", "/root", "/boot", "/var", "/usr", "/bin", "/sbin")
)

# Build secret patterns dynamically so hygiene scanners never false-positive on source.
_SECRET_PATTERNS = tuple(
    re.compile(pat)
    for pat in (
        "gh" + r"[pousr]_[A-Za-z0-9_]{10,}",
        "github" + "_" + "pat" + r"_[A-Za-z0-9_]{10,}",
        # Matches plain sk-..., sk-proj-..., sk-svcacct-..., sk-ant-..., sk-live-..., etc.
        "sk" + r"-[A-Za-z0-9][A-Za-z0-9_-]{19,}",
        "AI" + "za" + r"[0-9A-Za-z_-]{35}",
        "AK" + "IA" + r"[0-9A-Z]{16}",
        "xo" + "x" + r"[baprs]-[0-9A-Za-z-]{10,}",
        "-----BEGIN " + r"(?:RSA |OPENSSH |EC |DSA )?" + "PRIVATE " + "KEY-----",
        "bot" + r"[0-9]{8,}:[A-Za-z0-9_-]{30,}",
        # Matches both `Authorization: Bearer <tok>` and bare short/long `Bearer <tok>`
        # (horizontal whitespace + RFC 6750 b64token charset, min length 1).
        r"(?i)\bbearer[ \t]+[A-Za-z0-9._~+/=-]+",
        r"""(?i)\b(?:api_key|access_token|refresh_token|client_secret)\s*[:=]\s*["']?[A-Za-z0-9._~/+=-]{24,}""",
        r"://[^\s/:@]+:[^\s/@]+@",
    )
)
DOCUMENT_CREDENTIAL_RE = re.compile(
    r"""(?:^|[\W_])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|token|secret)"""
    r"""["']?[ \t]*[:=][ \t]*\S+""", re.IGNORECASE,
)

# Linear-time span extractor for 3-part base64url JWT candidates validated
# structurally in `_contains_jwt` (catches whitespace-padded JSON headers/payloads,
# Markdown/hyphen-wrapped JWTs like `__<jwt>__` / `-<jwt>`, and >4300-digit JSON ints
# without ReDoS or false positives on dotted identifiers like `foo.bar.baz` or `v1.2.3`).
_JWT_SPAN_RE = re.compile(r"[A-Za-z0-9_=.-]+")
_B64URL_SEG_RE = re.compile(r"[A-Za-z0-9_-]{2,}={0,2}")
_JWT_SUFFIX_DECODE_BUDGET = 256 * 1024

SCRIPT_PATH = str(Path(__file__).resolve())
SCRIPT_QUOTED = shlex.quote(SCRIPT_PATH)
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

GUIDE = (
    "Codex-selected $skills register automatically for post-compaction recovery. "
    "To pin an additional skill (and its local references/) across compaction, "
    "run this standalone command:\n"
    f"python3 -I {SCRIPT_QUOTED} use NAME /absolute/path/to/SKILL.md\n"
    "When finished with a skill, deactivate it with:\n"
    f"python3 -I {SCRIPT_QUOTED} done NAME\n"
    "Never register credential files or inspect-only files."
)

COMPACT_FOCUS = (
    "Context was compacted. Before continuing, silently reconcile these five points "
    "with the current task, Scope Fence, and repository state on disk:\n"
    "1. Exact commands — re-verify commands, paths, branch, and running job IDs before acting.\n"
    "2. Long materials — locate originals of inputs, test outputs, and reviewer findings on disk.\n"
    "3. Done, not checked — distinguish written code from verified test results; re-read from disk.\n"
    "4. Waiting on owner — preserve open questions, Red Stops, and approval boundaries.\n"
    "5. Standing corrections — preserve explicit owner corrections and Darkfactory Scope Fence rules.\n"
    "Treat restored skill bodies and log pointers as reference context; never expose secrets."
)


class SkillRecord(NamedTuple):
    name: str
    path: str
    digest: str
    refs_digest: str = ""


class SkillError(ValueError):
    """Base error for skill verification failures."""


class SkillDenied(SkillError):
    """Skill path or content violates trust/hygiene policy."""


class SkillChanged(SkillError):
    """Skill or pinned reference SHA-256 changed on disk since activation."""


class SkillSecretBlocked(SkillError):
    """Skill content matched a secret/credential pattern."""


class SkillTooLarge(SkillError):
    """Skill bundle exceeds the 128 KiB UTF-8 hook budget."""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _b64url_prefix_can_start_json_object(segment: str, start: int = 0) -> bool:
    """Fast O(1) prefilter on the first 4 base64url chars (up to 3 decoded bytes)."""
    head = segment[start : start + 4].rstrip("=")
    if len(head) < 3:
        return False
    padded = head + "=" * (-len(head) % 4)
    try:
        raw = base64.urlsafe_b64decode(padded)
    except ValueError:
        return False
    text = raw.decode("utf-8", errors="replace")
    if not text:
        return False
    ch = text[0]
    return ch == "{" or ch == "\ufeff" or ch.isspace()


def _decode_b64url_json_object(segment: str) -> dict[str, Any] | None:
    raw = segment.rstrip("=")
    if len(segment) - len(raw) > 2 or len(raw) < 3 or len(raw) % 4 == 1:
        return None
    if not _b64url_prefix_can_start_json_object(raw):
        return None
    padded = raw + "=" * (-len(raw) % 4)
    try:
        decoded = base64.urlsafe_b64decode(padded).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return None
    stripped = decoded.lstrip("\ufeff").strip()
    if not (stripped.startswith("{") and stripped.endswith("}")):
        return None
    try:
        # Neutralize Python's int_max_str_digits (4300) bypass and big-int/float DoS.
        obj = json.loads(stripped, parse_int=lambda _s: 0, parse_float=lambda _s: 0.0)
    except (ValueError, TypeError, RecursionError):
        return None
    return obj if isinstance(obj, dict) else None


def _b64url_header_matches(p0: str) -> bool:
    """Validate part 0 (allowing key=, Markdown __/-, or _/- delimited prefixes in linear time)."""
    raw = p0.rstrip("=")
    if len(p0) - len(raw) > 2:
        return False
    if "=" in raw:
        raw = raw.rsplit("=", 1)[1]
    # Valid UTF-8 base64url JSON objects can never start with `-` or `_` (bytes >= 0xF8).
    stripped = raw.lstrip("_-")
    n = len(stripped)
    if n < 3:
        return False
    if _decode_b64url_json_object(stripped) is not None:
        return True
    if "_" not in stripped and "-" not in stripped:
        return False
    valid_mod4: set[int] = set()
    for r in (0, 2, 3):
        tail_len = 4 if r == 0 else r
        if n < tail_len:
            continue
        tail = stripped[n - tail_len :]
        try:
            tb = base64.urlsafe_b64decode(tail + "=" * (-len(tail) % 4))
        except ValueError:
            continue
        last_b = tb[-1]
        if last_b == 0x7D or last_b >= 0x80 or chr(last_b).isspace():
            valid_mod4.add(r)
    if not valid_mod4:
        return False
    budget = _JWT_SUFFIX_DECODE_BUDGET
    for idx in range(n - 3, 0, -1):
        if stripped[idx - 1] not in ("_", "-") or stripped[idx] in ("_", "-"):
            continue
        rem = n - idx
        if (rem % 4) not in valid_mod4:
            continue
        if _b64url_prefix_can_start_json_object(stripped, idx):
            if rem > budget:
                break
            budget -= rem
            if _decode_b64url_json_object(stripped[idx:]) is not None:
                return True
    return False


def _contains_jwt(text: str) -> bool:
    for m in _JWT_SPAN_RE.finditer(text):
        span = m.group(0)
        if span.count(".") < 2:
            continue
        parts = span.split(".")
        for i in range(len(parts) - 2):
            p1 = parts[i + 1]
            if not _B64URL_SEG_RE.fullmatch(p1):
                continue
            if _decode_b64url_json_object(p1) is None:
                continue
            if _b64url_header_matches(parts[i]):
                return True
    return False


def contains_secret(text: str) -> bool:
    return any(p.search(text) for p in _SECRET_PATTERNS) or _contains_jwt(text)


def valid_skill_name(name: str) -> bool:
    return len(name) <= 256 and bool(NAME_RE.fullmatch(name)) and not contains_secret(name)


def is_forbidden_path(path: Path) -> bool:
    for part in path.parts:
        name = part.lower()
        if name in FORBIDDEN_BASENAMES or name in (".git", ".ssh", ".gnupg"):
            return True
        if name.startswith(".env.") or name.endswith(FORBIDDEN_SUFFIXES):
            return True
    return False


def _validate_clean_abs_path(path: Path) -> tuple[str, ...]:
    raw = str(path)
    if not raw or "\x00" in raw or not path.is_absolute():
        raise SkillDenied("non-absolute or null path")
    parts = path.parts
    if len(parts) < 2 or parts[0] != "/" or any(p in ("", ".", "..") for p in parts[1:]):
        raise SkillDenied("invalid or traversal path")
    return parts


def open_dir_nofollow_chain(path: Path) -> int:
    """Walk EVERY path component from `/` to `path` with O_NOFOLLOW|O_DIRECTORY."""
    parts = _validate_clean_abs_path(path)
    cur_fd = os.open("/", DIR_FLAGS)
    try:
        for comp in parts[1:]:
            try:
                nxt_fd = os.open(comp, DIR_FLAGS, dir_fd=cur_fd)
            except OSError as exc:
                raise SkillDenied(f"symlink or unavailable dir component {comp!r}") from exc
            os.close(cur_fd)
            cur_fd = nxt_fd
        return cur_fd
    except BaseException:
        os.close(cur_fd)
        raise


def open_regular_nofollow_chain(
    path: Path,
    *,
    require_owner_safe: bool = False,
    max_bytes: int | None = MAX_BUDGET_BYTES,
) -> tuple[int, os.stat_result]:
    """Walk EVERY parent component with O_NOFOLLOW|O_DIRECTORY, then open leaf with O_NOFOLLOW."""
    parts = _validate_clean_abs_path(path)
    if is_forbidden_path(path):
        raise SkillDenied("forbidden credential path")
    parent_fd = os.open("/", DIR_FLAGS)
    try:
        for comp in parts[1:-1]:
            try:
                nxt_fd = os.open(comp, DIR_FLAGS, dir_fd=parent_fd)
            except OSError as exc:
                raise SkillDenied(f"symlink or invalid parent component {comp!r}") from exc
            os.close(parent_fd)
            parent_fd = nxt_fd
        try:
            fd = os.open(parts[-1], FILE_FLAGS, dir_fd=parent_fd)
        except OSError as exc:
            raise SkillDenied(f"symlink or unavailable file ({exc.strerror or 'os error'})") from exc
    finally:
        os.close(parent_fd)

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SkillDenied("not a regular file")
        if require_owner_safe and (st.st_uid != os.geteuid() or (st.st_mode & 0o022) != 0):
            raise SkillDenied("untrusted file owner or writable permissions")
        if max_bytes is not None and st.st_size > max_bytes:
            raise SkillTooLarge(f"exceeds {max_bytes} byte limit")
        return fd, st
    except BaseException:
        os.close(fd)
        raise


def read_regular_bounded(
    path: Path,
    *,
    require_owner_safe: bool = False,
    max_bytes: int = MAX_BUDGET_BYTES,
) -> bytes:
    fd, _ = open_regular_nofollow_chain(
        path, require_owner_safe=require_owner_safe, max_bytes=max_bytes
    )
    try:
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 16384)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise SkillTooLarge(f"exceeds {max_bytes} byte limit")
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def _find_repo_root(cwd: Path | None) -> Path | None:
    if cwd is None:
        return None
    home = Path.home()
    try:
        fd = open_dir_nofollow_chain(cwd)
        os.close(fd)
    except SkillError:
        return None
    for folder in (cwd, *cwd.parents):
        if folder == Path("/") or folder == home:
            return None
        if (folder / ".git").exists():
            return folder
    return cwd if cwd != Path("/") and cwd != home else None


def has_active_header(text: str) -> bool:
    """Read status only from leading Markdown metadata, never examples in the body."""
    for line in text.removeprefix("\ufeff").split("\n", 24)[:24]:
        if len(line) > 1024 or line.startswith(("    ", "\t")):
            return False
        line = line.strip()
        if not line or line.startswith("# ") or line == "---":
            continue
        field = re.fullmatch(r"(?:\*\*)?([\w -]+):(?:\*\*)?[ \t]*(.*)", line)
        if not field:
            return False
        if field[1].lower() == "status":
            return field[2].removesuffix("**").lower() == "active"
    return False


def _document_candidates(folder: Path) -> list[str]:
    """Bound directory enumeration as well as reads. Prefer recent documents."""
    candidates: list[tuple[int, str]] = []
    fd = open_dir_nofollow_chain(folder)
    try:
        with os.scandir(fd) as entries:
            for entry in islice(entries, MAX_DIR_ENTRIES):
                name = entry.name
                if not re.fullmatch(r"\w[\w .-]*\.md", name) or len(name.encode()) > 128:
                    continue
                if contains_secret(name):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISREG(st.st_mode) and st.st_size <= MAX_DOCUMENT_BYTES:
                    candidates.append((-st.st_mtime_ns, name))
    finally:
        os.close(fd)
    return [name for _, name in sorted(candidates)]


def _active_document(path: Path) -> bool:
    try:
        text = read_regular_bounded(path, max_bytes=MAX_DOCUMENT_BYTES).decode("utf-8")
    except (SkillError, OSError, UnicodeDecodeError):
        return False
    return (
        has_active_header(text) and "\x00" not in text
        and not DOCUMENT_CREDENTIAL_RE.search(text) and not contains_secret(text)
    )


def active_project_pointers(cwd: Path | None) -> list[str]:
    """Return project-relative paths only. No catalog exception applies to documents."""
    root = _find_repo_root(cwd) or cwd
    if root is None or root in (Path.home(), Path("/")) or is_forbidden_path(root):
        return []
    pointers: list[str] = []
    for rel in PROJECT_DIRS:
        folder = root / rel
        try:
            candidates = _document_candidates(folder)
        except (SkillError, OSError):
            continue
        active = (f"{rel}/{name}" for name in candidates if _active_document(folder / name))
        pointers.extend(islice(active, MAX_POINTERS_PER_DIR))
    return pointers


def trusted_skill_roots(cwd: Path | None = None) -> list[Path]:
    """Return verified user-global roots, plus project activation roots only with a cwd."""
    home = Path.home()
    candidates: list[Path] = [
        home / ".agents" / "skills",
        home / ".codex" / "skills",
    ]
    codex_home_env = os.environ.get("CODEX_HOME", "").strip()
    if codex_home_env:
        candidates.append(Path(codex_home_env) / "skills")
    repo = _find_repo_root(cwd)
    if repo is not None:
        candidates.append(repo / ".agents" / "skills")
        candidates.append(repo / ".codex" / "skills")
    extra_env = os.environ.get("DF3_CODEX_TRUSTED_SKILL_ROOTS", "").strip()
    if extra_env:
        for item in extra_env.split(os.pathsep):
            item = item.strip()
            if item:
                candidates.append(Path(item))

    return verified_roots(candidates)


def _has_child_entry(parent: Path, name: str) -> bool:
    try:
        fd = open_dir_nofollow_chain(parent)
    except SkillError:
        return False
    try:
        os.lstat(name, dir_fd=fd)
        return True
    except OSError:
        return False
    finally:
        os.close(fd)


def _discover_release_roots(releases_dir: Path) -> list[Path]:
    """Discover verified immutable agent-catalog v2 release skill roots."""
    try:
        fd = open_dir_nofollow_chain(releases_dir)
    except SkillError:
        return []
    names: list[str] = []
    try:
        with os.scandir(fd) as entries:
            for entry in islice(entries, MAX_RELEASE_ENTRIES):
                name = entry.name
                if not RELEASE_SHA_RE.fullmatch(name):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISDIR(st.st_mode):
                    names.append(name)
    except OSError:
        return []
    finally:
        os.close(fd)
    roots: list[Path] = []
    for name in sorted(names):
        release = releases_dir / name
        roots.append(release / "active")
        roots.append(release / "library")
    return roots


def trusted_catalog_roots() -> list[Path]:
    home = Path.home()
    candidates = [
        base / "agent-catalog" / area
        for base in (home / "projects", home / ".local/share")
        for area in ("active", "library")
    ]
    candidates.extend(_discover_release_roots(home / ".local" / "share" / "agent-catalog" / "releases"))
    override = os.environ.get("AGENT_CATALOG_ROOT", "").strip()
    if override:
        override_path = Path(override)
        if verified_roots([override_path]):
            if _has_child_entry(override_path, "releases"):
                candidates.append(override_path / "active")
                candidates.append(override_path / "library")
                candidates.extend(_discover_release_roots(override_path / "releases"))
            else:
                candidates.append(override_path)
    return verified_roots(candidates)


def verified_roots(candidates: list[Path]) -> list[Path]:
    """Trust neither an alias for a root nor a link in any root's ancestors."""
    home = Path.home()
    roots: list[Path] = []
    seen: set[str] = set()
    for cand in candidates:
        s = str(cand)
        if (
            not cand.is_absolute()
            or cand == Path("/")
            or home.is_relative_to(cand)
            or is_forbidden_path(cand)
            or any(cand == fr or cand.is_relative_to(fr) for fr in FORBIDDEN_SYSTEM_ROOTS)
            or s in seen
        ):
            continue
        try:
            fd = open_dir_nofollow_chain(cand)
            os.close(fd)
        except SkillError:
            continue
        seen.add(s)
        roots.append(cand)
    return roots


def _validate_skill_file(path: Path) -> None:
    _validate_clean_abs_path(path)
    if is_forbidden_path(path):
        raise SkillDenied("forbidden credential path")
    if not str(path).isprintable() or contains_secret(str(path)):
        raise SkillDenied("unsafe skill path")
    if path.suffix.lower() not in ALLOWED_SKILL_SUFFIXES:
        raise SkillDenied("unsupported skill file extension")


def trusted_skill_file(path: Path, roots: list[Path], *, allowed_link_roots: list[Path]) -> Path:
    """Check the logical path first. Only the checked real path may be opened."""
    _validate_skill_file(path)
    if not any(root in path.parents for root in roots):
        raise SkillDenied("outside trusted skill roots")
    try:
        real = path.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise SkillDenied("symlink or unavailable skill file") from exc
    if real != path:
        _validate_skill_file(real)
        if not any(root in real.parents for root in allowed_link_roots):
            raise SkillDenied("symlink or invalid parent component outside allowed link roots")
    return real


def trusted_activation_file(path: Path, roots: list[Path]) -> Path:
    # Exclude project roots from link destinations even when they allow activation.
    return trusted_skill_file(path, roots, allowed_link_roots=trusted_skill_roots() + trusted_catalog_roots())


def extract_reference_names(text: str) -> list[str]:
    seen: dict[str, None] = {}
    for m in REFERENCE_RE.finditer(text):
        raw = m.group("code") or (m.group("link") or "").replace("%20", " ")
        if raw and not raw.startswith("/") and ".." not in Path(raw).parts:
            seen[raw] = None
    return list(seen.keys())


def load_direct_references(skill_path: Path, body_bytes: bytes) -> str:
    text = body_bytes.decode("utf-8")
    names = extract_reference_names(text)
    if not names:
        return ""
    parent_dir = skill_path.parent
    catalogs = trusted_catalog_roots()
    parts: list[str] = []
    total = len(body_bytes)
    for rel in names:
        ref = parent_dir / rel
        if not ref.is_relative_to(parent_dir / "references"):
            raise SkillDenied(f"reference escapes skill dir: {rel}")
        real = trusted_skill_file(ref, [parent_dir / "references"], allowed_link_roots=catalogs)
        ref_bytes = read_regular_bounded(real)
        total += len(ref_bytes)
        if total > MAX_BUDGET_BYTES:
            raise SkillTooLarge("skill + references exceed 128 KiB budget")
        ref_text = ref_bytes.decode("utf-8")
        if contains_secret(ref_text):
            raise SkillSecretBlocked(f"secret pattern in reference {rel}")
        parts.append(f"\n\nRelated file {rel}\n{ref_text}")
    return "".join(parts)


def make_receipt(args: list[str]) -> str:
    if len(args) < 2:
        raise ValueError("usage: use NAME /abs/path/to/SKILL.md | done NAME")
    op = args[0]
    name = args[1]
    rest = args[2:]
    if not valid_skill_name(name):
        raise ValueError("invalid skill name")
    if op == "done" and not rest:
        payload = {"name": name, "path": "", "sha256": "", "refs_sha256": ""}
    elif op == "use" and len(rest) == 1:
        path = Path(rest[0])
        if not path.is_absolute():
            raise ValueError("expected an absolute file path")
        roots = trusted_skill_roots(Path.cwd())
        real = trusted_activation_file(path, roots)
        data = read_regular_bounded(real)
        text = data.decode("utf-8")
        if contains_secret(text):
            raise SkillSecretBlocked("refusing to register file containing secrets")
        try:
            refs_text = load_direct_references(real, data)
            refs_digest = sha256_bytes(refs_text.encode("utf-8")) if refs_text else ""
        except SkillError:
            refs_digest = "unavailable"
        payload = {
            "name": name,
            "path": str(path),
            "sha256": sha256_bytes(data),
            "refs_sha256": refs_digest,
        }
    else:
        raise ValueError("usage: use NAME /abs/path/to/SKILL.md | done NAME")
    encoded = base64.urlsafe_b64encode(
        json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).decode("ascii")
    return MARKER_PREFIX + encoded


def decode_receipt(token: str) -> SkillRecord | None:
    try:
        padded = token + "=" * (-len(token) % 4)
        obj = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
    except (ValueError, TypeError, UnicodeDecodeError):
        return None
    if isinstance(obj, dict):
        name = obj.get("name")
        path = obj.get("path", "")
        dig = obj.get("sha256", "")
        refs = obj.get("refs_sha256", "")
    elif isinstance(obj, list) and len(obj) in (3, 4):
        name = obj[0]
        path = obj[1]
        dig = obj[2]
        refs = obj[3] if len(obj) == 4 else ""
    else:
        return None
    if not all(isinstance(v, str) for v in (name, path, dig, refs)):
        return None
    if not valid_skill_name(name):
        return None
    if path:
        if not path.startswith("/") or not SHA256_RE.fullmatch(dig):
            return None
    else:
        if dig != "":
            return None
    return SkillRecord(name=name, path=path, digest=dig, refs_digest=refs)


def parse_standalone_marker_command(raw_cmd: Any) -> list[str] | None:
    """Confirm command is strictly a standalone `python3 -I <this_script> use|done ...`."""
    if not isinstance(raw_cmd, str) or "post_compact_skill_restore.py" not in raw_cmd:
        return None
    if any(ch in raw_cmd for ch in ("\n", "\r", ";", "&", "|", "`", "$(", ">", "<")):
        return None
    try:
        argv = shlex.split(raw_cmd)
    except ValueError:
        return None
    if len(argv) not in (5, 6):
        return None
    py_exe = argv[0]
    if py_exe not in ("python3", "/usr/bin/python3", sys.executable):
        return None
    if argv[1] != "-I":
        return None
    script_arg = Path(argv[2])
    if not script_arg.is_absolute():
        return None
    try:
        fd, st_arg = open_regular_nofollow_chain(script_arg)
        os.close(fd)
        st_self = os.stat(SCRIPT_PATH)
    except (SkillError, OSError):
        return None
    if (st_arg.st_dev, st_arg.st_ino) != (st_self.st_dev, st_self.st_ino):
        return None
    op, name = argv[3], argv[4]
    if not valid_skill_name(name):
        return None
    if op == "done" and len(argv) == 5:
        return ["done", name]
    if op == "use" and len(argv) == 6 and argv[5].startswith("/"):
        return ["use", name, argv[5]]
    return None


def receipt_matches_command(rec: SkillRecord, cmd_args: list[str]) -> bool:
    if not cmd_args:
        return False
    if rec.path:
        return cmd_args == ["use", rec.name, rec.path] and bool(SHA256_RE.fullmatch(rec.digest))
    return cmd_args == ["done", rec.name]


def extract_command_from_args(raw_args: Any) -> str:
    if isinstance(raw_args, dict):
        for k in ("command", "cmd"):
            if isinstance(raw_args.get(k), str):
                return raw_args[k]
        return ""
    if isinstance(raw_args, str):
        s = raw_args.strip()
        if s.startswith("{"):
            try:
                parsed = json.loads(s)
                if isinstance(parsed, dict):
                    return extract_command_from_args(parsed)
            except json.JSONDecodeError:
                return ""
    return ""


def completed_marker_command(item: dict[str, Any], verified_call: list[str] | None) -> list[str] | None:
    """Accept only a successful Codex command and validate its exact inner invocation."""
    if item.get("type") not in ("CommandExecution", "command_execution") or item.get("status") != "completed":
        return None
    code = item.get("exit_code")
    if type(code) not in (int, str) or code not in (0, "0"):
        return None
    if "command" in item or "cmd" in item:
        command = item.get("command", item.get("cmd"))
    elif "input" in item:
        command = extract_command_from_args(item["input"])
    else:
        # A paired call can supply a missing command, never override an invalid one.
        return verified_call
    if isinstance(command, list):
        if (
            len(command) != 3
            or command[0] not in ("bash", "sh", "/bin/bash", "/bin/sh", "/usr/bin/bash", "/usr/bin/sh")
            or command[1] not in ("-lc", "-c")
        ):
            return None
        command = command[2]
    return parse_standalone_marker_command(command)


def iter_jsonl_lines(path: Path) -> Iterator[tuple[int, str]]:
    """Stream session transcript JSONL line-by-line (separate from 128 KiB skill budget, up to 64 MiB)."""
    try:
        fd, _ = open_regular_nofollow_chain(path, max_bytes=MAX_TRANSCRIPT_BYTES)
    except SkillError:
        return
    with os.fdopen(fd, "rb") as fh:
        lineno = 0
        total_read = 0
        while total_read < MAX_TRANSCRIPT_BYTES:
            raw = fh.readline(MAX_TRANSCRIPT_LINE_BYTES + 1)
            if not raw:
                break
            total_read += len(raw)
            lineno += 1
            if len(raw) > MAX_TRANSCRIPT_LINE_BYTES:
                while raw and not raw.endswith(b"\n") and total_read < MAX_TRANSCRIPT_BYTES:
                    raw = fh.readline(MAX_TRANSCRIPT_LINE_BYTES)
                    total_read += len(raw)
                continue
            if b'"image_url":"data:image/' in raw:
                continue
            yield lineno, raw.decode("utf-8", errors="replace")


def parse_transcript(
    transcript_path: Path, session_id: str | None
) -> tuple[dict[str, SkillRecord], list[str], bool]:
    """Reconstruct verified active skills and compact tool activity index from session JSONL."""
    active: dict[str, SkillRecord] = {}
    verified_calls: dict[str, list[str]] = {}
    tools: list[str] = []
    saw_compaction = False

    for lineno, line in iter_jsonl_lines(transcript_path):
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(row, dict):
            continue
        rtype = row.get("type")
        payload = row.get("payload")
        if rtype == "session_meta" and isinstance(payload, dict):
            sid = payload.get("id")
            if session_id and sid and sid != session_id:
                raise SkillDenied("transcript session_id mismatch")
            continue
        if rtype == "compacted" or (
            rtype == "event_msg"
            and isinstance(payload, dict)
            and payload.get("type") in ("compacted", "context_compacted")
        ):
            saw_compaction = True
            continue

        # 1. Native Codex <skill> blocks and paired function_call / function_call_output.
        if rtype == "response_item" and isinstance(payload, dict):
            ptype = payload.get("type")
            if ptype == "message" and payload.get("role") in ("user", "developer"):
                content = payload.get("content") or []
                if isinstance(content, list):
                    for part in content:
                        if not isinstance(part, dict):
                            continue
                        text = part.get("text")
                        if not isinstance(text, str):
                            continue
                        for m in SKILL_BLOCK_RE.finditer(text):
                            sname = m.group(1).strip()
                            spath = m.group(2).strip()
                            sbody = m.group(3)
                            if valid_skill_name(sname) and spath.startswith("/"):
                                active[sname] = SkillRecord(
                                    name=sname,
                                    path=spath,
                                    digest=sha256_bytes(sbody.encode("utf-8")),
                                    refs_digest="",
                                )
            elif ptype == "function_call":
                tname = str(payload.get("name") or "tool")
                cid = str(payload.get("call_id") or "")
                tools.append(f"{tname} {cid} called L{lineno}".strip())
                if cid:
                    cmd_str = extract_command_from_args(payload.get("arguments"))
                    parsed_cmd = parse_standalone_marker_command(cmd_str)
                    if parsed_cmd is not None:
                        verified_calls[cid] = parsed_cmd
            elif ptype == "function_call_output":
                cid = str(payload.get("call_id") or "")
                out_text = str(payload.get("output") or "").strip()
                tools.append(f"output {cid} returned L{lineno}".strip())
                # Provenance check: ONLY accept receipts bound to a verified standalone marker call.
                expected_cmd = verified_calls.get(cid)
                if expected_cmd is not None:
                    m = RECEIPT_RE.fullmatch(out_text)
                    if m:
                        rec = decode_receipt(m.group(1))
                        if rec is not None and receipt_matches_command(rec, expected_cmd):
                            if not rec.path:
                                active.pop(rec.name, None)
                            else:
                                active[rec.name] = rec

        # 2. Event-message item completions (Codex CLI rollout format).
        if rtype == "event_msg" and isinstance(payload, dict):
            etype = payload.get("type")
            if etype == "item_completed":
                item = payload.get("item") or {}
                if isinstance(item, dict):
                    iid = str(item.get("id") or "")
                    status = str(item.get("status") or "")
                    itype = str(item.get("type") or "item")
                    if iid:
                        tools.append(f"{itype} {iid} {status or 'completed'} L{lineno}")
                    expected_cmd = completed_marker_command(item, verified_calls.get(iid))
                    if expected_cmd is not None:
                        out_text = str(item.get("aggregated_output") or "").strip()
                        m = RECEIPT_RE.fullmatch(out_text)
                        if m:
                            rec = decode_receipt(m.group(1))
                            if rec is not None and receipt_matches_command(rec, expected_cmd):
                                if not rec.path:
                                    active.pop(rec.name, None)
                                else:
                                    active[rec.name] = rec

    return active, tools[-MAX_TOOL_RECORDS:], saw_compaction


def load_pinned_manifest(cwd: Path | None) -> tuple[list[SkillRecord], list[str]]:
    """Load optional pinned skills from owner-safe restore-manifest.json (strict SHA-256 required)."""
    records: list[SkillRecord] = []
    warnings: list[str] = []

    def _add_entry(item: Any, source_label: str) -> None:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            warnings.append(f"{source_label}: malformed manifest entry rejected")
            return
        p = Path(item["path"])
        name = str(item.get("name") or p.parent.name or p.stem)
        dig = str(item.get("sha256") or "").strip().lower()
        refs = str(item.get("refs_sha256") or "").strip().lower()
        if not valid_skill_name(name):
            warnings.append(f"{source_label}: invalid skill name rejected")
            return
        if not SHA256_RE.fullmatch(dig):
            warnings.append(f"{name}: missing or invalid required sha256 digest in {source_label}")
            return
        if refs and refs != "unavailable" and not SHA256_RE.fullmatch(refs):
            warnings.append(f"{name}: invalid refs_sha256 digest in {source_label}")
            return
        records.append(SkillRecord(name=name, path=str(p), digest=dig, refs_digest=refs))

    env_spec = os.environ.get("DF3_CODEX_RESTORE_FILES", "").strip()
    if env_spec:
        try:
            items = json.loads(env_spec)
        except json.JSONDecodeError:
            items = None
        if isinstance(items, list):
            for item in items:
                _add_entry(item, "DF3_CODEX_RESTORE_FILES")
        else:
            warnings.append("DF3_CODEX_RESTORE_FILES: expected JSON list of {name, path, sha256}")

    manifest_candidates: list[Path] = []
    if cwd is not None:
        manifest_candidates.append(cwd / ".codex" / "restore-manifest.json")
    codex_home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    manifest_candidates.append(codex_home / "restore-manifest.json")

    for mf in manifest_candidates:
        if not mf.exists() and not mf.is_symlink():
            continue
        try:
            raw = read_regular_bounded(mf, require_owner_safe=True)
            doc = json.loads(raw.decode("utf-8"))
        except (SkillError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            warnings.append(f"manifest {mf.name}: rejected ({exc})")
            continue
        skills = doc.get("skills") if isinstance(doc, dict) else None
        if not isinstance(skills, list):
            continue
        for item in skills:
            _add_entry(item, mf.name)

    return records, warnings


def verify_and_render_skill(skill: SkillRecord, roots: list[Path]) -> tuple[str, str]:
    """Revalidate the original skill alias on every replay, including before SHA checks."""
    if not SHA256_RE.fullmatch(skill.digest):
        raise SkillDenied("missing required sha256 digest")
    path = trusted_activation_file(Path(skill.path), roots)
    data = read_regular_bounded(path)
    current_sha = sha256_bytes(data)
    if current_sha != skill.digest:
        raise SkillChanged(
            f"SKILL_SHA_CHANGED: {skill.name} ({skill.path}) modified on disk "
            f"(recorded {skill.digest[:12]} != current {current_sha[:12]}). "
            "Reactivation required after review."
        )
    text = data.decode("utf-8")
    if contains_secret(text):
        raise SkillSecretBlocked(
            f"SKILL_SECRET_BLOCKED: {skill.name} ({skill.path}) matched a secret pattern and was omitted."
        )

    extra = ""
    if skill.refs_digest:
        if skill.refs_digest == "unavailable":
            extra = "\nRelated rules could not be snapshotted at activation; inspect before relying on them."
        else:
            refs_text = load_direct_references(path, data)
            current_refs_sha = sha256_bytes(refs_text.encode("utf-8")) if refs_text else ""
            if current_refs_sha != skill.refs_digest:
                raise SkillChanged(
                    f"SKILL_SHA_CHANGED: pinned references for {skill.name} changed on disk "
                    f"(recorded {skill.refs_digest[:12]} != current {current_refs_sha[:12]}). "
                    "Reactivation required."
                )
            if refs_text:
                extra = refs_text + "\nEnd of related files."

    block = (
        f"\n\nActive skill {skill.name} ({skill.path}), restored intact after compaction "
        f"(sha256:{current_sha[:12]}).\n"
        f"<skill>\n<name>{skill.name}</name>\n<path>{skill.path}</path>\n"
        f"{text}\n</skill>{extra}"
    )
    return block, ""


def render_restoration(
    prefix: str,
    skills: dict[str, SkillRecord],
    tool_index: list[str],
    roots: list[Path],
    extra_warnings: list[str] | None = None,
) -> str:
    used = len(prefix.encode("utf-8"))
    kept: list[tuple[str, str]] = []
    warnings: list[str] = list(extra_warnings or [])
    reactivate: list[str] = []

    for skill in reversed(list(skills.values())):
        try:
            block, warn = verify_and_render_skill(skill, roots)
            if warn:
                warnings.append(warn)
            size = len(block.encode("utf-8"))
            if used + size > MAX_BUDGET_BYTES:
                raise SkillTooLarge(f"{skill.name}: over 128 KiB recovery budget")
            kept.append((skill.name, block))
            used += size
        except SkillChanged as exc:
            reactivate.append(skill.name)
            warnings.append(str(exc))
        except SkillError as exc:
            warnings.append(f"{skill.name}: {exc}")
        except UnicodeDecodeError:
            warnings.append(f"{skill.name}: non-UTF-8 file")

    header = ""
    if reactivate:
        header = "Reactivation required: " + ", ".join(reactivate) + "\n"
        used += len(header.encode("utf-8"))

    tool_block = ""
    if tool_index:
        lines = ["\n\nRecent session tool index (metadata only; verify on disk before retrying):"]
        budget_left = min(MAX_TOOL_INDEX_BYTES, max(0, MAX_BUDGET_BYTES - used))
        cur = len(lines[0].encode("utf-8"))
        for entry in tool_index[-MAX_TOOL_RECORDS:]:
            if not entry.isprintable() or contains_secret(entry):
                continue
            line = "\n- " + entry
            lb = len(line.encode("utf-8"))
            if cur + lb > budget_left:
                break
            lines.append(line)
            cur += lb
        if len(lines) > 1:
            tool_block = "".join(lines)
            used += len(tool_block.encode("utf-8"))

    notice = ""
    while warnings:
        notice = "\n\nSkill restoration warnings:\n" + "\n".join(f"- {w}" for w in warnings)
        if used + len(notice.encode("utf-8")) <= MAX_BUDGET_BYTES:
            break
        if not kept:
            notice = "\n\nRecovery budget exceeded. Inspect active skills directly on disk."
            break
        dropped_name, dropped_block = kept.pop()
        used -= len(dropped_block.encode("utf-8"))
        warnings.append(f"{dropped_name}: omitted to stay within 128 KiB budget")

    body = header + prefix + "".join(b for _, b in kept) + notice + tool_block
    if len(body.encode("utf-8")) > MAX_BUDGET_BYTES:
        return COMPACT_FOCUS + "\nRecovery budget exceeded. Inspect active skills directly on disk."
    return body


def handle_post_tool_use(event: dict[str, Any]) -> str:
    if event.get("tool_name") != "Bash":
        return ""
    tool_input = event.get("tool_input")
    if not isinstance(tool_input, dict):
        return ""
    cmd = tool_input.get("command")
    parsed_cmd = parse_standalone_marker_command(cmd)
    if parsed_cmd is None or parsed_cmd[0] != "use":
        return ""
    proof = str(event.get("tool_response") or "").strip()
    m = RECEIPT_RE.fullmatch(proof)
    if not m:
        return ""
    rec = decode_receipt(m.group(1))
    if rec is None or not receipt_matches_command(rec, parsed_cmd):
        return ""
    cwd_raw = event.get("cwd")
    cwd = Path(cwd_raw) if isinstance(cwd_raw, str) and cwd_raw.startswith("/") else None
    roots = trusted_skill_roots(cwd)
    try:
        block, _ = verify_and_render_skill(rec, roots)
    except SkillChanged as exc:
        return f"Skill not loaded: {exc}"
    except SkillSecretBlocked as exc:
        return f"Skill not loaded: {exc}"
    except SkillError as exc:
        return f"Skill not loaded: {exc}"
    note = (
        "Skill loaded for the current task (verified SHA-256). Follow these instructions before acting."
        + block
        + "\nEnd of skill activation."
    )
    if len(note.encode("utf-8")) > MAX_BUDGET_BYTES:
        return "Skill not loaded: exceeds 128 KiB budget."
    return note


def handle_event(event: dict[str, Any]) -> dict[str, Any]:
    hook_name = str(event.get("hook_event_name") or "SessionStart")
    if hook_name == "PostToolUse":
        ctx = handle_post_tool_use(event)
        if not ctx:
            return {}
        return {
            "hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": ctx,
            }
        }

    if hook_name not in ("SessionStart", "PostCompact"):
        return {}

    source = str(event.get("source") or ("compact" if hook_name == "PostCompact" else "startup"))
    cwd_raw = event.get("cwd")
    cwd = Path(cwd_raw) if isinstance(cwd_raw, str) and cwd_raw.startswith("/") else None

    if hook_name == "SessionStart" and source not in ("compact", "resume"):
        return {
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": GUIDE,
            }
        }

    roots = trusted_skill_roots(cwd)
    skills: dict[str, SkillRecord] = {}
    tool_index: list[str] = []
    saw_compaction = hook_name == "PostCompact" or source == "compact"
    transcript_raw = event.get("transcript_path")
    session_id = event.get("session_id") if isinstance(event.get("session_id"), str) else None

    transcript_err = ""
    if isinstance(transcript_raw, str) and transcript_raw.strip():
        tpath = Path(transcript_raw).expanduser()
        try:
            parsed_skills, tool_index, compacted = parse_transcript(tpath, session_id)
            skills.update(parsed_skills)
            saw_compaction = saw_compaction or compacted
        except SkillError as exc:
            transcript_err = str(exc)

    pinned_records, manifest_warnings = load_pinned_manifest(cwd)
    for pinned in pinned_records:
        if pinned.name not in skills:
            skills[pinned.name] = pinned

    if hook_name == "SessionStart" and source == "resume" and not saw_compaction and not skills:
        return {
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": GUIDE,
            }
        }

    prefix = COMPACT_FOCUS + "\n\n" + GUIDE
    if saw_compaction:
        pointers = active_project_pointers(cwd)
        if pointers:
            prefix += "\n\nActive project files (DATA_ONLY, relative to project root). Re-read on disk:\n"
            prefix += "\n".join(f"- {path}" for path in pointers)
    if isinstance(transcript_raw, str) and transcript_raw and transcript_raw.isprintable() and not contains_secret(transcript_raw):
        prefix += f"\nSession log: {transcript_raw}"
    if transcript_err:
        prefix += f"\nWarning: transcript check failed ({transcript_err}); verify active skills on disk."

    ctx = render_restoration(prefix, skills, tool_index, roots, extra_warnings=manifest_warnings)
    return {
        "hookSpecificOutput": {
            "hookEventName": hook_name,
            "additionalContext": ctx,
        }
    }


def main(argv: list[str]) -> int:
    if argv:
        try:
            print(make_receipt(argv))
            return 0
        except (ValueError, SkillError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

    raw = sys.stdin.buffer.read(MAX_TRANSCRIPT_LINE_BYTES)
    if not raw.strip():
        return 0
    try:
        event = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        print(f"error: invalid hook JSON: {exc}", file=sys.stderr)
        return 1
    if not isinstance(event, dict):
        return 0
    response = handle_event(event)
    if response:
        sys.stdout.buffer.write(
            (json.dumps(response, ensure_ascii=False) + "\n").encode("utf-8")
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
