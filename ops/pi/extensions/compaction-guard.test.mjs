import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import guard from "./compaction-guard.ts";

const source = fileURLToPath(new URL("./compaction-guard.ts", import.meta.url));
const installer = join(dirname(source), "install-pi-compaction.sh");
const piPackage = join(homedir(), ".npm-global/lib/node_modules/@earendil-works/pi-coding-agent");
const active = "# Active work\n\nStatus: active\nNEVER_INJECT_THIS_BODY\n";

function file(path, text = active) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-guard-")));
  const root = join(home, "project");
  const agent = join(home, ".pi/agent");
  const env = { HOME: home, PI_CODING_AGENT_DIR: agent, AGENT_CATALOG_ROOT: join(home, "catalog") };
  const original = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key in env) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  file(join(root, ".git"), "gitdir: worktree\n");
  const handlers = new Map();
  const commands = new Map();
  const saved = [], notices = [], branch = [], registered = [];
  const summary = { role: "compactionSummary", summary: "earlier" };
  const projected = [];
  const ctx = {
    cwd: root, isProjectTrusted: () => true,
    ui: { notify: (text, level) => notices.push({ text, level }) },
    sessionManager: {
      getBranch: () => branch,
      buildSessionProjection: () => ({ entries: projected }),
      getSessionId: () => "session-a",
    },
  };
  guard({
    on: (name, fn) => handlers.set(name, fn),
    registerCommand: (name, cmd) => commands.set(name, cmd),
    getCommands: () => registered,
    appendEntry: (customType, data) => {
      const entry = { type: "custom", customType, data, timestamp: new Date().toISOString() };
      saved.push(entry);
      branch.push(entry);
      projected.push({ sourceEntry: entry, messages: [] });
    },
  });
  const emit = (type, payload = {}) => handlers.get(type)({ type, ...payload }, ctx);
  const before = (read = []) => emit("session_before_compact", {
    preparation: { fileOps: { read: new Set(read) }, settings: { keepRecentTokens: 20000 } },
    branchEntries: branch, signal: new AbortController().signal, reason: "threshold", willRetry: false,
  });
  const compact = (id = "compact-1", reason = "threshold", tail = []) => {
    const entry = { type: "compaction", id, firstKeptEntryId: "kept", summary: "PRIVATE SUMMARY" };
    branch.push(entry);
    projected.splice(0, projected.length,
      { sourceEntry: entry, messages: [{ role: "system" }, summary] },
      ...saved.map(sourceEntry => ({ sourceEntry, messages: [] })),
      ...tail.map(message => ({ sourceEntry: { type: "message" }, messages: [message] })));
    emit("session_compact", { compactionEntry: entry, fromExtension: false, reason, willRetry: reason === "overflow" });
    return context([summary, ...tail]).at(-1);
  };
  const context = messages => emit("context", { messages })?.messages ?? messages;
  const handoff = (note = "") => commands.get("handoff").handler(note, ctx);
  return { home, agent, root, branch, ctx, registered, saved, notices, emit, before, compact, context, handoff };
}

function nativeSkill(path) {
  const text = '<skill name="active" location="' + path + '">\nSensitive instructions\n</skill>';
  return { type: "message", message: { role: "user", content: [{ type: "text", text }] } };
}

function readSkill(path, id, isError = false) {
  const call = { type: "toolCall", id, name: "read", arguments: { path } };
  return [
    { type: "message", message: { role: "assistant", content: [call] } },
    { type: "message", message: { role: "toolResult", toolName: "read", toolCallId: id, isError } },
  ];
}

