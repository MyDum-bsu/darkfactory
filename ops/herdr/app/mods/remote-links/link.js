import { exec, notify, panes, run, setShared, shared, spaces, terminals } from "herdr";

const REMOTE_HOSTS = {
  "cloud-hub": { ssh: "cloud-hub", home: "__DF_HUB_HOME__", tsIp: "__DF_HUB_TS_IP__", defaultCwd: "__DF_HUB_HOME__/darkfactory-hub" },
  "cloud-bb-hub": { ssh: "cloud-hub", home: "__DF_HUB_HOME__", tsIp: "__DF_HUB_TS_IP__", defaultCwd: "__DF_HUB_HOME__/darkfactory-hub" },
  "cloud-worker": { ssh: "cloud-worker", home: "__DF_WORKER_HOME__", tsIp: "__DF_WORKER_TS_IP__", defaultCwd: "__DF_WORKER_HOME__/projects/darkfactory" },
  "cloud-bb-worker": { ssh: "cloud-worker", home: "__DF_WORKER_HOME__", tsIp: "__DF_WORKER_TS_IP__", defaultCwd: "__DF_WORKER_HOME__/projects/darkfactory" },
  "cloud-brain": { ssh: "cloud-brain", home: "__DF_HUB_HOME__", tsIp: "__DF_BRAIN_TS_IP__", defaultCwd: "__DF_HUB_HOME__" },
};

const ROOM_BASES = [
  "__DF_CONTROL_ROOM_URL__".replace(/\/+$/, ""),
  "http://localhost:44110",
  "http://127.0.0.1:44110",
];
const ACTIVE_RUN_STATUSES = new Set(["running", "working", "active", "in_progress", "rework"]);
const TERMINAL_ADDRESS_RE = /^(?:[\w.-]+\/)?t[0-9a-z]{1,12}$/;

export function parseTaskLink(input) {
  let kind = null;
  let raw = null;
  if (typeof input === "string") raw = input;
  else if (input && typeof input === "object" && !Array.isArray(input)) {
    kind = input.kind ?? null;
    if (kind === "url") raw = input.url ?? input.raw;
    else if (kind === "file") raw = input.raw ?? input.path;
    else return null;
  }
  if (typeof raw !== "string" || !raw || /[\s\u0000-\u001f\u007f]/.test(raw)) return null;

  const df = /^df:\/\/task\/(\d{1,7})$/.exec(raw);
  if (df) return { taskId: df[1] };
  const base = ROOM_BASES.find(roomBase => raw.startsWith(`${roomBase}/`));
  const room = /^\/(?:api\/(?:attempt-artifacts|inspect)|task)\/(\d{1,7})$/.exec(base ? raw.slice(base.length) : raw);
  if (room) return { taskId: room[1] };
  if (kind === "url") return null;

  const hash = /^#(\d{3,7})$/.exec(raw);
  if (hash) return hash[1].length === 6 ? null : { taskId: hash[1] };
  const path = raw.replace(/^file:\/\/(?:localhost)?(?=\/)/i, "");
  if (!/^[a-zA-Z0-9_./~-]+$/.test(path) || path.startsWith("//")) return null;
  const name = path.split("/").pop();
  const session = /^df-(\d{1,7})-[a-fA-F0-9]{6,12}$/.exec(name);
  if (session) return { taskId: session[1], runtime: name };
  const item = /^(?:checks|field-inputs)-(\d{1,7})-[a-zA-Z0-9_.-]+$/.exec(name) ??
    /^task_(\d{1,7})$/.exec(name);
  return item ? { taskId: item[1] } : null;
}

