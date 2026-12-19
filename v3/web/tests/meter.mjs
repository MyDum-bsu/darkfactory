import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import assert from "node:assert/strict";
const primarySoak = process.env.DF_SOAK?.trim();
const legacySoak = process.env.DF3_SOAK?.trim();
assert(
  !(primarySoak && legacySoak && primarySoak !== legacySoak),
  "conflicting DF_SOAK and DF3_SOAK",
);
const soak = (primarySoak || legacySoak) === "1";
const home = await mkdtemp(join(tmpdir(), "df-meter-")),
  secret = randomBytes(32).toString("hex"),
  samples = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const s of req) body += s;
  assert.equal(
    createHmac("sha256", secret).update(body).digest("hex"),
    req.headers["x-signature"],
  );
  const sample = JSON.parse(body);
  assert.deepEqual(Object.keys(sample.Runs).sort(), ["active", "second"]);
  assert(sample.Runs.active.MiB > 0 && sample.Runs.second.MiB > 0);
  assert.equal(sample.Heartbeat, pulse);
  assert(sample.Other <= sample.CPU);
  res.writeHead(204);
  res.end();
  server.emit("sample");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
await writeFile(join(home, "active.pid"), String(process.pid));
const second = await mkdtemp(join(home, "peer-"));
await writeFile(join(second, "heartbeat"), "pulse");
const pulse = Math.trunc((await stat(join(second, "heartbeat"))).mtimeMs);
const child = spawn(process.execPath, ["-e", "setInterval(()=>{},5000)"], {
  env: { HOME: home, PATH: "/usr/bin:/bin" },
});
await writeFile(join(second, "second.pid"), String(child.pid));
const a = spawn(
  new URL("../../bin/dfc", import.meta.url).pathname,
  [
    "agent",
    "--write",
    "--runs",
    home,
    "--runs",
    second,
    "--host",
    "lab",
    "--endpoint",
    `http://127.0.0.1:${server.address().port}/api/sample`,
  ],
  {
    env: {
      HOME: home,
      DF_MACHINE_KEY: secret,
      PATH: "/usr/bin:/bin",
      GOMAXPROCS: "1",
    },
  },
);
try {
  for (let i = 0; i < (soak ? 40 : 3); i++) {
    await once(server, "sample", { signal: AbortSignal.timeout(20000) });
    samples.push(
      Number(
        (await readFile(`/proc/${a.pid}/status`, "utf8")).match(
          /VmHWM:\s+(\d+)/,
        )[1],
      ),
    );
  }
  console.log("active agent VmHWM KiB", samples);
  assert(Math.max(...samples) * 1024 < 10000000);
} finally {
  child.kill();
  a.kill();
  server.close();
  await rm(home, { recursive: true, force: true });
}