test("successful compaction puts one marker after keepRecentTokens, including the immediate overflow retry", t => {
  const f = fixture(t);
  const kept = [
    { role: "compactionSummary", summary: "earlier" }, { role: "assistant", content: ["tool call"] },
    { role: "toolResult", content: ["last result"] },
  ];
  assert.equal(f.before(), undefined);
  assert.equal(f.saved.length, 0);
  assert.deepEqual(f.context(kept), kept);
  const msg = f.compact("overflow", "overflow", kept.slice(1));
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].type, "custom");
  assert.match(msg.content, /COMPACTION BOUNDARY.*retained/);
  assert.match(msg.content, /verify.*on disk/);
  assert.doesNotMatch(msg.content, /PRIVATE SUMMARY/);
  const retry = f.context(kept);
  assert.deepEqual(retry.slice(0, -1), kept);
  assert.equal(retry.at(-1).role, "custom");
  assert.equal(retry.at(-1).content, msg.content);
  assert.equal(kept.length, 3);
  // Reproject the state-only entry after a response and a session reload.
  f.emit("session_start");
  const nextTurn = [{ role: "assistant", content: ["continued"] }, { role: "user", content: "next" }];
  const persisted = [...kept, msg, ...nextTurn];
  assert.deepEqual(f.context([...kept, ...nextTurn]), persisted);
  assert.deepEqual(f.context(persisted), persisted);
  f.before();
  f.compact("manual", "manual", kept.slice(1));
  const visible = f.context(kept);
  assert.equal(visible.filter(m => m.customType === msg.customType).length, 1);
  assert.equal(visible.at(-1).details.compactionId, "manual");
});

test("failed compaction, session switches and branch navigation do not reuse a stale checkpoint", t => {
  const f = fixture(t);
  const path = file(join(f.agent, "skills/alpha/SKILL.md"));
  f.before([path]);
  f.emit("session_compact_failed", { reason: "threshold", aborted: true });
  assert.equal(f.saved.length, 0);
  assert.deepEqual(f.context([]), []);
  assert.doesNotMatch(f.compact().content, /alpha/);
  f.emit("session_tree");
  assert.deepEqual(f.context([]), []);
  f.before([path]);
  f.ctx.sessionManager.getSessionId = () => "session-b";
  f.emit("session_start");
  assert.doesNotMatch(f.compact("other").content, /alpha/);
});

test("only active paths survive a native skill, successful read, inherited read and another compaction", t => {
  const f = fixture(t);
  const native = file(join(f.root, ".pi/skills/cli/SKILL.md"));
  const read = file(join(f.root, ".agents/skills/local/SKILL.md"));
  const nested = file(join(f.home, ".agents/skills/nested/SKILL.md"));
  const previous = file(join(f.agent, "skills/previous/SKILL.md"));
  const failed = file(join(f.agent, "skills/failed/SKILL.md"));
  const configured = file(join(f.home, "configured/extra.md"));
  f.registered.push({ source: "skill", sourceInfo: { path: configured } });
  f.branch.push(nativeSkill(native), nativeSkill(native), ...readSkill(".agents/skills/local/SKILL.md", "read"),
    ...readSkill(failed, "failed", true), nativeSkill(configured), {
      type: "message", message: { role: "toolResult", nestedCalls: { calls: [
        { name: "read", status: "ok", arguments: { path: nested } },
      ] } },
    });
  f.before([previous, failed]);
  const msg = f.compact();
  assert.deepEqual(new Set(msg.details.skills), new Set([native, read, nested, previous, configured]));
  assert.equal(msg.content.split(native).length, 2);
  assert.doesNotMatch(msg.content, /Sensitive instructions|NEVER_INJECT|failed/);
  f.branch.splice(0, f.branch.length, f.saved.at(-1));
  rmSync(previous);
  f.before();
  const repeated = f.compact("again");
  assert.ok(repeated.content.includes(native));
  assert.ok(!repeated.content.includes(previous));
});

