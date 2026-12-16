#!/usr/bin/env bash
set -euo pipefail
umask 077

# Pi auto-discovers *.ts under its agent directory's extensions/ on /reload.
# Never modify settings.json or a Codex installation.
if [[ ${1:-} == --help ]]; then
    echo "Usage: install-pi-compaction.sh [PI_AGENT_DIR] (default PI_CODING_AGENT_DIR or ~/.pi/agent)"
    exit 0
fi
if (( $# > 1 )); then
    echo "Usage: install-pi-compaction.sh [PI_AGENT_DIR]" >&2
    exit 2
fi
src_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
agent_dir="${1-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}}"

exec python3 -I - "$src_dir" "$agent_dir" <<'PY'
import hashlib
import os
from pathlib import Path
import secrets
import stat
import sys

NAME = "compaction-guard.ts"
SIGNATURE = b"// Darkfactory Pi compaction guard\n"
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
MAX_BYTES = 256 * 1024


def directory(path, create=False):
    if not path.is_absolute() or ".." in path.parts or len(path.parts) < 2:
        raise SystemExit("Expected a clean absolute directory")
    fd = os.open("/", DIR)
    try:
        for part in path.parts[1:]:
            try:
                child = os.open(part, DIR, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, mode=0o700, dir_fd=fd)
                child = os.open(part, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        if create:
            st = os.fstat(fd)
            if st.st_uid != os.geteuid() or st.st_mode & 0o022:
                raise SystemExit("Untrusted Pi target directory")
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_extension(parent, installed=False):
    fd = os.open(NAME, FILE, dir_fd=parent)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_BYTES:
            raise SystemExit("Expected a bounded regular extension file")
        if installed and (st.st_uid != os.geteuid() or st.st_mode & 0o022 or st.st_nlink != 1):
            raise SystemExit("Untrusted existing Pi extension")
        data = f.read(MAX_BYTES + 1)
        if not data.startswith(SIGNATURE) or len(data) > MAX_BYTES:
            raise SystemExit("Refusing an unknown compaction-guard.ts")
        return data


def install(parent, data):
    try:
        if read_extension(parent, installed=True) == data:
            return
    except FileNotFoundError:
        pass
    tmp = ".compaction-guard-" + secrets.token_hex(12)
    fd = os.open(tmp, os.O_WRONLY | os.O_EXCL | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, NAME, src_dir_fd=parent, dst_dir_fd=parent)
        os.fsync(parent)
    finally:
        try:
            os.unlink(tmp, dir_fd=parent)
        except FileNotFoundError:
            pass


source, agent = map(Path, sys.argv[1:])
try:
    src = directory(source)
    try:
        content = read_extension(src)
    finally:
        os.close(src)
    os.close(directory(agent, create=True))
    dest = directory(agent / "extensions", create=True)
    try:
        install(dest, content)
    finally:
        os.close(dest)
except OSError as exc:
    raise SystemExit(f"Pi extension installation failed: {exc.strerror}")
print(f"pi_compaction_installed path={agent / 'extensions' / NAME} sha256={hashlib.sha256(content).hexdigest()}")
PY
