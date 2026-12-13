export type Row = {
  ID: string;
  Project: string;
  Task?: string;
  Request?: string;
  Title?: string;
  Text?: string;
  Reason?: string;
  Status: string;
  SHA: string;
  At?: number;
  Created?: number;
  Outcome?: string;
  Options?: { Text: string; Recommended: boolean }[];
  Auto?: number;
  Question?: string;
};
export type Task = Row & {
  Title: string;
  Deps: string[] | null;
  Role: string;
  Priority: number;
  Rework: number;
  Release: string;
  Verified: string;
  Feedback: string;
  Created: number;
};
export type Run = {
  ID: string;
  Task: string;
  Role: string;
  Machine: string;
  Model: string;
  Family: string;
  Status: string;
  Start: number;
  End: number;
  Attempt: number;
  Rework: boolean;
  Limit: boolean;
  Verdict: string;
  Error: string;
  SHA: string;
};
export type Check = {
  ID: string;
  Run: string;
  Path: string;
  Duration: number;
  CPU: number;
  MiB: number;
  Passed: number;
  Failed: number;
  Skipped: number;
  Failure: string;
  Exit: number;
};
export type Candidate = {
  ID: string;
  Rank: number;
  Priority: number;
  Boost: string;
  Recovery: boolean;
  Needs: string[] | null;
  Blocked: string;
};
export type Host = {
  CPU: number;
  Free: number;
  Disk: number;
  Other: number;
  Role: string;
  Runs: Record<string, { CPU: number; MiB: number }>;
};
export type Project = { Name: string; ID: string; Rank: number };
export type Mark = { At: number; Kind: string; ID: string };
export type State = {
  At: number;
  Queue: Candidate[] | null;
  History?: Mark[];
  Projects?: Record<string, Project>;
  Tasks?: Record<string, Task>;
  Requests?: Record<string, Row>;
  Questions?: Record<string, Row>;
  Words?: Record<string, Row>;
  Decisions?: Record<string, Row>;
  Runs?: Record<string, Run>;
  Checks?: Record<string, Check>;
  Queues?: Record<string, { At: number; Expected: string; Chosen: string }>;
  Hosts: Record<string, Host | null>;
  Quota: Record<string, number> | null;
  Slots: number;
  Free: number;
  Diagnostics: Record<string, number>;
  Writable: boolean;
  Demo: boolean;
};
export const list = <T>(items?: Record<string, T> | null) =>
  Object.values(items ?? {});
export const labels: Record<string, string> = {
  running: "В работе",
  done: "Готово",
  ok: "Готово",
  queued: "В очереди",
  checking: "Проверка",
  reviewing: "Приёмка",
  arbitrating: "Арбитраж",
  waiting_owner: "Ждёт ответа",
  waiting_deps: "Ожидание",
  failed: "Ошибка",
  fail: "Ошибка",
  rework: "Повтор",
  stopped: "Остановлено",
  timeout: "Таймаут",
  rate_limited: "Лимит",
  active: "Активна",
  open: "Открыт",
  answered: "Отвечено",
  auto_accepted: "Автовыбор",
  intake: "На входе",
  planning: "Планируется",
  blocked: "Заблокировано",
  cancelled: "Отменено",
  teamlead: "Тимлид",
  check: "Проверка",
  worker: "Исполнитель",
  critic: "Приёмка",
  arbiter: "Арбитраж",
  release: "Выпуск",
  releasing: "Выпуск",
  recovery: "Восстановление",
  decision: "Решение",
  auth: "Доступ",
  red_stop: "Стоп",
  APPROVE: "Одобрено",
  REQUEST_CHANGES: "На доработку",
  DEADLOCK: "Разногласие",
  slots: "Нет мест",
  ram: "Мало памяти",
  stop: "Пауза",
  writer: "Ветка занята",
  proof: "Нет доказательств",
  shadow: "Только просмотр",
  unverified: "Выпуск не подтверждён",
  verified_in_book: "Выпуск подтверждён в книге",
  not_required: "Без выпуска",
  recorded: "Выпуск записан",
  merge_only: "Только слияние",
};
export const label = (s: string) => labels[s] ?? s;
export const dur = (ms: number) =>
  ms < 1000
    ? `${ms} мс`
    : ms < 60000
      ? `${Math.floor(ms / 1000)} с`
      : ms < 3600000
        ? `${Math.floor(ms / 60000)} мин`
        : `${Math.floor(ms / 3600000)} ч ${Math.floor(ms / 60000) % 60} мин`;
export const title = (r: Row) => r.Title || r.Text || r.Reason || r.ID;
export const tone = (s: string) =>
  ["done", "ok", "answered", "auto_accepted"].includes(s)
    ? "green"
    : ["failed", "fail", "timeout", "rework", "rate_limited"].includes(s)
      ? "red"
      : [
            "running",
            "checking",
            "reviewing",
            "waiting_owner",
            "arbitrating",
            "open",
            "releasing",
          ].includes(s)
        ? "amber"
        : "muted";
export function layers(tasks: Task[]) {
  const pending = new Set(tasks.map((t) => t.ID)),
    cols: Task[][] = [];
  while (pending.size) {
    const next = tasks.filter(
      (t) => pending.has(t.ID) && !t.Deps?.some((d) => pending.has(d)),
    );
    if (!next.length) {
      cols.push(tasks.filter((t) => pending.has(t.ID)));
      break;
    }
    cols.push(next);
    next.forEach((t) => pending.delete(t.ID));
  }
  return cols;
}
export function lanes(
  runs: Run[],
  end: number,
  hit?: (r: Run) => { left: number; right: number },
) {
  const lines: Run[][] = [];
  for (const run of runs.toSorted((a, b) => a.Start - b.Start)) {
    const l = lines.find((a) =>
      hit
        ? hit(a.at(-1)!).right <= hit(run).left
        : (a.at(-1)!.End || end) <= run.Start,
    );
    if (l) l.push(run);
    else lines.push([run]);
  }
  return lines;
}