test("skill links require a trusted destination, paths and marker size are bounded", t => {
  const f = fixture(t);
  const catalog = file(join(f.home, "catalog/allowed/SKILL.md"));
  const outside = file(join(f.home, "catalog-old/forbidden/SKILL.md"));
  const skills = join(f.agent, "skills");
  mkdirSync(skills, { recursive: true });
  symlinkSync(dirname(catalog), join(skills, "allowed"));
  symlinkSync(dirname(outside), join(skills, "escape"));
  const secret = "gh" + "p_" + "x".repeat(25);
  const hidden = file(join(skills, secret, "SKILL.md"));
  const clean = join(skills, "allowed/SKILL.md");
  f.before([clean, join(skills, "escape/SKILL.md"), hidden, skills + "/../skills/allowed/SKILL.md", outside]);
  assert.deepEqual(f.compact().details.skills, [clean]);
  const many = Array.from({ length: 60 }, (_, i) => file(join(skills, "a".repeat(180) + i, "SKILL.md")));
  f.before(many);
  const msg = f.compact("many");
  assert.equal(msg.details.skills.length, 12);
  assert.ok(msg.content.includes(many.at(-1)));
  assert.ok(Buffer.byteLength(msg.content) < 8192);
});

test("reprojecting a checkpoint drops a retargeted skill link without another compaction", t => {
  const f = fixture(t);
  const stable = file(join(f.agent, "skills/stable/SKILL.md"));
  const allowed = file(join(f.home, "catalog/review/SKILL.md"));
  const outside = file(join(f.home, "catalog-old/review/SKILL.md"));
  const alias = join(f.agent, "skills/review");
  const path = join(alias, "SKILL.md");
  symlinkSync(dirname(allowed), alias);
  f.registered.push({ source: "skill", sourceInfo: { path } });
  file(join(f.root, "docs/plans/current.md"));
  f.before([stable, path]);
  const marker = f.compact();
  assert.deepEqual(marker.details.skills, [path, stable]);
  assert.ok(marker.content.includes(path));

  rmSync(alias);
  symlinkSync(dirname(outside), alias);
  const replay = f.context([{ role: "compactionSummary", summary: "earlier" }, marker]).at(-1);
  assert.deepEqual(replay.details.skills, [stable]);
  assert.ok(!replay.content.includes(path) && !replay.content.includes(outside));
  assert.ok(replay.content.includes(stable) && replay.content.includes("docs/plans/current.md"));
  assert.deepEqual(f.saved[0].data.skills, [path, stable]);
});

test("agent-catalog v2 releases restore active and library skills across compaction in host HOME", t => {
  const f = fixture(t);
  delete process.env.AGENT_CATALOG_ROOT;
  const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const activeSkill = file(join(f.home, ".local/share/agent-catalog/releases", sha, "active/sdlc-router/SKILL.md"));
  const librarySkill = file(join(f.home, ".local/share/agent-catalog/releases", sha, "library/craft-guide/SKILL.md"));
  const skillsDir = join(f.home, ".agents/skills");
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const sdlcAlias = join(skillsDir, "sdlc-router");
  const libAlias = join(skillsDir, "craft-guide");
  symlinkSync(dirname(activeSkill), sdlcAlias);
  symlinkSync(dirname(librarySkill), libAlias);

  const sdlcPath = join(sdlcAlias, "SKILL.md");
  const libPath = join(libAlias, "SKILL.md");
  f.branch.push(nativeSkill(sdlcPath), ...readSkill(libPath, "read-lib"));
  f.before();
  const msg = f.compact();
  assert.deepEqual(new Set(msg.details.skills), new Set([sdlcPath, libPath]));
  assert.ok(msg.content.includes(sdlcPath));
  assert.ok(msg.content.includes(libPath));
});

