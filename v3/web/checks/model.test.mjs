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
