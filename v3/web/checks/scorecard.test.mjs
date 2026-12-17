import test from "node:test";
import assert from "node:assert/strict";
import {
  SCORECARD_WINDOWS,
  aggregateModelTelemetry,
  formatCompactCount,
  formatScorecardCost,
  formatScorecardRate,
  formatScorecardTokens,
  label,
  parseScorecardWindow,
  scorecardWindowLabel,
} from "../src/model.ts";

test("scorecard window parsing and labels", () => {
  assert.deepEqual([...SCORECARD_WINDOWS], ["24h", "7d", "30d", "all"]);
  for (const w of SCORECARD_WINDOWS) {
    assert.equal(parseScorecardWindow(w), w);
    assert.ok(scorecardWindowLabel(w).length > 0);
  }
  assert.equal(parseScorecardWindow(null), "7d");
  assert.equal(parseScorecardWindow(undefined), "7d");
  assert.equal(parseScorecardWindow(""), "7d");
  assert.equal(parseScorecardWindow("99d"), "7d");
  assert.equal(label("spec_critic"), "Приёмка спеки");
});

test("formatScorecardCost distinguishes unmetered subscription, measured $0.00, and partial coverage", () => {
  assert.deepEqual(formatScorecardCost(null, 0, 4), {
    status: "unmetered",
    text: "unmetered subscription",
    coverage: null,
  });
  assert.deepEqual(formatScorecardCost(0, 0, 2), {
    status: "unmetered",
    text: "unmetered subscription",
    coverage: null,
  });
  assert.deepEqual(formatScorecardCost(0, 3, 3), {
    status: "measured",
    text: "$0.00",
    coverage: null,
  });
  assert.deepEqual(formatScorecardCost(0, 1, 3), {
    status: "partial",
    text: "$0.00 (partial 1/3)",
    coverage: "1/3",
  });
  assert.deepEqual(formatScorecardCost(1_250_000, 2, 2), {
    status: "measured",
    text: "$1.25",
    coverage: null,
  });
  assert.deepEqual(formatScorecardCost(2_500, 2, 5), {
    status: "partial",
    text: "$0.0025 (partial 2/5)",
    coverage: "2/5",
  });
});

test("formatScorecardTokens and formatScorecardRate handle null, measured, and partial values", () => {
  assert.equal(formatCompactCount(450), "450");
  assert.equal(formatCompactCount(12_500), "12.5k");
  assert.equal(formatCompactCount(1_500_000), "1.50M");

  assert.deepEqual(formatScorecardTokens(null, null, 0, 3), {
    status: "unmetered",
    text: "unmetered",
    coverage: null,
  });
  assert.deepEqual(formatScorecardTokens(12_500, 450, 2, 2), {
    status: "measured",
    text: "12.5k in / 450 out",
    coverage: null,
  });
  assert.deepEqual(formatScorecardTokens(1_500_000, 300_000, 3, 5), {
    status: "partial",
    text: "1.50M in / 300.0k out (partial 3/5)",
    coverage: "3/5",
  });

  assert.equal(formatScorecardRate(null), "—");
  assert.equal(formatScorecardRate(0), "0.0%");
  assert.equal(formatScorecardRate(2 / 3), "66.7%");
  assert.equal(formatScorecardRate(1), "100.0%");
});

test("aggregateModelTelemetry sums all 4 role buckets faithfully", () => {
  const emptyReview = {
    total_runs: 0,
    ok_runs: 0,
    approve_count: 0,
    request_changes_count: 0,
    deadlock_count: 0,
    error_runs: 0,
    approve_rate: null,
    request_changes_rate: null,
    deadlock_rate: null,
    error_rate: null,
    known_token_runs: 0,
    known_cost_runs: 0,
    tokens_in: null,
    tokens_out: null,
    cost_micro: null,
  };
  const unmeteredRow = {
    provider: "agy",
    family: "google",
    model: "gemini-4-neon",
    worker: {
      attributed_terminal: 1,
      done_first_pass: 1,
      reworked: 0,
      failed_without_rework: 0,
      stopped: 0,
      first_pass_rate: 1,
      rework_rate: 0,
      failed_without_rework_rate: 0,
      stopped_rate: 0,
      total_runs: 2,
      known_token_runs: 0,
      known_cost_runs: 0,
      tokens_in: null,
      tokens_out: null,
      cost_micro: null,
    },
    critic: { ...emptyReview, total_runs: 1, ok_runs: 1, approve_count: 1, approve_rate: 1 },
    spec_critic: emptyReview,
    arbiter: emptyReview,
  };
  assert.deepEqual(aggregateModelTelemetry(unmeteredRow), {
    total_runs: 3,
    known_token_runs: 0,
    known_cost_runs: 0,
    tokens_in: null,
    tokens_out: null,
    cost_micro: null,
  });

  const mixedRow = {
    ...unmeteredRow,
    spec_critic: {
      ...emptyReview,
      total_runs: 1,
      ok_runs: 1,
      approve_count: 1,
      approve_rate: 1,
      known_token_runs: 1,
      known_cost_runs: 1,
      tokens_in: 4000,
      tokens_out: 1000,
      cost_micro: 0,
    },
    arbiter: {
      ...emptyReview,
      total_runs: 1,
      ok_runs: 1,
      deadlock_count: 1,
      deadlock_rate: 1,
      known_token_runs: 1,
      known_cost_runs: 0,
      tokens_in: 500,
      tokens_out: 250,
      cost_micro: null,
    },
  };
  assert.deepEqual(aggregateModelTelemetry(mixedRow), {
    total_runs: 5,
    known_token_runs: 2,
    known_cost_runs: 1,
    tokens_in: 4500,
    tokens_out: 1250,
    cost_micro: 0,
  });
});