test("agent-catalog v2 releases restore sdlc-router in isolated worker HOME via AGENT_CATALOG_ROOT", t => {
  const f = fixture(t);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const hostRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-cat-")));
  t.after(() => rmSync(hostRoot, { recursive: true, force: true }));
  const hostCatalog = join(hostRoot, ".local/share/agent-catalog");
  const activeSkill = file(join(hostCatalog, "releases", sha, "active/sdlc-router/SKILL.md"));
  const binSkill = file(join(hostCatalog, "releases", sha, "bin/SKILL.md"));
  const latestSkill = file(join(hostCatalog, "releases/latest/active/sdlc-router/SKILL.md"));

  const workerSkills = join(f.home, ".agents/skills");
  mkdirSync(workerSkills, { recursive: true, mode: 0o700 });
  const sdlcAlias = join(workerSkills, "sdlc-router");
  const binAlias = join(workerSkills, "bad-bin");
  const latestAlias = join(workerSkills, "bad-latest");
  symlinkSync(dirname(activeSkill), sdlcAlias);
  symlinkSync(dirname(binSkill), binAlias);
  symlinkSync(dirname(latestSkill), latestAlias);

  const sdlcPath = join(sdlcAlias, "SKILL.md");
  const binPath = join(binAlias, "SKILL.md");
  const latestPath = join(latestAlias, "SKILL.md");

  // Without AGENT_CATALOG_ROOT, isolated worker HOME drops external host catalog links.
  delete process.env.AGENT_CATALOG_ROOT;
  f.before([sdlcPath, binPath, latestPath]);
  assert.deepEqual(f.compact("no-env").details.skills, []);

  // With AGENT_CATALOG_ROOT pointing to host catalog store, valid 40-hex active skill restores
  // while bin/ and non-40-hex latest/ remain rejected.
  process.env.AGENT_CATALOG_ROOT = hostCatalog;
  f.before([sdlcPath, binPath, latestPath]);
  const msg = f.compact("with-env");
  assert.deepEqual(msg.details.skills, [sdlcPath]);
  assert.ok(msg.content.includes(sdlcPath));
  assert.ok(!msg.content.includes(binPath) && !msg.content.includes(latestPath));

  // Symlinked releases directory under AGENT_CATALOG_ROOT must also be rejected.
  const movedReleases = join(hostRoot, "moved-releases");
  const releasesDir = join(hostCatalog, "releases");
  mkdirSync(movedReleases, { recursive: true, mode: 0o700 });
  file(join(movedReleases, sha, "active/sdlc-router/SKILL.md"));
  rmSync(releasesDir, { recursive: true, force: true });
  symlinkSync(movedReleases, releasesDir);
  assert.ok(existsSync(sdlcPath));
  f.before([sdlcPath]);
  assert.deepEqual(f.compact("sym-releases").details.skills, []);

  // Traversal in AGENT_CATALOG_ROOT must also be rejected.
  process.env.AGENT_CATALOG_ROOT = join(hostRoot, ".local/share/../share/agent-catalog");
  f.before([sdlcPath]);
  assert.deepEqual(f.compact("traversal-env").details.skills, []);
});

