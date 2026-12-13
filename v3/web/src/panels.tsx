import { useState, useLayoutEffect, useRef } from "react";
import { Search, Plus, ArrowUpRight, ChevronRight } from "lucide-react";
import {
  list,
  label,
  tone,
  title,
  dur,
  lanes,
  type Run,
  type Row,
} from "./model";
import { useUI, Switch, Empty, Status, mini } from "./main";
export { Timeline, Ledger, Detail, Diagnostics };
function Timeline({ machines }: { machines: boolean }) {
  const { s, project, open, clock } = useUI(),
    [machine, choose] = useState(""),
    tasks = list(s.Tasks).filter((t) => !project || project === t.Project),
    runs = list(s.Runs).filter(
      (r) =>
        tasks.some((t) => t.ID === r.Task) &&
        (!machine || r.Machine === machine),
    ),
    hosts = Object.keys(s.Hosts).sort(),
    start = Math.min(...runs.map((r) => r.Start), s.At - 60000),
    span = s.At - start;
  const groups = machines
    ? hosts
        .filter((h) => !machine || machine === h)
        .map((h) => ({ id: h, rows: runs.filter((r) => r.Machine === h) }))
    : tasks
        .map((t) => ({ id: t.ID, rows: runs.filter((r) => r.Task === t.ID) }))
        .filter((v) => v.rows.length);
  const axis = useRef<HTMLDivElement>(null),
    [width, size] = useState(240);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([entry]) =>
      size(Math.max(44, entry.contentRect.width)),
    );
    ro.observe(axis.current!);
    return () => ro.disconnect();
  }, []);
  const hit = (r: Run) => {
    const x = ((r.Start - start) * width) / span,
      length = Math.max(2, (((r.End || s.At) - r.Start) * width) / span),
      target = Math.max(44, length),
      left = Math.max(0, Math.min(width - target, x - (target - length) / 2));
    return {
      left,
      right: left + target,
      target,
      offset: Math.min(x - left, target - length),
      length,
    };
  };
  const run = (r: Run) => {
    const rect = hit(r);
    const host = s.Hosts[r.Machine]?.Runs?.[r.ID],
      name = `${r.Task} · ${machines ? s.Tasks?.[r.Task]?.Title : r.Machine} · ${label(r.Role)} · ${label(r.Status)}`;
    return (
      <button
        title={name}
        aria-label={name}
        className="runTarget"
        key={r.ID}
        onClick={() => open(r.Task)}
        style={{ left: rect.left, width: rect.target }}
      >
        <span
          className={
            "bar " +
            tone(r.Status) +
            (r.Rework ? " retry" : "") +
            (r.Limit ? " limit" : "")
          }
          style={{ left: rect.offset, width: rect.length }}
        >
          <span className="short">
            {machines
              ? r.Task
              : r.Limit
                ? "Ⅱ"
                : ((
                    {
                      "cloud-worker": "W",
                      "cloud-hub": "H",
                      "cloud-brain": "B",
                      laptop: "L",
                    } as Record<string, string>
                  )[r.Machine] ?? r.Machine.slice(0, 1))}
          </span>
          <span className="medium">
            {machines ? r.Task : r.Limit ? "Лимит" : r.Machine}
          </span>
          <span className="long">
            {r.Limit ? "Лимит" : r.Rework ? "↻ " : ""}{" "}
            {machines ? r.Task : r.Machine} · {label(r.Role)}{" "}
            {host && `${Math.round(host.CPU)}% · ${host.MiB} МиБ`}
          </span>
        </span>
      </button>
    );
  };
  return (
    <section>
      <div className="line">
        <h2>{machines ? "По узлам" : "По задачам"}</h2>
        <select
          aria-label="Машина"
          value={machine}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">Все машины</option>
          {hosts.map((h) => (
            <option key={h}>{h}</option>
          ))}
        </select>
      </div>
      <div className="track">
        <small>{machines ? "Узел" : "Задача"}</small>
        <div className="axis" ref={axis}>
          {[0, 1, 2, 3, 4].map((i) => (
            <code key={i}>{clock(start + (span * i) / 4)}</code>
          ))}
        </div>
      </div>
      {!machines && (
        <div className="hostKey">
          {hosts
            .filter((id) => runs.some((r) => r.Machine === id))
            .map((id) => (
              <small key={id}>
                <b>
                  {{
                    "cloud-worker": "W",
                    "cloud-hub": "H",
                    "cloud-brain": "B",
                    laptop: "L",
                  }[id] ?? id[0]}
                </b>{" "}
                {id}
              </small>
            ))}
        </div>
      )}
      {groups.length ? (
        groups.map(({ id, rows }) => {
          const h = s.Hosts[id],
            t = s.Tasks?.[id];
          return (
            <div className="track" key={id}>
              {machines ? (
                <div>
                  <b>{id}</b>
                  {h ? (
                    <>
                      <small>{h.Role}</small>
                      <small>ЦП · {Math.round(h.CPU)}%</small>
                      <small>Своб. {h.Free} МиБ</small>
                      <small>Диск · {Math.round(h.Disk)}%</small>
                    </>
                  ) : (
                    <small>Нет замера</small>
                  )}
                </div>
              ) : (
                <button className="taskName" onClick={() => open(id)}>
                  <code>{id}</code>
                  {t?.Title}
                </button>
              )}
              <div className="tracks">
                {lanes(rows, s.At, hit).map((l) => (
                  <div key={l[0].ID} className="lane">
                    {l.map(run)}
                  </div>
                ))}
                {machines && (
                  <small>
                    {h
                      ? `Прочие процессы · ${Math.round(h.Other)}%`
                      : "Нет замера"}
                  </small>
                )}
              </div>
            </div>
          );
        })
      ) : (
        <Empty />
      )}
      <div className="line wrap">
        {["running", "done", "fail", "rework", "rate_limited"].map((v) => (
          <Status key={v} status={v} />
        ))}
      </div>
    </section>
  );
}
const lenses = {
  Tasks: "Задачи",
  Requests: "Просьбы",
  Words: "Слова",
  Questions: "Вопросы",
  Decisions: "Решения",
} as const;
function Ledger({ filter }: { filter: (p: string) => void }) {
  const { s, project, open, name } = useUI(),
    [lens, setLens] = useState<keyof typeof lenses>("Tasks"),
    [view, setView] = useState("Список"),
    [show, setShow] = useState("Все"),
    [query, search] = useState(""),
    [state, setState] = useState("");
  const entities = list<Row>(s[lens]).map((r) => ({
    ...r,
    Project:
      r.Project ||
      s.Tasks?.[r.Task ?? ""]?.Project ||
      s.Requests?.[r.Request ?? ""]?.Project ||
      "",
    Status: r.Status || lenses[lens],
  }));
  const rows = entities.filter(
    (r) =>
      (!project || r.Project === project) &&
      (!state || r.Status === state) &&
      (show === "Все" ||
        !["done", "stopped", "answered", "cancelled", "auto_accepted"].includes(
          r.Status,
        )) &&
      `${r.ID} ${title(r)}`.toLowerCase().includes(query.toLowerCase()),
  );
  const row = (r: Row) => (
    <button className="row" key={r.ID} onClick={() => open(r.ID)}>
      <code>{r.ID}</code>
      <span>
        <b>{title(r)}</b>
        <small>{name(r.Project)}</small>
      </span>
      <Status status={r.Status} />
      <ChevronRight />
    </button>
  );
  return (
    <div className="ledger">
      <aside>
        <select
          className="lensPick"
          aria-label="Сущность"
          value={lens}
          onChange={(e) => {
            setLens(e.target.value as keyof typeof lenses);
            setState("");
          }}
        >
          {(Object.keys(lenses) as (keyof typeof lenses)[]).map((k) => (
            <option key={k} value={k}>
              {lenses[k]} · {list<Row>(s[k]).length}
            </option>
          ))}
        </select>
        <div className="lenses">
          {(Object.keys(lenses) as (keyof typeof lenses)[]).map((k) => (
            <button
              aria-pressed={lens === k}
              key={k}
              onClick={() => {
                setLens(k);
                setState("");
              }}
            >
              {lenses[k]} <code>{list<Row>(s[k]).length}</code>
            </button>
          ))}
        </div>
        <div className="wide">
          <h3>Проекты по важности</h3>
          {[
            "",
            ...list(s.Projects)
              .sort((a, b) => a.Rank - b.Rank)
              .map((p) => p.ID),
          ].map((p) => (
            <button
              aria-pressed={p === project}
              key={p}
              onClick={() => filter(p)}
            >
              {name(p) || "Все проекты"}{" "}
              <code>
                {entities.filter((r) => !p || r.Project === p).length}
              </code>
            </button>
          ))}
        </div>
      </aside>
      <section>
        <div className="line wrap">
          <Switch
            options={["Список", "Доска", "Путь"]}
            value={view}
            change={setView}
          />
          {!mini && (
            <button
              aria-label="Новая просьба"
              className="key"
              onClick={() => open("new")}
            >
              <Plus />
              <span className="wide">Новая просьба</span>
            </button>
          )}
        </div>
        <div className="line wrap">
          <Switch options={["Все", "Активные"]} value={show} change={setShow} />
          <label className="search">
            <Search />
            <input
              type="search"
              aria-label="Поиск"
              placeholder="Поиск"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </label>
          <select
            aria-label="Статус"
            value={state}
            onChange={(e) => setState(e.target.value)}
          >
            <option value="">Все статусы</option>
            {[...new Set(entities.map((r) => r.Status))].map((v) => (
              <option value={v} key={v}>
                {label(v)}
              </option>
            ))}
          </select>
        </div>
        {!rows.length ? (
          <Empty />
        ) : view === "Список" ? (
          rows.map(row)
        ) : view === "Доска" ? (
          <div className="board">
            {Object.entries(Object.groupBy(rows, (r) => r.Status)).map(
              ([st, rs]) => (
                <div key={st}>
                  <h3 className={tone(st)}>
                    {label(st)} · {rs?.length}
                  </h3>
                  {rs?.map((r) => (
                    <button
                      key={r.ID}
                      className="entry"
                      onClick={() => open(r.ID)}
                    >
                      <code>
                        {r.ID}
                        {s.Tasks?.[r.ID] && ` · P${s.Tasks[r.ID].Priority}`}
                      </code>
                      <b>{title(r)}</b>
                      <small>{name(r.Project)}</small>
                    </button>
                  ))}
                </div>
              ),
            )}
          </div>
        ) : (
          <div className="path">
            {rows
              .sort(
                (a, b) => (a.Created || a.At || 0) - (b.Created || b.At || 0),
              )
              .map((r) => (
                <div key={r.ID}>
                  <small>
                    {[
                      r.Request,
                      r.Task,
                      r.Question,
                      ...(s.Tasks?.[r.ID]?.Deps ?? []),
                    ]
                      .filter(Boolean)
                      .join(" → ")}{" "}
                    → {r.ID}
                  </small>
                  {row(r)}
                </div>
              ))}
          </div>
        )}
      </section>
    </div>
  );
}
function Tests({ runs }: { runs: Run[] }) {
  const { s } = useUI(),
    files = list(s.Checks)
      .filter((f) => runs.some((r) => r.ID === f.Run))
      .sort((a, b) => b.MiB - a.MiB);
  return (
    <>
      <h3>Проверки по файлам</h3>
      {files.length ? (
        <table>
          <thead>
            <tr>
              <th>Файл · итог</th>
              <th>Время</th>
              <th>ЦП, мс</th>
              <th>МиБ</th>
            </tr>
          </thead>
          <tbody>
            {files.map((f) => (
              <tr key={f.ID}>
                <td>
                  {f.Path}
                  <small>
                    {f.Passed} ✓ · {f.Failed} × · {f.Skipped} — · код {f.Exit}
                  </small>
                  <span className="red">{f.Failure}</span>
                </td>
                <td>{dur(f.Duration)}</td>
                <td>{f.CPU}</td>
                <td>{f.MiB}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <Empty />
      )}
    </>
  );
}
function Detail({ id }: { id: string }) {
  const { s, clock, name, write, open } = useUI(),
    r = [
      ...list<Row>(s.Tasks),
      ...list(s.Requests),
      ...list(s.Words),
      ...list(s.Questions),
      ...list(s.Decisions),
    ].find((v) => v.ID === id),
    t = s.Tasks?.[id],
    runs = list(s.Runs)
      .filter((a) => a.Task === id)
      .sort((a, b) => b.Start - a.Start),
    [error, setError] = useState(false),
    fresh = id === "new",
    q = s.Questions?.[id];
  if (!r && !fresh) return <Empty />;
  return (
    <div className="pad stack">
      {r && (
        <>
          <h2>{title(r)}</h2>
          <p>
            {[
              r.Outcome || name(r.Project),
              r.Status && label(r.Status),
              r.SHA?.slice(0, 7),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </>
      )}
      {t && (
        <>
          <div className="line">
            <span>Возвраты · {t.Rework}</span>
            <b className={t.Verified ? "green" : ""}>{label(t.Release)}</b>
          </div>
          <p>{t.Feedback}</p>
          <h3>Запуски</h3>
          {runs.length ? (
            runs.map((a) => (
              <div className="fact" key={a.ID}>
                <b>
                  {clock(a.Start)} · {label(a.Role)} · {a.Machine}
                </b>
                <p>
                  {a.Model} · {dur((a.End || s.At) - a.Start)} ·{" "}
                  {label(a.Status)}
                </p>
                {s.Hosts[a.Machine]?.Runs?.[a.ID] && (
                  <p>
                    ЦП {s.Hosts[a.Machine]!.Runs[a.ID].CPU.toFixed(1)}% ·{" "}
                    {s.Hosts[a.Machine]!.Runs[a.ID].MiB} МиБ
                  </p>
                )}
                <span className={tone(a.Status)}>
                  {a.Verdict !== "DONE" && label(a.Verdict)} {a.Error}
                </span>
              </div>
            ))
          ) : (
            <Empty />
          )}
          <Tests runs={runs} />
          <h3>Слова и решения</h3>
          {[...list(s.Words), ...list(s.Questions), ...list(s.Decisions)]
            .filter(
              (v) => v.Task === id || (!v.Task && v.Request === t.Request),
            )
            .map((v) => (
              <button key={v.ID} onClick={() => open(v.ID)}>
                {v.ID} · {title(v)} <ArrowUpRight />
              </button>
            ))}
        </>
      )}
      {(fresh || q?.Status === "open") &&
        (s.Writable ? (
          <form
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault();
              const values = Object.fromEntries(new FormData(e.currentTarget));
              try {
                await write(
                  fresh ? "request" : "answer",
                  fresh
                    ? values
                    : {
                        ID: id,
                        SHA: q?.SHA,
                        Choice: Number(values.Choice),
                        Reason: values.Reason,
                      },
                );
              } catch {
                setError(true);
              }
            }}
          >
            {fresh ? (
              <>
                <label>
                  Проект
                  <select name="Project">
                    {list(s.Projects).map((p) => (
                      <option key={p.ID} value={p.ID}>
                        {p.Name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Просьба
                  <textarea required name="Text" />
                </label>
                <label>
                  Результат
                  <input required name="Outcome" />
                </label>
              </>
            ) : (
              <>
                <label>
                  Выбор
                  <select name="Choice">
                    {q?.Options?.map((o, i) => (
                      <option key={i} value={i}>
                        {o.Text}
                        {o.Recommended ? " · рекомендуется" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Обоснование
                  <textarea name="Reason" required />
                </label>
              </>
            )}
            <button className="key">Записать в книгу</button>
            {error && <p role="alert">Запись отклонена. Проверьте данные.</p>}
          </form>
        ) : (
          <p>
            Только просмотр. Для записи нужен доступ владельца и текущий момент.
          </p>
        ))}
    </div>
  );
}
function Diagnostics({
  from,
  setFrom,
}: {
  from: number | "7d";
  setFrom: (n: number | "7d") => void;
}) {
  const { s, clock } = useUI(),
    d = s.Diagnostics,
    week = from === "7d",
    custom = typeof from === "number" && from > 0 && from < s.At,
    start = week ? s.At - 604800000 : custom ? from : s.At - 86400000;
  return (
    <div className="pad stack">
      <div className="flex gap-2">
        <Switch
          options={["24 часа", "7 дней"]}
          value={week ? "7 дней" : custom ? "" : "24 часа"}
          change={(v) => setFrom(v === "24 часа" ? 0 : "7d")}
        />
      </div>
      <label>
        Начало периода · местное время
        <input
          type="datetime-local"
          value={new Date(start - new Date(start).getTimezoneOffset() * 60000)
            .toISOString()
            .slice(0, 16)}
          onChange={(e) => {
            const t = new Date(e.target.value).getTime();
            if (t < s.At) setFrom(t);
          }}
        />
      </label>
      <h3>Время без двойного учёта</h3>
      {Object.entries({
        Work: "Работа",
        Check: "Проверка",
        Both: "Работа и проверка одновременно",
        Rework: "Переделка",
        Wait: "Ожидание",
      }).map(([k, v]) => (
        <div key={k}>
          <div className="flex justify-between">
            <span>{v}</span>
            <code>{dur(d[k])}</code>
          </div>
          <meter
            className={k}
            value={d[k]}
            max={Math.max(1, d.Work + d.Check + d.Both + d.Rework + d.Wait)}
          />
        </div>
      ))}
      {Object.entries({
        Limits: "Лимиты за сутки",
        Stops: "Остановки за 24 ч",
        Misses: "Пропуски по расписанию",
        Repeats: "Повторные тревоги",
        Deviations: "Отклонения от очереди",
      }).map(([k, v]) => (
        <div key={k} className="flex justify-between">
          {week || custom ? v.split(" за ")[0] : v}
          <code>{d[k]}</code>
        </div>
      ))}
      <div className="flex justify-between">
        Сигнал диспетчера{" "}
        <code>{d.Heartbeat ? clock(d.Heartbeat) : "Нет сигнала"}</code>
      </div>
      <Tests
        runs={list(s.Runs).filter(
          (r) => (r.End || s.At) > start && r.Start <= s.At,
        )}
      />
    </div>
  );
}