function malformedTaskClick(link, parsed) {
  const texts = [link.raw, link.kind === "url" ? link.url : link.path]
    .filter(value => typeof value === "string");
  if (link.kind === "url") return !parsed && texts.some(value => /^df:\/\/task(?:\/|$)/i.test(value));
  if (link.kind !== "file") return false;
  return texts.some(value => {
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch {}
    return [value, decoded].some(text => (!parsed && /^df:\/\/task(?:\/|$)/i.test(text)) ||
      (/(?:^|[\\/])(?:df-|checks-|field-inputs-|task_|#)|^\/(?:api\/(?:attempt-artifacts|inspect)|task)\//.test(text) &&
        /[\s\u0000-\u001f\u007f;&|`$<>\\"'(){}\[\]*?!]/.test(text)));
  });
}

function rejectUnsafeTaskLink() {
  notify({
    title: "Ignored unsafe task link",
    body: "The clicked task-like reference is malformed",
    level: "warning",
    timeout: 3500,
  });
  return "handled";
}

function publishInspectTask(taskId) {
  const previous = shared("df.inspectTask");
  const now = Date.now();
  const prior = Number.isSafeInteger(previous?.ts) && previous.ts <= now + 1000 ? previous.ts + 1 : 0;
  const ts = Math.max(now, prior);
  setShared("df.inspectTask", { taskId, ts });
}

function inspectTaskFallback(taskId) {
  publishInspectTask(taskId);
  run("layout.select", { stack: "panel-body", child: "factory-map" });
  run("layout.show", { id: "panel" });
  return "handled";
}

function warnSnapshotOffline() {
  notify({
    title: "Task runtime unavailable",
    body: "Factory snapshot is offline",
    level: "warning",
    timeout: 3500,
  });
}

function repoEvidence(value) {
  if (value == null) return { present: false, valid: false, repoId: null };
  if (typeof value !== "string" || !value.trim()) return { present: true, valid: false, repoId: null };
  return { present: true, valid: true, repoId: value.trim() };
}

function attestedRuntimeTree(snap, taskId, runtime) {
  const matches = snap.activeTrees
    .filter(tree => String(tree?.taskId ?? tree?.task_id ?? "") === taskId);
  if (matches.length !== 1) return null;
  const tree = matches[0];
  if (!ACTIVE_RUN_STATUSES.has(String(tree?.status ?? "").toLowerCase())) return null;
  if (tree?.worker?.threadId !== runtime) return null;
  const slot = tree?.slot && typeof tree.slot === "object" ? tree.slot : {};
  const slotTask = slot.taskId ?? slot.task_id;
  if (slotTask != null && String(slotTask) !== taskId) return null;
  const slotAttempt = slot.attemptId ?? slot.attempt_id;
  const treeAttempt = tree.attemptId ?? tree.attempt_id;
  if (slotAttempt != null && treeAttempt != null && slotAttempt !== treeAttempt) return null;
  const attempt = slotAttempt ?? treeAttempt;
  if (typeof attempt !== "string" || !attempt) return null;
  const slotRepo = repoEvidence(slot.repoId ?? slot.repo_id);
  const treeRepo = repoEvidence(tree.repoId ?? tree.repo_id);
  if ((slotRepo.present && !slotRepo.valid) || (treeRepo.present && !treeRepo.valid)) return null;
  if (slotRepo.repoId && treeRepo.repoId && slotRepo.repoId !== treeRepo.repoId) return null;
  return { slot, attempt, repoId: slotRepo.repoId ?? treeRepo.repoId };
}

function matchingRuntimeTerminal(taskId, runtime, attempt) {
  const matches = terminals().filter(terminal =>
    terminal?.state === "live" &&
    terminal?.name === runtime &&
    terminal?.labels?.["darkfactory.task"] === taskId &&
    terminal?.labels?.["darkfactory.attempt"] === attempt &&
    typeof terminal?.address === "string" &&
    TERMINAL_ADDRESS_RE.test(terminal.address));
  return matches.length === 1 ? matches[0] : null;
}

function spaceAttestsTerminal(slot, terminal, repoId) {
  const spaceId = slot?.herdrSpaceId;
  if (spaceId == null) return true;
  if (typeof spaceId !== "string" || !spaceId) return false;
  const matches = spaces().filter(space =>
    space?.id === spaceId ||
    (!spaceId.includes("/") && space?.machine && space.id === `${space.machine}/${spaceId}`));
  if (matches.length !== 1) return false;
  if (typeof terminal.address !== "string") return false;
  const space = matches[0];
  const slash = terminal.address.indexOf("/");
  const prefix = slash >= 0 ? terminal.address.slice(0, slash) : null;
  if ((space.machine ?? null) !== prefix) return false;
  const spaceRepo = repoEvidence(space.repoId ?? space.repo_id);
  if (spaceRepo.present && (!spaceRepo.valid || spaceRepo.repoId !== repoId)) return false;
  const label = terminal?.labels?.["herdr.space"];
  if (label == null) return true;
  const localSpaceId = space.id.includes("/") ? space.id.split("/").pop() : space.id;
  return label === space.id || label === localSpaceId;
}

async function handleRuntimeTaskLink(taskId, runtime) {
  let snap = null;
  try {
    const response = await fetch("__DF_SNAPSHOT_URL__", { method: "GET", redirect: "error" });
    if (!response?.ok) throw new Error(`HTTP ${response?.status ?? "unavailable"}`);
    snap = await response.json();
  } catch {
    warnSnapshotOffline();
    return "handled";
  }
  if (!snap || typeof snap !== "object" || Array.isArray(snap) || !Array.isArray(snap.activeTrees) ||
      snap.boardStatus?.ok === false) {
    warnSnapshotOffline();
    return "handled";
  }
  const proven = attestedRuntimeTree(snap, taskId, runtime);
  const terminal = proven ? matchingRuntimeTerminal(taskId, runtime, proven.attempt) : null;
  if (!proven || !terminal || !spaceAttestsTerminal(proven.slot, terminal, proven.repoId)) {
    return inspectTaskFallback(taskId);
  }
  publishInspectTask(taskId);
  const address = terminal.address;
  run(panes().some(pane => pane?.terminal === address) ? "pane.focus" : "terminal.keep", { terminal: address });
  return "handled";
}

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


const PREVIEW_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif"]);

function previewExtension(path) {
  const name = String(path ?? "").split("/").pop()?.toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot) : "";
}

function resolvePreviewPath(raw, cwd, hostCfg) {
  let p = cleanRawPath(raw);
  if (!p) return null;
  if (p === "~") return hostCfg?.home ?? null;
  if (p.startsWith("~/")) return hostCfg?.home ? `${hostCfg.home}/${p.slice(2)}` : null;
  if (!p.startsWith("/")) {
    if (!cwd || typeof cwd !== "string" || !cwd.startsWith("/")) return null;
    p = `${cwd.replace(/\/+$/, "")}/${p.replace(/^\.\//, "")}`;
  }
  if (!p.startsWith("/") || p.includes("\0") || p.includes("\n")) return null;
  return p;
}

function evidenceId(value) {
  if (typeof value === "string" && value) return { ok: true, value };
  if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value };
  return { ok: false, value: null };
}

function localPreviewMachine(machine) {
  // Native local clicks may carry an empty machine; nonempty unknown names are remote evidence.
  return machine == null || machine === "local" || machine === "";
}

function exactPreviewSpace(source, machine) {
  const local = localPreviewMachine(machine);
  let candidates = spaces().filter(space => local ? !space?.machine : space?.machine === machine);
  let evidence = 0;
  const tabIn = (space, tabId) => (space?.tabs ?? []).some(tab => tab?.id === tabId);
  const constrainTab = (tabValue) => {
    const id = evidenceId(tabValue);
    if (!id.ok) return false;
    candidates = candidates.filter(space => tabIn(space, id.value));
    return true;
  };
  const uniquePane = (ref, terminalOnly) => {
    const id = evidenceId(ref);
    if (!id.ok) return null;
    const fields = terminalOnly ? ["terminal", "address"] : ["pane", "id", "terminal", "address"];
    const matches = panes().filter(pane => fields.some(field => pane?.[field] === id.value));
    return matches.length === 1 ? matches[0] : null;
  };
  const constrainPane = (paneValue, terminalOnly = false) => {
    let ref = paneValue;
    let objectTab;
    if (paneValue && typeof paneValue === "object") {
      ref = paneValue.pane ?? paneValue.id ?? paneValue.terminal ?? paneValue.address;
      objectTab = paneValue.tab;
    }
    if ((ref === undefined || ref === null) && objectTab !== undefined) return constrainTab(objectTab);
    const pane = uniquePane(ref, terminalOnly);
    if (!pane || pane.tab == null || !constrainTab(pane.tab)) return false;
    return objectTab === undefined || constrainTab(objectTab);
  };

  if (source.space !== undefined) {
    evidence += 1;
    const id = evidenceId(source.space);
    if (!id.ok) return null;
    candidates = candidates.filter(space => space?.id === id.value);
  }
  if (source.tab !== undefined) {
    evidence += 1;
    if (!constrainTab(source.tab)) return null;
  }
  if (source.pane !== undefined) {
    evidence += 1;
    if (!constrainPane(source.pane)) return null;
  }
  if (source.terminal !== undefined) {
    evidence += 1;
    if (!constrainPane(source.terminal, true)) return null;
  }
  if (!evidence || candidates.length !== 1) return null;
  const selected = evidenceId(candidates[0]?.id);
  return selected.ok ? candidates[0] : null;
}

function warnPreviewUnavailable() {
  notify({
    title: "Preview unavailable",
    body: "No unique safe source Space for the clicked file",
    level: "warning",
    timeout: 3500,
  });
  return "handled";
}

function openFilePreview({ remotePath, source, machine, hostCfg }) {
  const local = localPreviewMachine(machine);
  if (!local && !hostCfg) return warnPreviewUnavailable();
  const space = exactPreviewSpace(source, machine);
  if (!space) return warnPreviewUnavailable();
  const label = remotePath.split("/").pop() || remotePath;
  run("tab.new", {
    space: space.id,
    name: label,
    mod: "file-preview",
    props: {
      sourcePath: remotePath,
      machine: hostCfg?.ssh ?? "",
      label,
    },
  });
  return "handled";
}

function resolveClickedPreviewPath(link, cwd, hostCfg) {
  const hasRaw = typeof link?.raw === "string" && link.raw.length > 0;
  const hasPath = typeof link?.path === "string" && link.path.length > 0;
  if (!hasRaw && !hasPath) return null;
  const rawPath = hasRaw ? resolvePreviewPath(link.raw, cwd, hostCfg) : null;
  const nativePath = hasPath ? resolvePreviewPath(link.path, cwd, hostCfg) : null;
  if (!hasRaw) return nativePath;
  if (!hasPath) return rawPath;
  if (rawPath && nativePath) return rawPath === nativePath ? nativePath : null;
  if (rawPath || !nativePath) return null;

  // A terminal may report relative text while the native parser already resolved
  // it from the click's legitimate terminal base. Accept only that exact suffix.
  const rawClean = cleanRawPath(link.raw).replace(/^(?:\.\/)+/, "");
  const nativeClean = cleanRawPath(link.path);
  if (!rawClean || rawClean.startsWith("/") || !nativeClean.startsWith("/")) return null;
  return nativePath.endsWith(`/${rawClean}`) ? nativePath : null;
}

function supportedPreviewReference(link) {
  return [link?.raw, link?.path].some(value =>
    typeof value === "string" && PREVIEW_EXTENSIONS.has(previewExtension(cleanRawPath(value))));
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

  if (link?.kind !== "file" && link?.kind !== "url") return "pass";
  const task = parseTaskLink(link);
  if (malformedTaskClick(link, task)) return rejectUnsafeTaskLink();
  if (task?.runtime) return handleRuntimeTaskLink(task.taskId, task.runtime);
  if (task) return inspectTaskFallback(task.taskId);
  if (link.kind === "file" && typeof link.raw === "string" && /^#[0-9a-fA-F]+$/.test(link.raw)) return "pass";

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
    const hostCfg = typeof machine === "string" && Object.hasOwn(REMOTE_HOSTS, machine) ? REMOTE_HOSTS[machine] : null;
    if (supportedPreviewReference(link)) {
      const previewPath = resolveClickedPreviewPath(link, source.cwd, hostCfg);
      if (!previewPath || !PREVIEW_EXTENSIONS.has(previewExtension(previewPath))) return warnPreviewUnavailable();
      if (!localPreviewMachine(machine) && !hostCfg) return warnPreviewUnavailable();
      return openFilePreview({ remotePath: previewPath, source, machine, hostCfg });
    }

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