test("agent-catalog v2 releases reject symlinked releases dir, non-40-hex names, traversal, and bin subdir", t => {
  const f = fixture(t);
  delete process.env.AGENT_CATALOG_ROOT;
  const sha = "fedcba9876543210fedcba9876543210fedcba98";
  const catalog = join(f.home, ".local/share/agent-catalog");
  const releases = join(catalog, "releases");
  const okSkill = file(join(releases, sha, "active/ok/SKILL.md"));
  const binSkill = file(join(releases, sha, "bin/SKILL.md"));
  const latestSkill = file(join(releases, "latest/active/bad/SKILL.md"));
  const upperSkill = file(join(releases, "A".repeat(40), "active/bad/SKILL.md"));
  const evilSkill = file(join(catalog, "evil/SKILL.md"));
  const symReleaseTarget = file(join(f.home, "outside-release/active/bad/SKILL.md"));
  symlinkSync(join(f.home, "outside-release"), join(releases, "1".repeat(40)));

  const skillsDir = join(f.home, ".agents/skills");
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const aliases = [
    ["ok", dirname(okSkill)],
    ["bad-bin", dirname(binSkill)],
    ["bad-latest", dirname(latestSkill)],
    ["bad-upper", dirname(upperSkill)],
    ["bad-traversal", join(releases, "../evil")],
    ["bad-sym-release", join(releases, "1".repeat(40), "active/bad")],
  ];
  const paths = {};
  for (const [name, target] of aliases) {
    const link = join(skillsDir, name);
    symlinkSync(target, link);
    paths[name] = join(link, "SKILL.md");
  }
  // Ensure evilSkill exists as referenced by bad-traversal.
  assert.ok(existsSync(evilSkill) && existsSync(symReleaseTarget));

  f.before(Object.values(paths));
  const msg = f.compact("filter-v2");
  assert.deepEqual(msg.details.skills, [paths.ok]);

  // Replace releases with a symlink to a real directory holding a valid 40-hex release -> rejected.
  const moved = join(f.home, "moved-releases");
  file(join(moved, sha, "active/ok/SKILL.md"));
  rmSync(releases, { recursive: true, force: true });
  symlinkSync(moved, releases);
  assert.ok(existsSync(paths.ok));
  f.before([paths.ok]);
  assert.deepEqual(f.compact("symlinked-releases").details.skills, []);
});

test("ordinary reads and old summaries cannot crowd out current skills or reintroduce erased inputs", t => {
  const f = fixture(t);
  const erased = file(join(f.agent, "skills/erased/SKILL.md"));
  const current = file(join(f.agent, "skills/current/SKILL.md"));
  f.branch.push({ ...nativeSkill(erased), id: "gone" }, { type: "context_edit", targetId: "gone", replacement: null },
    nativeSkill(current), { type: "message", message: { role: "user", content: null } });
  const inherited = Array.from({ length: 15 }, (_, i) => file(join(f.agent, "skills/old-" + i + "/SKILL.md")));
  const documents = Array.from({ length: 500 }, (_, i) => "notes/file-" + i + ".md");
  f.before([...inherited, ...documents]);
  const msg = f.compact();
  assert.equal(msg.details.skills[0], current);
  assert.equal(msg.details.skills.length, 12);
  assert.ok(!msg.content.includes(erased));
  f.before();
  assert.deepEqual(f.compact("second").details.skills, msg.details.skills);
});

test("finds explicit active metadata from nested directories and never copies document bodies", t => {
  const f = fixture(t);
  f.ctx.cwd = join(f.root, "src");
  mkdirSync(f.ctx.cwd);
  file(join(f.root, "docs/specs/build.md"));
  file(join(f.root, "docs/plans/plan.md"), "---\r\nstatus: Active\r\n---\r\n");
  file(join(f.root, ".tmp/handoff/current.md"), "# Work\n**Status:** active\n");
  f.before();
  const msg = f.compact();
  for (const path of ["docs/specs/build.md", "docs/plans/plan.md", ".tmp/handoff/current.md"]) {
    assert.equal(msg.content.split(path).length, 2);
  }
  assert.doesNotMatch(msg.content, /NEVER_INJECT_THIS_BODY/);
  f.ctx.isProjectTrusted = () => false;
  f.before();
  assert.doesNotMatch(f.compact("untrusted").content, /\.md/);
});

