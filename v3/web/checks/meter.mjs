import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import assert from "node:assert/strict";
const home = await mkdtemp(join(tmpdir(), "df3-meter-")),
  secret = randomBytes(32).toString("hex"),
  samples = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const s of req) body += s;
  assert.equal(
    createHmac("sha256", secret).update(body).digest("hex"),
    req.headers["x-signature"],
  );
  assert(JSON.parse(body).Runs.active.MiB > 0);
  res.writeHead(204);
  res.end();
  server.emit("sample");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
await writeFile(join(home, "active.pid"), String(process.pid));
const a = spawn(
  new URL("../../bin/df3", import.meta.url).pathname,
  [
    "agent",
    "--write",
    "--runs",
    home,
    "--host",
    "lab",
    "--endpoint",
    `http://127.0.0.1:${server.address().port}/api/sample`,
  ],
  {
    env: {
      HOME: home,
      DF3_MACHINE_KEY: secret,
      PATH: "/usr/bin:/bin",
      GOMAXPROCS: "1",
    },
  },
);
try {
  for (let i = 0; i < (process.env.DF3_SOAK === "1" ? 40 : 3); i++) {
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
  a.kill();
  server.close();
  await rm(home, { recursive: true, force: true });
}
