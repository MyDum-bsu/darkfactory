import { exec, notify } from "herdr";

const REMOTE_HOSTS = {
  "cloud-hub": { ssh: "cloud-hub", home: "__DF_HUB_HOME__", tsIp: "__DF_HUB_TS_IP__", defaultCwd: "__DF_HUB_HOME__/darkfactory-hub" },
  "cloud-bb-hub": { ssh: "cloud-hub", home: "__DF_HUB_HOME__", tsIp: "__DF_HUB_TS_IP__", defaultCwd: "__DF_HUB_HOME__/darkfactory-hub" },
  "cloud-worker": { ssh: "cloud-worker", home: "__DF_WORKER_HOME__", tsIp: "__DF_WORKER_TS_IP__", defaultCwd: "__DF_WORKER_HOME__/projects/darkfactory" },
  "cloud-bb-worker": { ssh: "cloud-worker", home: "__DF_WORKER_HOME__", tsIp: "__DF_WORKER_TS_IP__", defaultCwd: "__DF_WORKER_HOME__/projects/darkfactory" },
  "cloud-brain": { ssh: "cloud-brain", home: "__DF_HUB_HOME__", tsIp: "__DF_BRAIN_TS_IP__", defaultCwd: "__DF_HUB_HOME__" },
};

function cleanRawPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/^file:\/\/localhost/i, "").replace(/^file:\/\//i, "");
  try { s = decodeURIComponent(s); } catch {}
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, "");
  s = s.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, "");
  s = s.replace(/[),.;:]+$/, "");
  return s.trim();
}

function resolveRemotePath(raw, cwd, hostCfg) {
  let p = cleanRawPath(raw);
  if (!p) return "";
  if (p === "~") return hostCfg.home;
  if (p.startsWith("~/")) return `${hostCfg.home}/${p.slice(2)}`;
  if (p.startsWith("/")) return p;
  const base = (cwd && cwd.startsWith("/")) ? cwd.replace(/\/+$/, "") : hostCfg.defaultCwd;
  return `${base}/${p.replace(/^\.\//, "")}`;
}

function rewriteRemoteUrl(url, machine) {
  const m = String(url || "").match(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(\/.*)?$/i);
  if (!m) return url;
  const port = m[1];
  const rest = m[2] || "/";
  if ((machine === "cloud-hub" || machine === "cloud-bb-hub")) {
    if (port === "44125") return `__DF_ATLAS_URL__${rest}`;
    if (port === "38886") return `__DF_HUB_HTTPS_URL__${rest}`;
  }
  if (machine === "cloud-brain" && port === "44110") {
    return `__DF_CONTROL_ROOM_URL__${rest}`;
  }
  const cfg = REMOTE_HOSTS[machine];
  return cfg ? `http://${cfg.tsIp}:${port}${rest}` : url;
}

async function openLocalTarget(target) {
  const r = await exec("sh", ["-c", 'nohup xdg-open "$1" >/dev/null 2>&1 </dev/null &', "_", target], { timeout: 5000 });
  return r.code === 0;
}