test("filters secrets, invalid files, symlink escapes, code examples and non-active states", t => {
  const f = fixture(t);
  const specs = join(f.root, "docs/specs");
  const cases = {
    "old.md": "Status: done\nStatus: active\n",
    "inactive.md": "Status: inactive\n",
    "suffix.md": "Status: active later\n",
    "fence.md": "\x60\x60\x60markdown\n" + active,
    "body.md": "Actual document body\nStatus: active",
    "late.md": "\n".repeat(80) + active,
    "large.md": active + "x".repeat(130000),
    "broken.md": Buffer.concat([Buffer.from(active), Buffer.from([255])]),
    "secret.md": active + "x".repeat(8000) + "\nBearer x",
    "credentials.md": active + "password=" + "invalid",
    "token.md": active + "EXAMPLE_API_KEY=sample",
    "hidden.md": active + "IHsiYWxnIjoibm9uZSJ9.IHsgfQ.",
    "name\nuntrusted.md": active,
    ".env.md": active, "old.txt": active,
    ["sk" + "-test-" + "X".repeat(32) + ".md"]: active,
  };
  for (const [name, text] of Object.entries(cases)) file(join(specs, name), text);
  const outside = file(join(f.home, "other/escape.md"));
  symlinkSync(outside, join(specs, "file.md"));
  symlinkSync(dirname(outside), join(f.root, "docs/plans"));
  symlinkSync(dirname(outside), join(f.root, ".tmp"));
  file(join(f.home, "other/handoff/redirect.md"));
  assert.doesNotMatch(f.compact().content, /\.md|Bearer/);
  file(join(specs, "long.md"), active + "eyJ".repeat(21000));
  assert.match(f.compact("long").content, /docs\/specs\/long.md/);
  rmSync(join(specs, "long.md"));
  for (let i = 0; i < 24; i++) file(join(specs, "active-" + i + ".md"));
  assert.equal(f.compact("bounded").content.match(/docs\/specs\/active-/g).length, 4);
});

test("/handoff creates private active notes, without copying transcripts or triggering a model turn", async t => {
  const f = fixture(t);
  const skill = file(join(f.agent, "skills/router/SKILL.md"));
  file(join(f.root, "docs/specs/contract.md"));
  f.branch.push(nativeSkill(skill), { type: "message", message: { role: "user", content: "private task" } });
  await f.handoff("Re-run the integration test");
  await f.handoff();
  assert.equal(f.saved.length, 0);
  assert.equal(f.notices.at(-1).level, "info");
  const folder = join(f.root, ".tmp/handoff");
  const names = readdirSync(folder);
  assert.equal(names.length, 2);
  const docs = names.map(name => {
    const path = join(folder, name);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const text = readFileSync(path, "utf8");
    assert.match(text, /^Status: active$/m);
    assert.match(text, /docs\/specs\/contract.md/);
    assert.match(text, /router\/SKILL.md/);
    assert.ok(!text.includes(f.home));
    assert.doesNotMatch(text, /Sensitive instructions|NEVER_INJECT|private task|\.tmp\/handoff\//);
    return text;
  });
  assert.ok(docs.some(text => text.includes("Re-run the integration test")));
  const msg = f.compact();
  for (const name of names) assert.ok(msg.content.includes(".tmp/handoff/" + name));
  assert.doesNotMatch(msg.content, /Re-run the integration test/);
  const hook = join(dirname(source), "../../codex/hooks/post_compact_skill_restore.py");
  const result = spawnSync("python3", ["-I", hook], {
    cwd: f.root, env: { HOME: f.home, PATH: process.env.PATH }, encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "SessionStart", source: "compact", cwd: f.root }),
  });
  assert.equal(result.status, 0, result.stderr);
  const restored = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  for (const name of names) assert.equal(restored.split(".tmp/handoff/" + name).length, 2);
  assert.doesNotMatch(restored, /Re-run the integration test|NEVER_INJECT/);
});

test("/handoff rejects secrets, injected lines, untrusted projects and redirected folders", async t => {
  const f = fixture(t);
  for (const note of ["Bearer x", "a".repeat(513), "test\nStatus: active", "gh" + "p_" + "x".repeat(32)]) {
    await f.handoff(note);
    assert.equal(f.notices.at(-1).level, "error");
    assert.ok(!f.notices.at(-1).text.includes(note));
  }
  f.ctx.isProjectTrusted = () => false;
  await f.handoff("ok");
  assert.equal(f.notices.at(-1).level, "error");
  assert.equal(existsSync(join(f.root, ".tmp")), false);
  f.ctx.isProjectTrusted = () => true;
  const outside = join(f.home, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(f.root, ".tmp"));
  await f.handoff("ok");
  assert.equal(f.notices.at(-1).level, "error");
  assert.deepEqual(readdirSync(outside), []);
});

