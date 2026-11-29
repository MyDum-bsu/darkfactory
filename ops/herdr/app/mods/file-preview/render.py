#!/usr/bin/env python3
import hashlib, json, os, re, shlex, shutil, stat, struct, subprocess, sys, tempfile
from pathlib import Path

src_path = sys.argv[1]
ssh_host = sys.argv[2]  # "" for local
mode = sys.argv[3]      # "render", "mtime", or "rotate"
rot_arg = int(sys.argv[4]) % 360 if len(sys.argv) > 4 else 0
known_mtime = int(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5].isdigit() else None

ALLOWED_HOSTS = {"", "cloud-hub", "cloud-worker", "cloud-brain"}
ALLOWED_EXTENSIONS = {".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif"}
CACHE_PREFIX = "file-preview-cache"


def fail(message):
    print(json.dumps({"ok": False, "error": message}))
    sys.exit(0)


if ssh_host not in ALLOWED_HOSTS:
    fail("Unsupported preview host")
if not src_path.startswith("/") or "\0" in src_path or "\n" in src_path or "\r" in src_path:
    fail("Unsupported preview path")
source_ext = os.path.splitext(os.path.basename(src_path))[1].lower()
if source_ext not in ALLOWED_EXTENSIONS:
    fail("Unsupported preview file type")
if mode not in {"render", "mtime", "rotate"}:
    fail("Unsupported preview mode")

os.umask(0o077)
cache_base = Path(__file__).resolve().parents[2] / "file-preview-cache"
try:
    st = cache_base.lstat()
except FileNotFoundError:
    cache_base.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = cache_base.lstat()
if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or (st.st_mode & 0o077):
    fail("Unsafe preview cache directory")


def get_mtime():
    if ssh_host:
        r = subprocess.run(
            [
                "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", ssh_host,
                f"stat -c %Y -- {shlex.quote(src_path)} 2>/dev/null || echo MISSING",
            ],
            capture_output=True, text=True, timeout=10,
        )
        out = (r.stdout or "").strip()
        if r.returncode != 0 or out == "MISSING" or not out.isdigit():
            return None
        return int(out)
    p = Path(src_path)
    return int(p.stat().st_mtime) if p.is_file() else None


def img_dims(fp):
    try:
        with open(fp, "rb") as f:
            head = f.read(64)
            if head[:8] == b"\x89PNG\r\n\x1a\n":
                w, h = struct.unpack(">II", head[16:24])
                return w, h
            if head[:6] in (b"GIF87a", b"GIF89a"):
                w, h = struct.unpack("<HH", head[6:10])
                return w, h
            if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                chunk = head[12:16]
                if chunk == b"VP8X" and len(head) >= 30:
                    w = 1 + int.from_bytes(head[24:27], "little")
                    h = 1 + int.from_bytes(head[27:30], "little")
                    return w, h
                if chunk == b"VP8 " and len(head) >= 30:
                    w = struct.unpack("<H", head[26:28])[0] & 0x3FFF
                    h = struct.unpack("<H", head[28:30])[0] & 0x3FFF
                    return w, h
                if chunk == b"VP8L" and len(head) >= 25:
                    b0, b1, b2, b3 = head[21:25]
                    w = 1 + (((b1 & 0x3F) << 8) | b0)
                    h = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6))
                    return w, h
            if head[:2] == b"\xff\xd8":
                f.seek(2)
                while True:
                    b = f.read(1)
                    if not b:
                        break
                    while b == b"\xff":
                        b = f.read(1)
                    if not b:
                        break
                    marker = b[0]
                    if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                        f.read(3)
                        h, w = struct.unpack(">HH", f.read(4))
                        return w, h
                    ln_bytes = f.read(2)
                    if len(ln_bytes) < 2:
                        break
                    ln = struct.unpack(">H", ln_bytes)[0]
                    f.seek(ln - 2, 1)
    except Exception:
        pass
    return 1200, 1600


def make_dark_invert(src_img_path, dst_img_path):
    """Exact Evince-style RGB inversion (255 - RGB): crisp text, zero anti-aliasing halos."""
    try:
        from PIL import Image, ImageOps
        im = Image.open(src_img_path).convert("RGB")
        ImageOps.invert(im).save(dst_img_path, format="PNG", compress_level=1)
        return True
    except Exception:
        return False


def apply_rotation_to_result(result, final_dir, cache_key, deg):
    deg = deg % 360
    if deg == 0:
        return result
    from PIL import Image
    # Pillow ROTATE_270 is 90 deg CW; ROTATE_90 is 90 deg CCW (= 270 deg CW)
    tmap = {90: Image.ROTATE_270, 180: Image.ROTATE_180, 270: Image.ROTATE_90}
    op = tmap.get(deg)
    if op is None:
        return result

    rot_pages = []
    for pg in result["pages"]:
        src_rel = pg["relPath"].replace(CACHE_PREFIX + "/", "", 1)
        inv_rel = pg.get("invRelPath", pg["relPath"]).replace(CACHE_PREFIX + "/", "", 1)
        src_fp = cache_base / src_rel
        inv_fp = cache_base / inv_rel

        stem = src_fp.stem
        r_name = f"{stem}-r{deg}.png"
        ri_name = f"{stem}-r{deg}-inv.png"
        r_fp = final_dir / r_name
        ri_fp = final_dir / ri_name

        if not r_fp.is_file() and src_fp.is_file():
            with Image.open(src_fp) as im:
                im.transpose(op).save(r_fp, format="PNG", compress_level=1)
        if not ri_fp.is_file() and inv_fp.is_file():
            with Image.open(inv_fp) as im:
                im.transpose(op).save(ri_fp, format="PNG", compress_level=1)

        w, h = img_dims(r_fp) if r_fp.is_file() else (pg["h"], pg["w"]) if deg in (90, 270) else (pg["w"], pg["h"])
        rot_pages.append({
            "relPath": f"{CACHE_PREFIX}/{cache_key}/{r_name}" if r_fp.is_file() else pg["relPath"],
            "invRelPath": f"{CACHE_PREFIX}/{cache_key}/{ri_name}" if ri_fp.is_file() else pg.get("invRelPath", pg["relPath"]),
            "w": w,
            "h": h,
            "pageNum": pg["pageNum"],
        })

    out = dict(result)
    out["pages"] = rot_pages
    out["rotation"] = deg
    return out


