import test from "node:test";
import assert from "node:assert/strict";
import {
  label,
  labels,
  tone,
  list,
  title,
  dur,
  layers,
  lanes,
  pickDefaultRequest,
  taskStages,
  taskStatusSince,
  candidateGuard,
} from "../src/model.ts";
test("localized readouts and fallbacks", () => {
  for (const [k, v] of Object.entries(labels)) assert.equal(label(k), v);
  assert.equal(label("other"), "other");
  assert.equal(label("rework"), "Повтор");
  assert.deepEqual(list(null), []);
  assert.deepEqual(list({ one: 1 }), [1]);
  for (const [r, v] of [
    [{ Title: "a", Text: "b" }, "a"],
    [{ Text: "b", Reason: "c" }, "b"],
    [{ Reason: "c", ID: "d" }, "c"],
    [{ ID: "d" }, "d"],
  ])
    assert.equal(title(r), v);
  for (const [s, c] of [
    ["done", "green"],
    ["fail", "red"],
    ["running", "amber"],
    ["waiting_deps", "muted"],
  ])
    assert.equal(tone(s), c);
  for (const [n, v] of [
    [999, "999 мс"],
    [1000, "1 с"],
    [59999, "59 с"],
    [60000, "1 мин"],
    [3599999, "59 мин"],
    [3600000, "1 ч 0 мин"],
    [7560000, "2 ч 6 мин"],
  ])
    assert.equal(dur(n), v);
});
test("layers and cycles", () => {
  const a = { ID: "a" },
    b = { ID: "b", Deps: ["a"] },
    c = { ID: "c", Deps: ["a"] },
    d = { ID: "d", Deps: ["b", "c"] },
    e = { ID: "e", Deps: ["f"] },
    f = { ID: "f", Deps: ["e"] };
  assert.deepEqual(layers([d, b, c, a, e, f]), [[a], [b, c], [d], [e, f]]);
  assert.deepEqual(layers([]), []);
});
test("overlap, unfinished spans and touching endpoints", () => {
  const a = { Start: 1, End: 2 },
    b = { Start: 2, End: 0 },
    c = { Start: 3, End: 5 },
    d = { Start: 5, End: 6 };
  assert.deepEqual(lanes([d, b, c, a], 7), [
    [a, b],
    [c, d],
  ]);
  assert.deepEqual(lanes([], 3), []);
});
test("pickDefaultRequest favors live active work, then newest completed over stopped", () => {
  const stoppedReqs = [
    { ID: "R1", Status: "active", Created: 100 },
    { ID: "R2", Status: "active", Created: 200 },
    { ID: "R3", Status: "done", Created: 300 },
  ];
  const tasks = [
    { ID: "T01", Request: "R1", Status: "stopped" },
    { ID: "T02", Request: "R2", Status: "stopped" },
    { ID: "T03", Request: "R3", Status: "done" },
  ];
  assert.equal(pickDefaultRequest(stoppedReqs, tasks, [])?.ID, "R3");
  const liveRun = [{ ID: "run1", Task: "T01", Start: 10, End: 0 }];
  assert.equal(pickDefaultRequest(stoppedReqs, tasks, liveRun)?.ID, "R1");
});
test("taskStages builds 4 pipeline stages with proof & runs", () => {
  const t = { ID: "T03", Status: "done", Release: "unverified", SHA: "3f2313cb0c648c06fe73818f2df9df74c7947369" };
  const runs = [
    { ID: "w1", Task: "T03", Role: "worker", Provider: "agy", Model: "gemini-4-neon", Status: "ok", Start: 1000, End: 5000, Verdict: "DONE", SHA: t.SHA },
    { ID: "c1", Task: "T03", Role: "check", Provider: "local", Model: "docker", Status: "ok", Start: 5000, End: 8000, Verdict: "DONE", SHA: t.SHA },
    { ID: "l2", Task: "T03", Role: "critic", Provider: "codex", Model: "gpt-6.3-astra", Status: "ok", Start: 8000, End: 12000, Verdict: "APPROVE", SHA: t.SHA },
  ];
  const checks = [{ ID: "c1", Run: "c1", Path: "l1_cmd", Passed: 12, Failed: 0, Skipped: 0, Exit: 0, Duration: 3000, CPU: 100, MiB: 128, Failure: "" }];
  const proofs = [{ ID: "P1", Task: "T03", SHA: t.SHA, Worker: "w1", L1: "c1", L2: "l2", Files: 1, At: 12001 }];
  const st = taskStages(t, runs, checks, proofs, 15000);
  assert.equal(st.length, 4);
  assert.deepEqual(st.map((s) => s.status), ["done", "done", "done", "done"]);
  assert.match(st[3].meta, /P1/);
});
test("taskStatusSince and candidateGuard surface mem-guard and quota-guard cleanly", () => {
  assert.equal(taskStatusSince({ ID: "T01", Created: 100 }, { T01: 400 }), 400);
  assert.equal(taskStatusSince({ ID: "T01", Created: 100 }, {}), 100);
  const st = {
    At: 1000,
    Queue: [],
    Hosts: {},
    Quota: { Codex: 3 },
    mem_guards: [{ machine: "w1", severity: "crit", code: "MEM_GUARD_CRIT", free_mib: 500, at: 1000, message: "mem-guard crit: w1 free 500 MiB" }],
    Slots: 2,
    Free: 500,
    Diagnostics: {},
    Writable: false,
    Demo: true,
  };
  const g = candidateGuard({ ID: "T01", Rank: 1, Priority: 1, Boost: "", Recovery: false, Needs: null, Blocked: "" }, st, false);
  assert.equal(g?.severity, "crit");
  assert.match(g?.text ?? "", /mem-guard crit/);
});