function install(f, args = [], agent) {
  const env = { HOME: f.home, PATH: process.env.PATH };
  if (agent) env.PI_CODING_AGENT_DIR = agent;
  return spawnSync("bash", [installer, ...args], { cwd: f.root, env, encoding: "utf8" });
}

test("installer is idempotent, honors Pi agent directory selection and preserves other extensions", t => {
  const f = fixture(t);
  const configured = join(f.home, "agent with spaces");
  const positional = join(f.home, "profile");
  const json = file(join(f.agent, "settings.json"), '{"custom":true}\n');
  const other = file(join(f.agent, "extensions/custom.ts"), "export default function() {}\n");
  for (const [target, args, env] of [[f.agent, []], [configured, [], configured], [positional, [positional], configured]]) {
    const proc = install(f, args, env);
    assert.equal(proc.status, 0, proc.stderr);
    const path = join(target, "extensions/compaction-guard.ts");
    assert.deepEqual(readFileSync(path), readFileSync(source));
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const initial = statSync(path).ino;
    assert.equal(install(f, args, env).status, 0);
    assert.equal(statSync(path).ino, initial);
  }
  assert.equal(readFileSync(json, "utf8"), '{"custom":true}\n');
  assert.equal(readFileSync(other, "utf8"), "export default function() {}\n");
  assert.equal(existsSync(join(f.home, ".codex")), false);
});

test("installer refuses path traversal, symlinked directories and untrusted or unrelated target files", t => {
  const f = fixture(t);
  const outside = join(f.home, "outside");
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, join(f.home, "linked"));
  const extensions = join(f.agent, "extensions");
  mkdirSync(f.agent, { recursive: true, mode: 0o700 });
  symlinkSync(outside, extensions);
  for (const args of [[], ["relative"], [f.home + "/linked/child"], [f.home + "/../traversal"]]) {
    assert.notEqual(install(f, args).status, 0);
  }
  assert.deepEqual(readdirSync(outside), []);
  rmSync(extensions);
  mkdirSync(extensions, { mode: 0o700 });
  const path = join(extensions, "compaction-guard.ts");
  const existing = file(join(outside, "original"), "unchanged");
  symlinkSync(existing, path);
  assert.notEqual(install(f).status, 0);
  assert.equal(readFileSync(existing, "utf8"), "unchanged");
  rmSync(path);
  file(path, "custom extension");
  assert.notEqual(install(f).status, 0);
  assert.equal(readFileSync(path, "utf8"), "custom extension");
  file(path, readFileSync(source));
  chmodSync(path, 0o666);
  assert.notEqual(install(f).status, 0);
});

