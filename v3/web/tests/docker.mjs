// Local-only sandbox smoke. No provider, HC daemon or remote is contacted.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
const primaryImage = process.env.DF_TEST_IMAGE?.trim();
const legacyImage = process.env.DF3_TEST_IMAGE?.trim();
assert(
  !(primaryImage && legacyImage && primaryImage !== legacyImage),
  "conflicting DF_TEST_IMAGE and DF3_TEST_IMAGE",
);
const Image = primaryImage || legacyImage || "";
assert.match(Image, /^sha256:[a-f0-9]{64}$/);
const primaryTools = process.env.DF_TEST_TOOLS?.trim();
const legacyTools = process.env.DF3_TEST_TOOLS?.trim();
assert(
  !(primaryTools && legacyTools && primaryTools !== legacyTools),
  "conflicting DF_TEST_TOOLS and DF3_TEST_TOOLS",
);
const defaultTools =
  process.env.HOME &&
  [
    join(process.env.HOME, ".local/state/df-live/tools"),
    join(process.env.HOME, ".local/state/df3-live/tools"),
  ].find(
    (p) =>
      existsSync(join(p, "node/bin/node")) || existsSync(join(p, "bin/node")),
  );
const Tools = primaryTools || legacyTools || defaultTools || "";
const dir = mkdtempSync(join(tmpdir(), "df-container-")),
  Tree = join(dir, "repo"),
  Runner = join(dir, "driver"),
  bin = new URL("../../bin/dfc", import.meta.url).pathname;
try {
  mkdirSync(Tree);
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Factory",
        "-c",
        "user.email=factory@localhost",
        ...args,
      ],
      { cwd: Tree, env: { PATH: "/usr/bin:/bin", HOME: dir } },
    )
      .toString()
      .trim();
  git("init", "-b", "main");
  writeFileSync(
    join(Tree, "test.cjs"),
    `require('node:test')('valid',()=>require('node:assert').equal(require('node:fs').readFileSync('new','utf8').trim(),'approved'))`,
  );
  git("add", ".");
  git("commit", "-m", "base");
  writeFileSync(
    Runner,
    `#!/usr/bin/env node
const fs=require('node:fs'),j=JSON.parse(fs.readFileSync(0));try{fs.writeFileSync('denied','bad');process.exit(2)}catch{};if(fs.existsSync('/var/run/docker.sock'))process.exit(3);console.log(JSON.stringify({ID:j.ID,SHA:j.SHA,Verdict:j.Role==='critic'?'APPROVE':'DONE',Patch:j.Role==='worker'?'diff --git a/new b/new\\nnew file mode 100644\\n--- /dev/null\\n+++ b/new\\n@@ -0,0 +1 @@\\n+approved\\n':''}))`,
    { mode: 0o700 },
  );
  for (const Role of ["worker", "check", "critic"]) {
    const path = join(dir, Role),
      Nonce = randomBytes(16).toString("hex");
    writeFileSync(
      path,
      JSON.stringify({
        Runner,
        Scope: ["new"],
        Image,
        ...(Tools ? { Tools } : {}),
        Nonce,
        Wall: 30e9,
        Idle: 25e9,
        Job: {
          ID: Role,
          Role,
          Tree,
          SHA: git("rev-parse", "HEAD"),
          ReadOnly: Role !== "worker",
          Seat:
            Role === "critic"
              ? { Provider: "agy", Family: "google", Model: "gemini-4-neon" }
              : { Provider: "codex", Family: "openai", Model: "gpt-6.3-astra" },
          Args:
            Role === "check"
              ? ["node", "--test", "--test-reporter=tap", "test.cjs"]
              : [],
        },
      }),
      { mode: 0o600 },
    );
    execFileSync(bin, ["batch", path], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        DOCKER_HOST:
          process.env.DOCKER_HOST ||
          "unix://" + process.env.XDG_RUNTIME_DIR + "/docker.sock",
      },
    });
    const r = JSON.parse(readFileSync(path + ".result"));
    assert.equal(r.Nonce, Nonce);
    assert.equal(r.SHA, git("rev-parse", "HEAD"));
    assert.equal(r.Verdict, Role === "critic" ? "APPROVE" : "DONE");
    if (Role === "check") {
      assert.equal(r.Exit, 0);
      assert.match(r.Output, /# pass 1/);
      assert(r.MiB > 0 && r.CPU > 0);
    }
    console.log(Role, r.Verdict);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
