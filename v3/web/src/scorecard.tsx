import { BarChart3, CheckCircle2, Coins, Cpu, ShieldCheck } from "lucide-react";
import {
  SCORECARD_WINDOWS,
  aggregateModelTelemetry,
  formatScorecardCost,
  formatScorecardRate,
  formatScorecardTokens,
  scorecardWindowLabel,
  type ScorecardModelRow,
  type ScorecardReport,
  type ScorecardReviewBucket,
  type ScorecardWindow,
  type ScorecardWindowSummary,
  type ScorecardWorkerBucket,
} from "./model";

export type ScorecardViewProps = {
  window: ScorecardWindow;
  onWindowChange: (w: ScorecardWindow) => void;
  report?: ScorecardReport;
  loading?: boolean;
  error?: boolean;
  formatStamp?: (ms: number) => string;
};

function defaultStamp(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function firstPassTone(rate: number | null): string {
  if (rate === null) return "muted";
  if (rate >= 0.7) return "green";
  if (rate >= 0.4) return "amber";
  return "red";
}

function ReviewBucketView({
  title,
  roleKey,
  bucket,
}: {
  title: string;
  roleKey: "critic" | "spec_critic" | "arbiter";
  bucket: ScorecardReviewBucket;
}) {
  const tok = formatScorecardTokens(
    bucket.tokens_in,
    bucket.tokens_out,
    bucket.known_token_runs,
    bucket.total_runs,
  );
  const cost = formatScorecardCost(
    bucket.cost_micro,
    bucket.known_cost_runs,
    bucket.total_runs,
  );
  return (
    <div className="roleBucket" data-role={roleKey}>
      <div className="roleBucketHead">
        <span className="roleBucketTitle">
          <b>{title}</b>
          <code>{roleKey}</code>
        </span>
        <code className="muted">
          ok {bucket.ok_runs}/{bucket.total_runs}
        </code>
      </div>
      {bucket.total_runs === 0 ? (
        <small className="muted">Нет запусков в окне</small>
      ) : (
        <>
          <div className="statPairs">
            <div className="statPair">
              <span>Одобрено</span>
              <code className="green">
                {bucket.approve_count} ({formatScorecardRate(bucket.approve_rate)})
              </code>
            </div>
            <div className="statPair">
              <span>Доработка</span>
              <code className={bucket.request_changes_count > 0 ? "amber" : ""}>
                {bucket.request_changes_count} (
                {formatScorecardRate(bucket.request_changes_rate)})
              </code>
            </div>
            <div className="statPair">
              <span>Разногласие</span>
              <code className={bucket.deadlock_count > 0 ? "red" : ""}>
                {bucket.deadlock_count} (
                {formatScorecardRate(bucket.deadlock_rate)})
              </code>
            </div>
            <div className="statPair">
              <span>Ошибки</span>
              <code className={bucket.error_runs > 0 ? "red" : ""}>
                {bucket.error_runs} ({formatScorecardRate(bucket.error_rate)})
              </code>
            </div>
          </div>
          <div className="bucketTelemetry">
            <span className={"telemetryInline " + tok.status}>
              Токены: <code>{tok.text}</code>
            </span>
            <span className={"telemetryInline " + cost.status}>
              Стоимость: <code>{cost.text}</code>
            </span>
          </div>
        </>
      )}
    </div>
  );
}

function WorkerBucketView({ bucket }: { bucket: ScorecardWorkerBucket }) {
  const tok = formatScorecardTokens(
    bucket.tokens_in,
    bucket.tokens_out,
    bucket.known_token_runs,
    bucket.total_runs,
  );
  const cost = formatScorecardCost(
    bucket.cost_micro,
    bucket.known_cost_runs,
    bucket.total_runs,
  );
  const fpTone = firstPassTone(bucket.first_pass_rate);
  const fpWidth =
    bucket.first_pass_rate !== null
      ? Math.min(100, Math.max(0, Math.round(bucket.first_pass_rate * 100)))
      : 0;
  return (
    <div className="roleBucket" data-role="worker">
      <div className="roleBucketHead">
        <span className="roleBucketTitle">
          <b>Исполнитель</b>
          <code>worker</code>
        </span>
        <code className="muted">
          зап. {bucket.total_runs} · зад. {bucket.attributed_terminal}
        </code>
      </div>
      {bucket.total_runs === 0 && bucket.attributed_terminal === 0 ? (
        <small className="muted">Нет запусков в окне</small>
      ) : (
        <>
          {bucket.attributed_terminal > 0 && (
            <div className="barTrack" aria-hidden="true">
              <div
                className={"barFill " + fpTone}
                style={{ width: `${fpWidth}%` }}
              />
            </div>
          )}
          <div className="statPairs">
            <div className="statPair">
              <span>1-й проход</span>
              <code className={fpTone}>
                {bucket.done_first_pass} (
                {formatScorecardRate(bucket.first_pass_rate)})
              </code>
            </div>
            <div className="statPair">
              <span>Повтор</span>
              <code className={bucket.reworked > 0 ? "amber" : ""}>
                {bucket.reworked} ({formatScorecardRate(bucket.rework_rate)})
              </code>
            </div>
            <div className="statPair">
              <span>Сбой (0 повт.)</span>
              <code className={bucket.failed_without_rework > 0 ? "red" : ""}>
                {bucket.failed_without_rework} (
                {formatScorecardRate(bucket.failed_without_rework_rate)})
              </code>
            </div>
            <div className="statPair">
              <span>Остановлено</span>
              <code className={bucket.stopped > 0 ? "muted" : ""}>
                {bucket.stopped} ({formatScorecardRate(bucket.stopped_rate)})
              </code>
            </div>
          </div>
          {bucket.total_runs > 0 && (
            <div className="bucketTelemetry">
              <span className={"telemetryInline " + tok.status}>
                Токены: <code>{tok.text}</code>
              </span>
              <span className={"telemetryInline " + cost.status}>
                Стоимость: <code>{cost.text}</code>
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CompareChip({
  labelText,
  summary,
}: {
  labelText: string;
  summary: ScorecardWindowSummary;
}) {
  const cost = formatScorecardCost(
    summary.cost_micro,
    summary.known_cost_runs,
    summary.total_runs,
  );
  return (
    <div className="compareChip" data-compare={labelText}>
      <code className="compareTag">{labelText}</code>
      <span>
        Принято <b>{summary.accepted_in_book}</b>
      </span>
      <span>
        Выпущено <b>{summary.published}</b>
      </span>
      <span>
        1-й проход{" "}
        <b className={firstPassTone(summary.first_pass_rate)}>
          {formatScorecardRate(summary.first_pass_rate)}
        </b>
      </span>
      <span>
        Запуски <code>{summary.total_runs}</code>
      </span>
      <code className={"telemetryVal " + cost.status}>{cost.text}</code>
    </div>
  );
}

function ModelCard({ row }: { row: ScorecardModelRow }) {
  const agg = aggregateModelTelemetry(row);
  const tok = formatScorecardTokens(
    agg.tokens_in,
    agg.tokens_out,
    agg.known_token_runs,
    agg.total_runs,
  );
  const cost = formatScorecardCost(
    agg.cost_micro,
    agg.known_cost_runs,
    agg.total_runs,
  );
  return (
    <article className="modelCard">
      <div className="modelCardHead">
        <div className="modelIdentity">
          <b>
            {row.provider}/{row.model}
          </b>
          <span className="profileTag">{row.family}</span>
        </div>
        <div className="modelTelemetry">
          <span className="telemetryPill">
            Запусков: <code>{agg.total_runs}</code>
          </span>
          <span className={"telemetryPill " + tok.status}>
            Токены: <code>{tok.text}</code>
          </span>
          <span className={"telemetryPill " + cost.status}>
            Стоимость: <code>{cost.text}</code>
          </span>
        </div>
      </div>
      <div className="roleBuckets">
        <WorkerBucketView bucket={row.worker} />
        <ReviewBucketView
          title="Приёмка кода"
          roleKey="critic"
          bucket={row.critic}
        />
        <ReviewBucketView
          title="Приёмка спеки"
          roleKey="spec_critic"
          bucket={row.spec_critic}
        />
        <ReviewBucketView
          title="Арбитраж"
          roleKey="arbiter"
          bucket={row.arbiter}
        />
      </div>
    </article>
  );
}

export function ScorecardContent({
  window: activeWindow,
  onWindowChange,
  report,
  loading,
  error,
  formatStamp = defaultStamp,
}: ScorecardViewProps) {
  const summary = report?.summary;
  const summaryTok = summary
    ? formatScorecardTokens(
        summary.tokens_in,
        summary.tokens_out,
        summary.known_token_runs,
        summary.total_runs,
      )
    : null;
  const summaryCost = summary
    ? formatScorecardCost(
        summary.cost_micro,
        summary.known_cost_runs,
        summary.total_runs,
      )
    : null;

  return (
    <div className="scorecardPage">
      <section className="scorecardHeader">
        <div className="line wrap">
          <div className="scorecardTitleWrap">
            <h2 className="flex items-center gap-2">
              <BarChart3 aria-hidden="true" />
              Model Scorecard
            </h2>
            {report && (
              <small className="scorecardRange">
                <code>
                  {report.window === "all" || report.from_ms === 0
                    ? `Всё время · до ${formatStamp(report.at_ms)}`
                    : `${scorecardWindowLabel(report.window)} · ${formatStamp(report.from_ms)} — ${formatStamp(report.at_ms)}`}
                </code>
              </small>
            )}
          </div>
          <div
            className="switch scorecardWindowSwitch"
            role="group"
            aria-label="Окно скоринга"
          >
            {SCORECARD_WINDOWS.map((w) => (
              <button
                key={w}
                type="button"
                aria-pressed={activeWindow === w}
                title={scorecardWindowLabel(w)}
                onClick={() => onWindowChange(w)}
              >
                {w}
              </button>
            ))}
          </div>
        </div>

        {error ? (
          <p className="empty red" role="alert">
            Не удалось загрузить scorecard из /api/scorecard.
          </p>
        ) : !report || !summary ? (
          <p className="empty">
            {loading ? "Загружаем scorecard…" : "Нет данных scorecard."}
          </p>
        ) : (
          <>
            <div className="scorecardKpis">
              <div className="kpiCard">
                <span className="kpiLabel">
                  <ShieldCheck aria-hidden="true" />
                  Принято в книге
                </span>
                <strong className="kpiValue green">
                  {summary.accepted_in_book}
                </strong>
                <small>
                  Промеж. worker: <code>{summary.intermediate_workers_done}</code>{" "}
                  · Выпущено: <code>{summary.published}</code>
                </small>
              </div>

              <div className="kpiCard">
                <span className="kpiLabel">
                  <CheckCircle2 aria-hidden="true" />
                  1-й проход
                </span>
                <strong
                  className={"kpiValue " + firstPassTone(summary.first_pass_rate)}
                >
                  {formatScorecardRate(summary.first_pass_rate)}
                </strong>
                <small>
                  <code>
                    {summary.done_first_pass}/{summary.attributed_terminal}
                  </code>{" "}
                  задач
                  {summary.unattributed > 0
                    ? ` · без атрибуции: ${summary.unattributed}`
                    : ""}
                </small>
              </div>

              <div className="kpiCard">
                <span className="kpiLabel">
                  <Cpu aria-hidden="true" />
                  Исходы задач
                </span>
                <div className="statPairs">
                  <div className="statPair">
                    <span>Повтор</span>
                    <code className={summary.reworked > 0 ? "amber" : ""}>
                      {summary.reworked} (
                      {formatScorecardRate(summary.rework_rate)})
                    </code>
                  </div>
                  <div className="statPair">
                    <span>Сбой (0 повт.)</span>
                    <code
                      className={
                        summary.failed_without_rework > 0 ? "red" : ""
                      }
                    >
                      {summary.failed_without_rework} (
                      {formatScorecardRate(summary.failed_without_rework_rate)})
                    </code>
                  </div>
                  <div className="statPair">
                    <span>Остановлено</span>
                    <code>
                      {summary.stopped} (
                      {formatScorecardRate(summary.stopped_rate)})
                    </code>
                  </div>
                </div>
              </div>

              <div className="kpiCard">
                <span className="kpiLabel">
                  <Coins aria-hidden="true" />
                  Запуски и телеметрия
                </span>
                <div className="statPairs">
                  <div className="statPair">
                    <span>Запусков</span>
                    <code>{summary.total_runs}</code>
                  </div>
                  <div className="statPair">
                    <span>Токены</span>
                    <code className={"telemetryVal " + summaryTok!.status}>
                      {summaryTok!.text}
                    </code>
                  </div>
                  <div className="statPair">
                    <span>Стоимость</span>
                    <code className={"telemetryVal " + summaryCost!.status}>
                      {summaryCost!.text}
                    </code>
                  </div>
                </div>
              </div>
            </div>

            <div className="scorecardCompare">
              <CompareChip labelText="24h" summary={report.summary_24h} />
              <CompareChip labelText="7d" summary={report.summary_7d} />
            </div>
          </>
        )}
      </section>

      {report && (
        <section className="scorecardModelsSection">
          <div className="line wrap">
            <h2>
              Модели · <code className="queueCount">{report.models.length}</code>
            </h2>
            <small className="muted">
              Worker · Critic · Spec Critic · Arbiter
            </small>
          </div>
          {report.models.length ? (
            <div className="scorecardModels">
              {report.models.map((row) => (
                <ModelCard
                  key={`${row.provider}/${row.family}/${row.model}`}
                  row={row}
                />
              ))}
            </div>
          ) : (
            <p className="empty">За выбранный период запусков моделей нет</p>
          )}
        </section>
      )}
    </div>
  );
}