// Run Pi's own loader, summarizer, tool loop and provider conversion where the
// global SDK is installed. Only the provider replies are scripted, entirely offline.
test("Pi SDK delivers the marker on manual, overflow and in-flight threshold compaction", {
  skip: !existsSync(join(piPackage, "dist/index.js")) && "global Pi SDK unavailable",
}, async t => {
  const f = fixture(t);
  const installed = install(f);
  assert.equal(installed.status, 0, installed.stderr);
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
    await import(pathToFileURL(join(piPackage, "dist/index.js")));
  const { fauxProvider, fauxAssistantMessage: reply, fauxToolCall } =
    await import(pathToFileURL(join(piPackage, "node_modules/@earendil-works/pi-ai/dist/index.js")));
  const skill = file(join(f.agent, "skills/demo/SKILL.md"), "---\nname: demo\ndescription: Test skill\n---\nRule.\n");
  file(join(f.root, "docs/specs/current.md"));
  const faux = fauxProvider({ models: [{ id: "offline", contextWindow: 128000, maxTokens: 8192 }] });
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, keepRecentTokens: 80, reserveTokens: 2048 }, retry: { enabled: false },
  }, { projectTrusted: true });
  const base = { cwd: f.root, agentDir: f.agent, settingsManager };
  const resourceLoader = new DefaultResourceLoader({
    ...base, noContextFiles: true, noPromptTemplates: true, noThemes: true,
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(f.root);
  const { session, extensionsResult } = await createAgentSession({
    ...base, resourceLoader, sessionManager, modelRuntime, model: faux.getModel(), tools: ["read"],
  });
  const reasons = [], errors = [];
  const checkBoundary = (context, tail) => {
    assert.equal(context.split("COMPACTION BOUNDARY").length, 2);
    assert.ok(context.includes(tail) && context.indexOf(tail) < context.indexOf("COMPACTION BOUNDARY"));
    assert.ok(context.includes(skill));
    assert.ok(context.includes("docs/specs/current.md"));
    assert.doesNotMatch(context, /NEVER_INJECT_THIS_BODY/);
  };
  try {
    assert.deepEqual(extensionsResult.errors, []);
    await session.bindExtensions({ onError: error => errors.push(error) });
    session.subscribe(event => {
      if (event.type === "compaction_end" && event.result) reasons.push(event.reason);
    });
    faux.setResponses([reply("started"), reply("middle"), reply("kept")]);
    await session.prompt("/skill:demo phase one");
    await session.prompt("Prior history. ".repeat(90));
    await session.prompt("RETAINED_INPUT ".repeat(30));
    await session.prompt("/handoff verify tests");
    assert.equal(faux.state.callCount, 3);
    const [handoff] = readdirSync(join(f.root, ".tmp/handoff"));
    let manual, retry, continuation;
    faux.appendResponses([
      () => reply("First native summary"),
      ctx => { manual = JSON.stringify(ctx.messages); return reply("continued"); },
      () => reply("", { stopReason: "error", errorMessage: "prompt is too long: 130000 tokens > 128000 maximum" }),
      () => reply("Second native summary"),
      ctx => { retry = JSON.stringify(ctx.messages); return reply("retried"); },
    ]);
    await session.compact();
    await session.prompt("Check the state ".repeat(32));
    checkBoundary(manual, "RETAINED_INPUT");
    assert.ok(manual.includes(handoff));
    assert.ok(manual.indexOf("COMPACTION BOUNDARY") < manual.indexOf("Check the state"));
    await session.prompt("Overflow retry");
    checkBoundary(retry, "Overflow retry");

    // A real read result trips the threshold before the next assistant reply.
    file(join(f.root, "trigger.md"), ("bounded text ".repeat(70) + "\n").repeat(31) + "READ_TAIL\n");
    settingsManager.applyOverrides({ compaction: { reserveTokens: 124000 } });
    faux.appendResponses([
      () => reply(fauxToolCall("read", { path: "trigger.md" }), { stopReason: "toolUse" }),
      ...Array.from({ length: 4 }, () => ctx => {
        if (!reasons.includes("threshold")) return reply("Native threshold summary");
        settingsManager.applyOverrides({ compaction: { enabled: false } });
        continuation = JSON.stringify(ctx.messages);
        return reply("AFTER_THRESHOLD");
      }),
    ]);
    await session.prompt("Read and continue immediately");
    assert.deepEqual(reasons, ["manual", "overflow", "threshold"]);
    checkBoundary(continuation, "READ_TAIL");
    const replay = JSON.stringify(await session.extensionRunner.emitContext(sessionManager.buildSessionProjection().messages));
    checkBoundary(replay, "READ_TAIL");
    assert.ok(replay.indexOf("COMPACTION BOUNDARY") < replay.indexOf("AFTER_THRESHOLD"));
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
