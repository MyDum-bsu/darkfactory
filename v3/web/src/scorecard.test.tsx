import { test, expect } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import { ScorecardContent } from "./scorecard";
import type {
  ScorecardReport,
  ScorecardReviewBucket,
  ScorecardWindowSummary,
} from "./model";

const emptyReview: ScorecardReviewBucket = {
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

function makeSummary(
  overrides: Partial<ScorecardWindowSummary> = {},
): ScorecardWindowSummary {
  return {
    accepted_in_book: 3,
    intermediate_workers_done: 1,
    published: 2,
    attributed_terminal: 4,
    unattributed: 1,
    done_first_pass: 2,
    reworked: 1,
    failed_without_rework: 0,
    stopped: 1,
    first_pass_rate: 0.5,
    rework_rate: 0.25,
    failed_without_rework_rate: 0,
    stopped_rate: 0.25,
    total_runs: 8,
    known_token_runs: 3,
    known_cost_runs: 2,
    tokens_in: 24_500,
    tokens_out: 6_200,
    cost_micro: 420_000,
    ...overrides,
  };
}

test("renders canonical /api/scorecard report with unmetered, measured $0.00, partial telemetry, and all 4 roles", () => {
  const report: ScorecardReport = {
    window: "7d",
    at_ms: Date.UTC(2026, 8, 17, 12, 0, 0),
    from_ms: Date.UTC(2026, 8, 10, 12, 0, 0),
    summary: makeSummary(),
    summary_24h: makeSummary({
      accepted_in_book: 1,
      published: 1,
      total_runs: 2,
      known_cost_runs: 0,
      cost_micro: null,
    }),
    summary_7d: makeSummary(),
    models: [
      {
        provider: "codex",
        family: "openai",
        model: "gpt-6.3-astra",
        worker: {
          attributed_terminal: 2,
          done_first_pass: 1,
          reworked: 1,
          failed_without_rework: 0,
          stopped: 0,
          first_pass_rate: 0.5,
          rework_rate: 0.5,
          failed_without_rework_rate: 0,
          stopped_rate: 0,
          total_runs: 3,
          known_token_runs: 0,
          known_cost_runs: 0,
          tokens_in: null,
          tokens_out: null,
          cost_micro: null,
        },
        critic: emptyReview,
        spec_critic: emptyReview,
        arbiter: emptyReview,
      },
      {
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
          total_runs: 1,
          known_token_runs: 1,
          known_cost_runs: 1,
          tokens_in: 12_000,
          tokens_out: 3_000,
          cost_micro: 0,
        },
        critic: {
          ...emptyReview,
          total_runs: 1,
          ok_runs: 1,
          approve_count: 1,
          approve_rate: 1,
          request_changes_rate: 0,
          deadlock_rate: 0,
          error_rate: 0,
          known_token_runs: 1,
          known_cost_runs: 1,
          tokens_in: 4_000,
          tokens_out: 1_000,
          cost_micro: 0,
        },
        spec_critic: emptyReview,
        arbiter: emptyReview,
      },
      {
        provider: "devin",
        family: "cognition",
        model: "swe-2.1",
        worker: {
          attributed_terminal: 1,
          done_first_pass: 0,
          reworked: 0,
          failed_without_rework: 0,
          stopped: 1,
          first_pass_rate: 0,
          rework_rate: 0,
          failed_without_rework_rate: 0,
          stopped_rate: 1,
          total_runs: 2,
          known_token_runs: 1,
          known_cost_runs: 1,
          tokens_in: 8_500,
          tokens_out: 2_200,
          cost_micro: 420_000,
        },
        critic: emptyReview,
        spec_critic: {
          ...emptyReview,
          total_runs: 1,
          ok_runs: 1,
          request_changes_count: 1,
          approve_rate: 0,
          request_changes_rate: 1,
          deadlock_rate: 0,
          error_rate: 0,
        },
        arbiter: {
          ...emptyReview,
          total_runs: 1,
          ok_runs: 1,
          deadlock_count: 1,
          approve_rate: 0,
          request_changes_rate: 0,
          deadlock_rate: 1,
          error_rate: 0,
        },
      },
    ],
  };

  const html = render(
    <ScorecardContent window="7d" onWindowChange={() => {}} report={report} />,
  );

  // Window buttons
  expect(html).toContain('aria-pressed="true" title="7 дней">7d');
  expect(html).toContain('aria-pressed="false" title="24 часа">24h');
  expect(html).toContain('aria-pressed="false" title="30 дней">30d');
  expect(html).toContain('aria-pressed="false" title="Всё время">all');

  // Summary metrics + 24h/7d comparison
  expect(html).toContain("Принято в книге");
  expect(html).toContain("без атрибуции: 1");
  expect(html).toContain('data-compare="24h"');
  expect(html).toContain('data-compare="7d"');

  // Unmetered subscription vs measured $0.00 vs partial coverage
  expect(html).toContain("unmetered subscription");
  expect(html).toContain("$0.00");
  expect(html).toContain("$0.42 (partial 2/8)");
  expect(html).toContain("24.5k in / 6.2k out (partial 3/8)");
  expect(html).toContain("$0.42 (partial 1/4)");

  // All 3 models and all 4 role buckets
  expect(html).toContain("codex/gpt-6.3-astra");
  expect(html).toContain("agy/gemini-4-neon");
  expect(html).toContain("devin/swe-2.1");
  expect(html).toContain('data-role="worker"');
  expect(html).toContain('data-role="critic"');
  expect(html).toContain('data-role="spec_critic"');
  expect(html).toContain('data-role="arbiter"');
});

test("never displays fake $0.00 when all runs are unmetered subscription", () => {
  const unmetered = makeSummary({
    known_token_runs: 0,
    known_cost_runs: 0,
    tokens_in: null,
    tokens_out: null,
    cost_micro: null,
  });
  const html = render(
    <ScorecardContent
      window="all"
      onWindowChange={() => {}}
      report={{
        window: "all",
        at_ms: Date.UTC(2026, 8, 17, 12, 0, 0),
        from_ms: 0,
        summary: unmetered,
        summary_24h: unmetered,
        summary_7d: unmetered,
        models: [],
      }}
    />,
  );
  expect(html).toContain("unmetered subscription");
  expect(html).not.toContain("$0.00");
  expect(html).toContain("Всё время");
  expect(html).toContain("За выбранный период запусков моделей нет");
});

test("renders error state cleanly", () => {
  const html = render(
    <ScorecardContent window="24h" onWindowChange={() => {}} error />,
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain("/api/scorecard");
});
