import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  Workflow,
  ListOrdered,
  Server,
  ChartGantt,
  BookOpen,
  Moon,
  Sun,
  SlidersHorizontal,
  Play,
  Pause,
  ChevronLeft,
  ChevronRight,
  History,
  Radio,
  Flag,
  HelpCircle,
  Activity,
  X,
  CornerDownRight,
  Download,
} from "lucide-react";
import {
  list,
  label,
  dur,
  tone,
  layers,
  type State,
  type Task,
  type Mark,
} from "./model";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/cyrillic-400.css";
import "@fontsource/ibm-plex-sans/cyrillic-600.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/cyrillic-400.css";
import "./style.css";
import { Timeline, Ledger, Detail, Diagnostics } from "./panels";
export { useUI, mini, Switch, Empty, Status };
const tabs = {
  map: ["Схема", Workflow],
  queue: ["Очередь", ListOrdered],
  machines: ["Машины", Server],
  gantt: ["Гант", ChartGantt],
  book: ["Книга", BookOpen],
} as const;
type Page = keyof typeof tabs;
const pages = Object.keys(tabs) as Page[],
  url = new URL(location.href),
  mini = url.pathname.startsWith("/miniapp/"),
  init = new URLSearchParams(url.hash.slice(1)).get("tgWebAppData") ?? "";
