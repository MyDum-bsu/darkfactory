import { defineConfig } from "@playwright/test";
import { randomBytes } from "node:crypto";
const key = process.env.DF3_TEST_KEY || randomBytes(32).toString("hex");
process.env.DF3_TEST_KEY = key;
export default defineConfig({
  testDir: "e2e",
  workers: 1,
  use: { baseURL: "http://127.0.0.1:17313", browserName: "chromium" },
  webServer: {
    command: "../bin/df3 serve --demo --write --addr 127.0.0.1:17313",
    url: "http://127.0.0.1:17313/",
    env: { DF3_OWNER_KEY: key },
  },
});