const FETCH_AND_OPEN_PY = `
import html, os, re, shutil, subprocess, sys

ssh_host, remote_path = sys.argv[1], sys.argv[2]
cache_root = os.path.join("/tmp/herdr-remote", ssh_host)
rel = remote_path.lstrip("/")
local_path = os.path.join(cache_root, rel)

probe = subprocess.run(
    ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", ssh_host,
     f"if [ -d {remote_path!r} ]; then echo DIR; elif [ -f {remote_path!r} ]; then echo FILE; else echo MISSING; fi"],
    capture_output=True, text=True, timeout=10
)
kind = (probe.stdout or "").strip()
if kind == "MISSING" or probe.returncode != 0:
    print("ERR:not_found:" + remote_path)
    sys.exit(2)

if kind == "DIR":
    os.makedirs(local_path, exist_ok=True)
    # Copy directory contents (up to 30MB per file, excluding .git/node_modules)
    if shutil.which("rsync"):
        subprocess.run(
            ["rsync", "-az", "--max-size=30m", "--exclude=.git", "--exclude=node_modules",
             "-e", "ssh -o BatchMode=yes -o ConnectTimeout=5",
             f"{ssh_host}:{remote_path.rstrip('/')}/", local_path.rstrip("/") + "/"],
            check=True, timeout=22
        )
    else:
        subprocess.run(
            ["scp", "-rq", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
             f"{ssh_host}:{remote_path}", os.path.dirname(local_path)],
            check=True, timeout=22
        )
    open_target = local_path
else:
    os.makedirs(os.path.dirname(local_path), exist_ok=True)
    subprocess.run(
        ["scp", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
         f"{ssh_host}:{remote_path}", local_path],
        check=True, timeout=18
    )
    open_target = local_path
    # If Markdown with embedded images/links (e.g. architecture gallery), fetch linked images & render HTML preview
    if local_path.lower().endswith(".md"):
        try:
            md_text = open(local_path, encoding="utf-8", errors="replace").read()
            img_refs = re.findall(r"!\\[([^\\]]*)\\]\\(([^)]+)\\)", md_text)
            if img_refs:
                base_dir = os.path.dirname(remote_path)
                blocks = [f"<h1>{html.escape(os.path.basename(local_path))}</h1>"]
                fetched = 0
                for alt, ref in img_refs[:16]:
                    rpath = ref.replace("file://", "").strip()
                    if rpath.startswith("~/"):
                        rpath = ("__DF_WORKER_HOME__/" if ssh_host == "cloud-worker" else "__DF_HUB_HOME__/") + rpath[2:]
                    elif not rpath.startswith("/") and not rpath.startswith("http"):
                        rpath = os.path.normpath(os.path.join(base_dir, rpath))
                    if rpath.startswith("/"):
                        limg = os.path.join(cache_root, rpath.lstrip("/"))
                        os.makedirs(os.path.dirname(limg), exist_ok=True)
                        res = subprocess.run(
                            ["scp", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4", f"{ssh_host}:{rpath}", limg],
                            timeout=10
                        )
                        if res.returncode == 0:
                            fetched += 1
                            blocks.append(f"<figure><figcaption>{html.escape(alt or os.path.basename(rpath))}</figcaption><img src='file://{limg}' /></figure>")
                if fetched > 0:
                    html_path = local_path + ".preview.html"
                    doc = (
                        "<!doctype html><html><head><meta charset='utf-8'><title>" + html.escape(os.path.basename(local_path)) + "</title>"
                        "<style>body{background:#111;color:#eee;font:14px/1.5 system-ui,sans-serif;max-width:1280px;margin:24px auto;padding:0 16px}"
                        "figure{background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:12px;margin:18px 0}"
                        "figcaption{color:#e9a23b;margin-bottom:8px;font-weight:600}img{max-width:100%;height:auto;border-radius:6px}</style></head><body>"
                        + "".join(blocks) + "</body></html>"
                    )
                    open(html_path, "w", encoding="utf-8").write(doc)
                    open_target = html_path
        except Exception:
            pass

subprocess.Popen(["xdg-open", open_target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, start_new_session=True)
print("OK:" + open_target)
`;

export async function handleLink(click) {
  const link = click?.link;
  const source = click?.source ?? {};
  const machine = source.machine ?? null;
  if (!link) return "pass";

  if (link.kind === "url") {
    const rawUrl = link.url || link.raw || "";
    const targetUrl = machine ? rewriteRemoteUrl(rawUrl, machine) : rawUrl;
    const ok = await openLocalTarget(targetUrl);
    if (ok) {
      if (targetUrl !== rawUrl) {
        notify({ title: "Opened via Tailnet", body: targetUrl, level: "info", timeout: 2500 });
      }
      return "handled";
    }
    return "pass";
  }

  if (link.kind === "file") {
    const hostCfg = machine ? REMOTE_HOSTS[machine] : null;
    if (!hostCfg) {
      const localPath = link.path || cleanRawPath(link.raw);
      if (localPath) {
        const ok = await openLocalTarget(localPath);
        if (ok) return "handled";
      }
      return "pass";
    }

    const remotePath = resolveRemotePath(link.raw, source.cwd, hostCfg);
    if (!remotePath) return "pass";

    // Live Atlas index on cloud-hub -> open live Tailnet HTTPS server directly!
    if ((machine === "cloud-hub" || machine === "cloud-bb-hub") && /\/atlas-v1-2-1(\/index\.html)?$/.test(remotePath)) {
      await openLocalTarget("__DF_ATLAS_URL__/");
      notify({ title: "Opened Atlas v1.2.1", body: "__DF_ATLAS_URL__/", level: "info", timeout: 2500 });
      return "handled";
    }

    const r = await exec("python3", ["-c", FETCH_AND_OPEN_PY, hostCfg.ssh, remotePath], { timeout: 26000 });
    if (r.code === 0) {
      const base = remotePath.split("/").pop() || remotePath;
      notify({ title: `Opened from ${machine}`, body: base, level: "info", timeout: 2500 });
      return "handled";
    }
    notify({
      title: `Cannot open (${machine})`,
      body: remotePath,
      level: "warning",
      timeout: 3500,
    });
    return "handled";
  }

  return "pass";
}