if (mini) history.replaceState(null, "", url.pathname + url.search);
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});
const initial = url.searchParams.get("page") || localStorage.start;
function pref(name: string, fallback: string): [string, (v: string) => void] {
  const [v, set] = useState(localStorage.getItem(name) ?? fallback);
  return [
    v,
    (n) => {
      localStorage.setItem(name, n);
      set(n);
    },
  ];
}
import { Switch, Status } from "./controls";
function Dialog({
  name,
  close,
  children,
}: {
  name: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!,
      opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={name}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <article>
        <div className="line sticky top-0">
          <h2>{name}</h2>
          <button onClick={close} aria-label="Закрыть">
            <X />
          </button>
        </div>
        {children}
      </article>
    </dialog>
  );
}
function Empty({ children = "Нет записей" }: { children?: ReactNode }) {
  return <p className="empty">{children}</p>;
}
const Context = createContext<UI>(null!);
type UI = {
  s: State;
  pro: boolean;
  project: string;
  open: (id: string) => void;
  clock: (t: number) => string;
  name: (id: string) => string;
  write: (path: string, body: object) => Promise<void>;
};
const useUI = () => useContext(Context);
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <App />
  </QueryClientProvider>,
);
function App() {
  const [page, setPage] = useState<Page>(
      pages.includes(initial as Page) ? (initial as Page) : "map",
    ),
    [theme, setTheme] = pref("theme", "graphite"),
    [mode, setMode] = pref("mode", "Простой"),
    [zone, setZone] = pref("zone", "UTC"),
    [size, setSize] = pref("size", "100"),
    [start, setStart] = pref("start", "map"),
    [data, setData] = useState(url.searchParams.get("mode") || ""),
    [token, setToken] = useState(""),
    [id, open] = useState(""),
    [project, filter] = useState(""),
    [at, seek] = useState(
      Math.max(0, Date.parse(url.searchParams.get("at") ?? "") || 0),
    ),
    [playing, play] = useState(false),
    [from, setFrom] = useState<number | "7d">(0);
  const pro = mode === "Pro",
    auth = mini ? "tma " + init : token ? "Bearer " + token : "",
    headers: Record<string, string> = auth ? { Authorization: auth } : {},
    api = (path: string, time = 0) =>
      `${mini ? "/miniapp" : ""}/api/${path}?${[data ? "mode=" + encodeURIComponent(data) : "", time ? "at=" + new Date(time).toISOString() : "", path !== "state" ? "" : from === "7d" ? "window=7d" : from && from < (time || Date.now()) ? "from=" + new Date(from).toISOString() : ""].filter(Boolean).join("&")}`;
  const fetchState = async (t: number) => {
    const r = await fetch(api("state", t), { headers });
    if (!r.ok) throw Error();
    return (await r.json()) as State;
  };
  const live = useQuery({
      queryKey: ["state", data, from],
      queryFn: () => fetchState(0),
      refetchInterval: mini || data === "live" ? 15000 : false,
    }),
    past = useQuery({
      queryKey: ["past", at, data, from],
      queryFn: () => fetchState(at),
      enabled: !!at,
    }),
    s =
      (mini || data === "live") && (live.isError || (at && past.isError))
        ? undefined
        : at
          ? past.data
          : live.data,
    marks = live.data?.History ?? [],
    idx = at ? marks.findLastIndex((m) => m.At <= at) : marks.length - 1;
  useEffect(() => {
    if (!data && live.data) {
      setData(live.data.Demo ? "demo" : "live");
      return;
    }
    if (mini) return;
    if (data === "demo") {
      const events = new EventSource(api("events"));
      events.onmessage = () => void live.refetch();
      return () => events.close();
    }
    if (data !== "live" || !auth) return;
    // EventSource cannot send the owner header. Never attach it to the URL.
    const stream = new AbortController();
    void (async () => {
      while (!stream.signal.aborted) {
        try {
          const res = await fetch(api("events"), {
            headers,
            signal: stream.signal,
          });
          if (!res.ok || !res.body) return;
          const reader = res.body.getReader();
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            void live.refetch({ cancelRefetch: false });
          }
        } catch {
          if (stream.signal.aborted) return;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    })();
    return () => stream.abort();
  }, [data, live.data?.Demo, auth, from]);
  useEffect(() => {
    if (!playing) return;
    const next = marks[idx + 1];
    if (!next) {
      play(false);
      return;
    }
    const timer = setTimeout(() => seek(next.At), 700);
    return () => clearTimeout(timer);
  }, [playing, idx, marks]);
  useEffect(() => {
    const u = new URL(location.href);
    if (at) u.searchParams.set("at", new Date(at).toISOString());
    else u.searchParams.delete("at");
    if (data) u.searchParams.set("mode", data);
    history.replaceState(null, "", u);
  }, [at, data]);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.size = size;
  }, [theme, size]);
  useEffect(() => {
    const u = new URL(location.href);
    u.searchParams.set("page", page);
    history.replaceState(null, "", u);
    scrollTo(0, 0);
  }, [page]);
  const clock = (t: number) =>
      new Date(t).toLocaleTimeString("ru", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: zone,
      }),
    name = (id: string) => {
      const p = s?.Projects?.[id];
      return p ? `№${p.Rank}  ${p.Name}` : id;
    };
  const write = async (path: string, body: object) => {
    if (!s?.Writable || at || mini) throw Error();
    const res = await fetch(api(path), {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error();
    await live.refetch();
    open("");
  };
  const close = () => open(""),
    go = (n: number) => {
      seek(marks[n]?.At ?? 0);
      play(false);
      open("");
    };
  const changeData = (v: string) => {
    setData(v);
    go(-1);
    filter("");
    setFrom(0);
  };
  const download = async () => {
    const res = await fetch(api("snapshot", at), { headers });
    if (!res.ok) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = "darkfactory.html";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <>
      <header>
        <div className="brand">
          <i />
          <b>Darkfactory</b>
          <span>{data === "demo" ? "Демо" : "Книга"}</span>
        </div>
        <nav className="switch">
          {pages.map((p) => {
            const [name, Icon] = tabs[p];
            return (
              <button
                key={p}
                aria-current={p === page ? "page" : undefined}
                onClick={() => setPage(p)}
              >
                <Icon />
                {name}
              </button>
            );
          })}
        </nav>
        <div className="tools">
          <Switch options={["Простой", "Pro"]} value={mode} change={setMode} />
          <button
            aria-label="Сменить тему"
            onClick={() => setTheme(theme === "light" ? "graphite" : "light")}
          >
            {theme === "light" ? <Moon /> : <Sun />}
          </button>
          <button aria-label="Настройки" onClick={() => open("settings")}>
            <SlidersHorizontal />
          </button>
        </div>
      </header>
      {id === "settings" && (
        <Dialog name="Настройки" close={close}>
          <div className="pad stack">
            <label>
              Стартовый экран
              <select value={start} onChange={(e) => setStart(e.target.value)}>
                {pages.map((p) => (
                  <option key={p} value={p}>
                    {tabs[p][0]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Размер текста
              <Switch
                options={["A−", "100%", "A+"]}
                value={size === "90" ? "A−" : size === "110" ? "A+" : "100%"}
                change={(v) =>
                  setSize(v === "A−" ? "90" : v === "A+" ? "110" : "100")
                }
              />
            </label>
            <label>
              Часовой пояс
              <select value={zone} onChange={(e) => setZone(e.target.value)}>
                {[
                  "UTC",
                  "Europe/Minsk",
                  "Europe/Moscow",
                  "Asia/Tbilisi",
                  "Asia/Almaty",
                ].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </label>
            <Switch
              value={data === "demo" ? "Демо" : "Рабочие данные"}
              options={["Демо", "Рабочие данные"]}
              change={(v) => changeData(v === "Демо" ? "demo" : "live")}
            />
            {!mini && (
              <>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setToken(String(new FormData(e.currentTarget).get("key")));
                    client.clear();
                    close();
                  }}
                >
                  <label>
                    Ключ владельца
                    <input name="key" type="password" autoComplete="off" />
                  </label>
                  <button className="key">Применить</button>
                </form>
                {s && (
                  <button onClick={download}>
                    <Download /> HTML-срез
                  </button>
                )}
              </>
            )}
          </div>
        </Dialog>
      )}
      {!s ? (
        <Empty>
          {(at ? past : live).isError
            ? "Нет доступа к книге. Проверьте источник и ключ владельца."
            : "Загружаем книгу…"}
        </Empty>
      ) : (
        <Context.Provider value={{ s, pro, project, open, clock, name, write }}>
          <main>
            <div className="heading">
              <h1>{tabs[page][0]}</h1>
              <div className="tools">
                {pro && (
                  <button
                    className="key"
                    aria-label="Диагностика"
                    onClick={() => open("diag")}
                  >
                    <Activity />
                    <span className="wide">Диагностика</span>
                  </button>
                )}
                <select
                  aria-label="Проект"
                  value={project}
                  onChange={(e) => filter(e.target.value)}
                >
                  <option value="">Все проекты</option>
                  {list(s.Projects)
                    .sort((a, b) => a.Rank - b.Rank)
                    .map((p) => (
                      <option key={p.ID} value={p.ID}>
                        {name(p.ID)}
                      </option>
                    ))}
                </select>
              </div>
            </div>
            <Transport
              {...{ marks, idx, playing, go, at }}
              toggle={() => {
                if (!playing && idx === marks.length - 1) go(0);
                play(!playing);
              }}
            />
            {page === "map" ? (
              <MapView />
            ) : page === "queue" ? (
              <Queue />
            ) : page === "book" ? (
              <Ledger filter={filter} />
            ) : (
              <Timeline machines={page === "machines"} />
            )}
          </main>
          {id === "diag" ? (
            <Dialog name="Диагностика" close={close}>
              <Diagnostics {...{ from, setFrom }} />
            </Dialog>
          ) : id && id !== "settings" ? (
            <Dialog name={id === "new" ? "Новая просьба" : id} close={close}>
              <Detail id={id} />
            </Dialog>
          ) : null}
        </Context.Provider>
      )}
    </>
  );
}
function Transport({
  marks,
  idx,
  playing,
  go,
  toggle,
  at,
}: {
  marks: Mark[];
  idx: number;
  playing: boolean;
  go: (n: number) => void;
  toggle: () => void;
  at: number;
}) {
  const { s, clock } = useUI(),
    fail = marks.findLastIndex((m) =>
      ["rework", "fail", "timeout", "failure"].includes(m.Kind),
    );
  return (
    <section className="transport">
      <button
        className="play key"
        disabled={marks.length < 2}
        aria-label={playing ? "Пауза" : "Воспроизвести"}
        onClick={toggle}
      >
        {playing ? <Pause /> : <Play />}
      </button>
      <button aria-label="Назад" disabled={idx < 1} onClick={() => go(idx - 1)}>
        <ChevronLeft />
      </button>
      <code>{clock(s.At)}</code>
      <button
        aria-label="Вперёд"
        disabled={idx >= marks.length - 1}
        onClick={() => go(idx + 1)}
      >
        <ChevronRight />
      </button>
      <input
        aria-label="История"
        type="range"
        min="0"
        max={Math.max(0, marks.length - 1)}
        value={Math.max(0, idx)}
        onChange={(e) => go(+e.target.value)}
      />
      <button aria-label="К сбою" disabled={fail < 0} onClick={() => go(fail)}>
        <History />
        <span className="wide">К сбою</span>
      </button>
      <button
        aria-label="Сейчас"
        className={!at ? "green" : ""}
        onClick={() => go(-1)}
      >
        <Radio />
        <span className="wide">Сейчас</span>
      </button>
    </section>
  );
}

function MapView() {
  const { s, project, name, open } = useUI(),
    [selected, select] = useState(""),
    requests = list(s.Requests).filter(
      (r) => !project || r.Project === project,
    ),
    r = requests.find((r) => r.ID === selected) ?? requests[0],
    tasks = list(s.Tasks).filter((t) => t.Request === r?.ID),
    cols = layers(tasks),
    tall = Math.max(1, ...cols.map((c) => c.length)),
    ref = useRef<HTMLDivElement>(null),
    [paths, setPaths] = useState<string[]>([]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const draw = () => {
      const base = el.getBoundingClientRect(),
        next: string[] = [];
      for (const t of tasks) {
        const target = document.getElementById(t.ID)?.getBoundingClientRect();
        for (const d of t.Deps ?? []) {
          const src = document.getElementById(d)?.getBoundingClientRect();
          if (!src || !target) continue;
          const x = src.right - base.left,
            y = src.top + src.height / 2 - base.top,
            a = target.left - base.left,
            b = target.top + target.height / 2 - base.top,
            m = (x + a) / 2;
          next.push(`M${x} ${y} C${m} ${y} ${m} ${b} ${a} ${b}`);
        }
      }
      setPaths(next);
    };
    const obs = new ResizeObserver(draw);
    obs.observe(el);
    draw();
    return () => obs.disconnect();
  }, [s, r?.ID]);
  if (!r) return <Empty />;
  const card = (t: Task, small = false) => {
    const runs = list(s.Runs).filter((a) => a.Task === t.ID),
      time = runs.reduce((v, a) => v + (a.End || s.At) - a.Start, 0);
    return (
      <button
        id={small ? undefined : t.ID}
        key={t.ID}
        className={"node key " + tone(t.Status)}
        onClick={() => open(t.ID)}
      >
        <span className="flex items-center gap-2">
          <i className={"led " + tone(t.Status)} />
          <code>{t.ID}</code>
          <span className="priority">
            <Flag />
            {t.Priority}
          </span>
        </span>
        <strong>{t.Title}</strong>
        <span className="meta">
          {label(t.Role)}
          {time ? " · " + dur(time) : ""}
        </span>
        <Status status={t.Status} />
      </button>
    );
  };
  return (
    <section>
      <div className="line wrap">
        <div>
          <small>
            {name(r.Project)} · {r.ID}
          </small>
          <h2>{r.Title}</h2>
          <p>{r.Outcome}</p>
        </div>
        <select
          aria-label="Просьба"
          value={r.ID}
          onChange={(e) => select(e.target.value)}
        >
          {requests.map((a) => (
            <option key={a.ID} value={a.ID}>
              {a.ID} · {a.Title}
            </option>
          ))}
        </select>
      </div>
      {tasks.length ? (
        <>
          <div className="circuit">
            <div
              className="diagram"
              ref={ref}
              style={{
                minHeight: `calc(${tall} * var(--pitch))`,
                minWidth: `calc(${cols.length} * var(--span))`,
              }}
            >
              <svg aria-hidden="true">
                {paths.map((p, i) => (
                  <path d={p} key={i} />
                ))}
              </svg>
              {cols.map((c) => (
                <div className="column" key={c[0].ID}>
                  {c.map((t) => card(t))}
                </div>
              ))}
            </div>
          </div>
          <div className="mobileList">{tasks.map((t) => card(t, true))}</div>
          <div className="line">
            <span>
              Готово · {tasks.filter((t) => t.Status === "done").length} из{" "}
              {tasks.length}
            </span>
            <span className="muted">Этапы · {cols.length}</span>
          </div>
        </>
      ) : (
        <Empty>Задачи ещё не запланированы</Empty>
      )}
    </section>
  );
}
function Queue() {
  const { s, name, project, open, pro, clock } = useUI(),
    [help, show] = useState(false),
    rows = (s.Queue ?? []).filter(
      (r) => !project || s.Tasks?.[r.ID].Project === project,
    ),
    dev = list(s.Queues).filter((q) => q.Chosen !== q.Expected);
  return (
    <>
      {pro && (
        <section className="line wrap">
          <b>Мест · {s.Slots || "—"}</b>Свободно · {s.Free || "—"} МиБ{" "}
          {list(s.Quota).length
            ? Object.entries(s.Quota!).map(([k, v]) => (
                <span key={k}>
                  {k} · {v}%
                </span>
              ))
            : "Квота неизвестна"}
        </section>
      )}
      {[false, true].map((dep) => {
        const group = rows.filter((v) => !!v.Needs?.length === dep);
        return (
          <section key={String(dep)}>
            <div className="line">
              <h2>
                {dep ? "Зависимости" : "Кандидаты на запуск"} · {group.length}
              </h2>
              {!dep && (
                <button
                  aria-label="Как выбирают"
                  onClick={() => show(!help)}
                  aria-expanded={help}
                >
                  <HelpCircle />
                  <span className="wide">Как выбирают</span>
                </button>
              )}
            </div>
            {!dep && help && (
              <p className="pad">
                Сначала подтверждённое восстановление, затем приоритет с учётом
                зависимостей, ранг проекта, время и номер. Запуск требует
                свободной памяти, места и ветки.
              </p>
            )}
            {group.length ? (
              group.map((v) => {
                const t = s.Tasks![v.ID];
                return (
                  <button
                    className="row queueItem"
                    key={t.ID}
                    onClick={() => open(t.ID)}
                  >
                    <code>{dep ? <CornerDownRight /> : `${v.Rank}.`}</code>
                    <span>
                      <b>
                        {t.ID} · {t.Title}
                      </b>
                      <small>{name(t.Project)}</small>
                    </span>
                    <span className="amber">
                      {dep
                        ? "← " + v.Needs?.join(", ")
                        : v.Recovery
                          ? "Восстановление"
                          : v.Boost
                            ? "Поднята для " + v.Boost
                            : label(v.Blocked)}
                    </span>
                    <code>P{v.Priority}</code>
                    <ChevronRight />
                  </button>
                );
              })
            ) : (
              <Empty />
            )}
          </section>
        );
      })}
      {pro && (
        <section>
          <h2 className="line">Отклонения от очереди</h2>
          {dev.length ? (
            dev.map((q) => (
              <p key={q.At}>
                {clock(q.At)} · {q.Chosen} вместо {q.Expected}
              </p>
            ))
          ) : (
            <Empty>Отклонений нет</Empty>
          )}
        </section>
      )}
    </>
  );
}