mtime = known_mtime if (mode == "rotate" and known_mtime is not None) else get_mtime()
if mtime is None:
    print(json.dumps({"ok": False, "error": "File not found: " + src_path}))
    sys.exit(0)

if mode == "mtime":
    print(json.dumps({"ok": True, "mtime": mtime}))
    sys.exit(0)

tag = hashlib.sha256(f"{ssh_host}:{src_path}".encode()).hexdigest()[:12]
cache_key = f"{tag}-v2-{mtime}"
final_dir = cache_base / cache_key
manifest_path = final_dir / "manifest.json"

# Fast path: reuse already rendered exact (host, path, mtime) cache!
if manifest_path.is_file():
    try:
        cached = json.loads(manifest_path.read_text(encoding="utf-8"))
        if cached.get("ok") and cached.get("pages"):
            first_rel = cached["pages"][0]["relPath"].replace(CACHE_PREFIX + "/", "", 1)
            if (cache_base / first_rel).is_file():
                print(json.dumps(apply_rotation_to_result(cached, final_dir, cache_key, rot_arg)))
                sys.exit(0)
    except Exception:
        pass

# Prune old cache dirs (keep latest 18)
dirs = sorted(
    [d for d in cache_base.iterdir() if d.is_dir() and re.fullmatch(r"[0-9a-f]{12}-v2-\d+", d.name)],
    key=lambda d: d.stat().st_mtime,
    reverse=True,
)
for old in dirs[18:]:
    shutil.rmtree(old, ignore_errors=True)

work_dir = Path(tempfile.mkdtemp(dir=cache_base))

try:
    ext = source_ext
    local_file = work_dir / f"source{ext}"

    if ssh_host:
        command = "cat -- " + shlex.quote(src_path)
        with open(local_file, "wb") as out:
            r = subprocess.run(
                ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", ssh_host, command],
                stdout=out, stderr=subprocess.PIPE, timeout=22,
            )
        if r.returncode != 0 or not local_file.is_file() or local_file.stat().st_size == 0:
            print(json.dumps({"ok": False, "error": (r.stderr.decode("utf-8", "replace") or "remote copy failed").strip()}))
            sys.exit(0)
    else:
        shutil.copy2(src_path, local_file)

    pages = []
    kind = "pdf" if ext == ".pdf" else "image"
    total_pages = 1
    truncated = False

    if kind == "pdf":
        try:
            pi = subprocess.run(["pdfinfo", str(local_file)], capture_output=True, text=True, timeout=5)
            for ln in (pi.stdout or "").splitlines():
                if ln.startswith("Pages:"):
                    total_pages = int(ln.split(":", 1)[1].strip())
                    break
        except Exception:
            pass
        max_pages = 30
        truncated = total_pages > max_pages
        prefix = str(work_dir / "page")
        r = subprocess.run(
            ["pdftoppm", "-png", "-r", "180", "-f", "1", "-l", str(max_pages), str(local_file), prefix],
            capture_output=True, text=True, timeout=25,
        )
        if r.returncode != 0:
            print(json.dumps({"ok": False, "error": (r.stderr or "pdftoppm failed").strip()}))
            sys.exit(0)
        pngs = sorted(work_dir.glob("page-*.png"))
        for idx, png in enumerate(pngs, start=1):
            w, h = img_dims(png)
            inv_name = png.stem + "-inv.png"
            inv_ok = make_dark_invert(png, work_dir / inv_name)
            pages.append({
                "relPath": f"{CACHE_PREFIX}/{cache_key}/{png.name}",
                "invRelPath": f"{CACHE_PREFIX}/{cache_key}/{inv_name}" if inv_ok else f"{CACHE_PREFIX}/{cache_key}/{png.name}",
                "w": w,
                "h": h,
                "pageNum": idx,
            })
        if not pages:
            print(json.dumps({"ok": False, "error": "PDF rendered 0 pages"}))
            sys.exit(0)
        total_pages = max(total_pages, len(pages))
    else:
        w, h = img_dims(local_file)
        inv_name = "image-inv.png"
        inv_ok = make_dark_invert(local_file, work_dir / inv_name)
        pages.append({
            "relPath": f"{CACHE_PREFIX}/{cache_key}/source{ext}",
            "invRelPath": f"{CACHE_PREFIX}/{cache_key}/{inv_name}" if inv_ok else f"{CACHE_PREFIX}/{cache_key}/source{ext}",
            "w": w,
            "h": h,
            "pageNum": 1,
        })

    result = {
        "ok": True,
        "kind": kind,
        "localFile": str(final_dir / f"source{ext}"),
        "mtime": mtime,
        "totalPages": total_pages,
        "truncated": truncated,
        "rotation": 0,
        "pages": pages,
    }
    (work_dir / "manifest.json").write_text(json.dumps(result), encoding="utf-8")

    if final_dir.exists():
        shutil.rmtree(final_dir, ignore_errors=True)
    os.rename(work_dir, final_dir)
    print(json.dumps(apply_rotation_to_result(result, final_dir, cache_key, rot_arg)))
finally:
    if work_dir.exists():
        shutil.rmtree(work_dir, ignore_errors=True)
