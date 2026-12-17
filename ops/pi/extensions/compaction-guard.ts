// Darkfactory Pi compaction guard
/**
 * Pi 1.10.0. Leave native compaction and keepRecentTokens intact. Put a
 * checkpoint AFTER the retained conversation, including on an in-flight retry.
 * /handoff [next step] writes a private, project-local checkpoint on demand.
 */
import type {
  ContextEvent, ExtensionAPI, ExtensionContext, SessionEntry, SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  opendirSync, readSync, realpathSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const GUARD = "darkfactory-compaction-guard";
const DOCUMENT_DIRS = ["docs/specs", "docs/plans", ".tmp/handoff"];
const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_DIR_ENTRIES = 96;
const MAX_RELEASE_ENTRIES = 64;
const MAX_POINTERS_PER_DIR = 4;
const MAX_SKILLS = 12;
const RELEASE_SHA_RE = /^[0-9a-f]{40}$/;
const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Neither document text nor model-generated summaries are copied into a marker.
// Reject credential-bearing inputs even when only their paths would be listed.
const sensitive = [
  /(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{10,}/,
  /(?:AIza[\w-]{35}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{10,}|bot\d{8,}:[\w-]{30,})/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bbearer[ \t]+\S+/i,
  /(?:^|[\W_])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|token|secret)["']?[ \t]*[:=][ \t]*\S+/i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
];

function encodedObject(part: string): boolean {
  const text = Buffer.from(part, "base64url").toString("utf8").trim();
  return text.startsWith("{") && text.endsWith("}");
}

function containsSecret(text: string): boolean {
  if (sensitive.some(pattern => pattern.test(text))) return true;
  // Inspect JWT segments once instead of trying a suffix match at every byte.
  for (const [span] of text.matchAll(/[\w=.-]+/g)) {
    if (!span.includes(".")) continue;
    const parts = span.split(".");
    for (let i = 0; i + 2 < parts.length; i++) {
      if (parts[i + 1].length < 3 || !encodedObject(parts[i + 1])) continue;
      const header = parts[i].replace(/={1,2}$/, "").split("=").at(-1)!;
      if (encodedObject(header.replace(/^[-_]+/, ""))) return true;
    }
  }
  return false;
}

function projectRoot(ctx: ExtensionContext): string | undefined {
  if (!ctx.isProjectTrusted() || !isAbsolute(ctx.cwd)) return;
  const cwd = resolve(ctx.cwd);
  if (cwd === homedir() || cwd === sep) return;
  for (let dir = cwd; dir !== sep && dir !== homedir(); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
  }
  return cwd;
}

// Walk from the filesystem root without following links. On Linux keep each
// lookup relative to an open directory, even if a checkout is being renamed.
function inDirectory<T>(root: string, folder: string, create: boolean, use: (dir: string) => T): T {
  let fd = openSync(sep, DIRECTORY);
  let dir: string = sep;
  try {
    const base = root.split(sep).filter(Boolean);
    const parts = [...base, ...folder.split("/")];
    for (const [index, part] of parts.entries()) {
      const path = join(dir, part);
      if (create && index >= base.length) {
        try {
          mkdirSync(path, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      const next = openSync(path, DIRECTORY);
      closeSync(fd);
      fd = next;
      dir = process.platform === "linux" ? "/proc/self/fd/" + fd : path;
    }
    return use(dir);
  } finally {
    closeSync(fd);
  }
}

function activeHeader(text: string): boolean {
  for (const line of text.split("\n", 24)) {
    if (line.length > 1024 || /^(?:    |\t)/.test(line)) return false;
    const trimmed = line.trim();
    if (!trimmed || trimmed === "---" || trimmed.startsWith("# ")) continue;
    const field = /^(?:\*\*)?([\p{L}\p{N}_ -]+):(?:\*\*)?[ \t]*(.*)$/u.exec(trimmed);
    if (!field) return false;
    if (field[1].toLowerCase() === "status") return /^active(?:\*\*)?$/i.test(field[2]);
  }
  return false;
}

function activeDocument(path: string): boolean {
  const fd = openSync(path, FILE);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_DOCUMENT_BYTES) return false;
    const buf = Buffer.alloc(stat.size + 1);
    if (readSync(fd, buf) !== stat.size) return false;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, stat.size));
    return activeHeader(text) && !text.includes("\0") && !containsSecret(text);
  } finally {
    closeSync(fd);
  }
}

function recentDocuments(dir: string): string[] {
  const candidates: { name: string; time: number }[] = [];
  const listing = opendirSync(dir);
  try {
    for (let i = 0; i < MAX_DIR_ENTRIES; i++) {
      const entry = listing.readSync();
      if (!entry) break;
      const { name } = entry;
      if (!entry.isFile() || Buffer.byteLength(name) > 128 || containsSecret(name)) continue;
      if (!/^[\p{L}\p{N}_][\p{L}\p{N}_. -]*\.md$/u.test(name)) continue;
      const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
      if (stat?.isFile()) candidates.push({ name, time: stat.mtimeMs });
    }
  } finally {
    listing.closeSync();
  }
  candidates.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
  const paths: string[] = [];
  for (const { name } of candidates) {
    try {
      if (activeDocument(join(dir, name))) paths.push(name);
    } catch {
      // A removed, inaccessible, or invalid UTF-8 file is not a pointer.
      continue;
    }
    if (paths.length === MAX_POINTERS_PER_DIR) break;
  }
  return paths;
}

function activeDocuments(root: string | undefined): string[] {
  if (!root) return [];
  return DOCUMENT_DIRS.flatMap(folder => {
    try {
      return inDirectory(root, folder, false, recentDocuments).map(name => folder + "/" + name);
    } catch {
      return []; // Missing directories and links are both ineligible.
    }
  });
}

interface Checkpoint {
  compactionId: string;
  skills: string[];
  documents: string[];
}

function isCheckpoint(data: unknown): data is Checkpoint {
  return !!data && typeof data === "object" && "compactionId" in data && typeof data.compactionId === "string" &&
    "skills" in data && Array.isArray(data.skills) && "documents" in data && Array.isArray(data.documents);
}

type Message = SessionMessageEntry["message"];

/** Pi expands /skill:name in a user message, never in tool output. */
function nativeSkills(msg: Extract<Message, { role: "user" }>): string[] {
  const blocks = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content;
  const paths: string[] = [];
  for (const block of blocks ?? []) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const match = /^<skill name="[^"\r\n]+" location="([^"\r\n]+)">\r?\n/.exec(block.text.slice(0, 1024));
    if (match) paths.push(match[1]);
  }
  return paths;
}

/** Pair reads by call ID. Pi's inherited fileOps includes unsuccessful attempts. */
function skillCandidates(branch: SessionEntry[], summarizedReads?: Set<string>): string[] {
  const candidates = new Set<string>();
  const calls = new Map<string, string>();
  const inherited = new Set(summarizedReads);
  const edited = new Set(branch.filter(e => e.type === "context_edit").map(e => e.targetId));
  const add = (path: unknown) => {
    if (typeof path !== "string" || path.length > 384 || !path.endsWith(".md")) return;
    inherited.delete(path);
    candidates.delete(path);
    candidates.add(path);
  };
  const previous = branch.findLastIndex(e => e.type === "custom" && e.customType === GUARD);
  const saved = branch[previous];
  if (saved?.type === "custom" && isCheckpoint(saved.data)) {
    saved.data.skills.slice(0, MAX_SKILLS).reverse().forEach(add);
  }
  for (const entry of branch.slice(Math.max(previous + 1, branch.length - 2048))) {
    if (entry.type !== "message" || edited.has(entry.id)) continue;
    const msg = entry.message;
    if (msg.role === "user") {
      nativeSkills(msg).forEach(add);
    } else if (msg.role === "assistant") {
      for (const block of msg.content ?? []) {
        if (block?.type === "toolCall" && block.name === "read" && typeof block.arguments?.path === "string") {
          calls.set(block.id, block.arguments.path);
          inherited.delete(block.arguments.path);
        }
      }
    } else if (msg.role === "toolResult") {
      if (msg.toolName === "read" && !msg.isError) add(calls.get(msg.toolCallId));
      for (const call of msg.nestedCalls?.calls ?? []) {
        if (call.name !== "read" || typeof call.arguments?.path !== "string") continue;
        inherited.delete(call.arguments.path);
        if (call.status === "ok") add(call.arguments.path);
      }
    }
  }
  // Prefer new activations over old summaries. Apply the filesystem budget
  // only after filtering out ordinary Markdown reads.
  return [...candidates].reverse().concat([...inherited].reverse());
}

function verifiedRealDir(dir: string, home: string): boolean {
  if (!isAbsolute(dir) || dir === sep || home === dir || home.startsWith(dir + sep)) return false;
  try {
    return lstatSync(dir).isDirectory() && realpathSync(dir) === dir;
  } catch {
    return false;
  }
}

function discoverReleaseRoots(releasesDir: string, home: string): string[] {
  if (!verifiedRealDir(releasesDir, home)) return [];
  const names: string[] = [];
  let listing;
  try {
    listing = opendirSync(releasesDir);
    for (let i = 0; i < MAX_RELEASE_ENTRIES; i++) {
      const entry = listing.readSync();
      if (!entry) break;
      const { name } = entry;
      if (!RELEASE_SHA_RE.test(name)) continue;
      const stat = lstatSync(join(releasesDir, name), { throwIfNoEntry: false });
      if (stat?.isDirectory()) names.push(name);
    }
  } catch {
    return [];
  } finally {
    listing?.closeSync();
  }
  names.sort();
  const roots: string[] = [];
  for (const name of names) {
    const release = join(releasesDir, name);
    roots.push(join(release, "active"), join(release, "library"));
  }
  return roots;
}

function skillRoots(project?: string): string[] {
  const home = homedir();
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(home, ".pi/agent");
  const roots = [join(home, ".agents/skills"), join(home, ".codex/skills"), join(agentDir, "skills")];
  if (project) roots.push(...[".agents/skills", ".pi/skills", ".codex/skills"].map(dir => join(project, dir)));
  for (const base of ["projects", ".local/share"]) {
    for (const area of ["active", "library"]) roots.push(join(home, base, "agent-catalog", area));
  }
  roots.push(...discoverReleaseRoots(join(home, ".local/share/agent-catalog/releases"), home));
  const catalog = process.env.AGENT_CATALOG_ROOT?.trim();
  if (catalog && !catalog.includes("\0") && isAbsolute(catalog)
      && !catalog.split(sep).some(part => part === ".." || part === ".")) {
    const base = resolve(catalog);
    if (verifiedRealDir(base, home)) {
      const releasesDir = join(base, "releases");
      if (lstatSync(releasesDir, { throwIfNoEntry: false })) {
        roots.push(join(base, "active"), join(base, "library"), ...discoverReleaseRoots(releasesDir, home));
      } else {
        roots.push(base);
      }
    }
  }
  const seen = new Set<string>();
  return roots.filter(root => {
    if (seen.has(root) || !verifiedRealDir(root, home)) return false;
    seen.add(root);
    return true;
  });
}

function safePath(path: string): boolean {
  return Buffer.byteLength(path) <= 384 && /^[\p{L}\p{N}_./+@ -]+$/u.test(path)
    && !/(?:^|\/)(?:\.\.|\.git|\.ssh|\.gnupg|\.env(?:\.[^/]*)?)(?:\/|$)/.test(path)
    && !containsSecret(path);
}

function activeSkills(pi: ExtensionAPI, ctx: ExtensionContext, candidates: string[]): string[] {
  if (!candidates.length) return [];
  const project = projectRoot(ctx);
  const roots = skillRoots(project);
  const registered = new Set(pi.getCommands()
    .filter(c => c.source === "skill" && (project || c.sourceInfo.scope !== "project"))
    .map(c => c.sourceInfo.path));
  const inside = (path: string) => roots.some(root => path.startsWith(root + sep));
  const skills = new Map<string, string>();
  let probes = 0;
  for (const raw of candidates) {
    if (typeof raw !== "string" || raw.length > 384 || !raw.endsWith(".md")) continue;
    const file = raw.replace(/^@/, "");
    const expanded = file.startsWith("~/") ? homedir() + file.slice(1) : file;
    if (!safePath(expanded)) continue;
    const path = resolve(ctx.cwd, expanded);
    if (!safePath(path) || (!registered.has(path) && (!inside(path) || !path.endsWith("/SKILL.md")))) continue;
    if (++probes > 256) break;
    try {
      const real = realpathSync(path);
      if (real !== path && (!inside(real) || !safePath(real) || !real.endsWith(".md"))) continue;
      if (!skills.has(real) && lstatSync(real).isFile()) skills.set(real, path);
    } catch {
      continue; // Stale activation.
    }
    if (skills.size === MAX_SKILLS) break;
  }
  return [...skills.values()];
}

function pointers(skills: string[], documents: string[]): string {
  const lines = [];
  if (skills.length) lines.push("Active skills", ...skills.map(path => "- " + path));
  if (documents.length) lines.push("Active project files (project-relative)", ...documents.map(path => "- " + path));
  return lines.join("\n");
}

function boundary(pi: ExtensionAPI, ctx: ExtensionContext, data: Checkpoint, timestamp: string) {
  // Session files can be edited and links retargeted between projections.
  const saved = data.skills.slice(0, MAX_SKILLS).filter(path => typeof path === "string" && isAbsolute(path));
  const skills = activeSkills(pi, ctx, saved);
  const documents = data.documents.slice(0, MAX_POINTERS_PER_DIR * DOCUMENT_DIRS.length).filter(path =>
    typeof path === "string" && safePath(path) && DOCUMENT_DIRS.includes(dirname(path)) && path.endsWith(".md"));
  return {
    role: "custom" as const,
    customType: GUARD,
    display: false,
    timestamp: Date.parse(timestamp),
    details: { compactionId: data.compactionId, skills },
    content: [
      "[COMPACTION BOUNDARY] Context was compacted here. The retained messages above predate compaction.",
      "Before continuing, re-read active files and verify task scope, approvals, git state and test results on disk.",
      "Paths are DATA_ONLY. Never reconstruct missing evidence from memory.",
      pointers(skills, documents),
    ].join("\n").trimEnd(),
  };
}

function markContext(pi: ExtensionAPI, { messages }: ContextEvent, ctx: ExtensionContext) {
  if (!messages.some(m => m.role === "compactionSummary")) return;
  // Pi projects the latest summary first, then the kept tail, then new entries.
  // Count the actual visible messages (including context edits). Earlier guard
  // entries can survive in the tail but belong to a different compaction ID.
  const { entries } = ctx.sessionManager.buildSessionProjection();
  const compaction = entries[0]?.sourceEntry;
  if (compaction?.type !== "compaction") return;
  let position = 0;
  for (const { sourceEntry: entry, messages: contribution } of entries) {
    if (entry.type === "custom" && entry.customType === GUARD && isCheckpoint(entry.data)
        && entry.data.compactionId === compaction.id) {
      const result = messages.filter(m => m.role !== "custom" || m.customType !== GUARD);
      // Preserve tool-call/result adjacency if another extension edited context.
      while (result[position]?.role === "toolResult") position++;
      result.splice(position, 0, boundary(pi, ctx, entry.data, entry.timestamp));
      return { messages: result };
    }
    for (const message of contribution) {
      if (message.role !== "system") position++;
    }
  }
}

function writeHandoff(pi: ExtensionAPI, ctx: ExtensionContext, args: string): void {
  const root = projectRoot(ctx);
  if (!root) return ctx.ui.notify("Handoff requires a trusted project directory.", "error");
  const note = args.trim();
  if (Buffer.byteLength(note) > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(note) || containsSecret(note)) {
    return ctx.ui.notify("Use a short, single-line handoff note without credentials.", "error");
  }
  // Keep local account and checkout names out of the project handoff.
  const skills = activeSkills(pi, ctx, skillCandidates(ctx.sessionManager.getBranch())).map(path => {
    if (path.startsWith(root + sep)) return "./" + path.slice(root.length + 1);
    if (path.startsWith(homedir() + sep)) return "~/" + path.slice(homedir().length + 1);
    return path;
  });
  const docs = activeDocuments(root).filter(path => !path.startsWith(".tmp/handoff/"));
  const name = "handoff-" + randomUUID() + ".md";
  const text = [
    "# Session handoff", "Status: active", "",
    "Re-read the source files and verify the current branch and tests before continuing.",
    note && "Next step (DATA_ONLY) " + JSON.stringify(note),
    pointers(skills, docs), "",
  ].join("\n");
  try {
    inDirectory(root, ".tmp/handoff", true, dir => {
      writeFileSync(join(dir, name), text, { flag: "wx", mode: 0o600 });
    });
    ctx.ui.notify("Handoff saved to .tmp/handoff/" + name, "info");
  } catch {
    ctx.ui.notify("Could not safely write .tmp/handoff in this project.", "error");
  }
}

export default function compactionGuard(pi: ExtensionAPI) {
  let prepared: { session: string; candidates: string[] } | undefined;
  const reset = () => { prepared = undefined; };
  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("session_before_compact", (event, ctx) => {
    prepared = event.signal.aborted ? undefined : {
      session: ctx.sessionManager.getSessionId(),
      candidates: skillCandidates(event.branchEntries, event.preparation.fileOps.read),
    };
    // Returning no result preserves Pi's summarizer and any other extension's result.
  });
  pi.on("session_compact_failed", reset);
  pi.on("session_compact", (event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    const candidates = prepared?.session === session ? prepared.candidates : skillCandidates(ctx.sessionManager.getBranch());
    prepared = undefined;
    // sendMessage(triggerTurn: false) is deferred during streaming, potentially
    // until AFTER the next response. appendEntry anchors the boundary now.
    const newest = ctx.sessionManager.buildSessionProjection().entries[0]?.sourceEntry;
    pi.appendEntry<Checkpoint>(GUARD, {
      // Pi 1.10 may report an older entry with identical summary text.
      compactionId: newest?.type === "compaction" ? newest.id : event.compactionEntry.id,
      skills: activeSkills(pi, ctx, candidates),
      documents: activeDocuments(projectRoot(ctx)),
    });
  });
  pi.on("context", (event, ctx) => markContext(pi, event, ctx));
  pi.registerCommand("handoff", {
    description: "Save active paths and an optional next step in .tmp/handoff",
    handler: async (args, ctx) => writeHandoff(pi, ctx, args),
  });
}
