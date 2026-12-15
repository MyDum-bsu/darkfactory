import { test, expect } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import { Status, Switch } from "./controls";
import {
  dur,
  layers,
  lanes,
  taskStatusSince,
  candidateGuard,
  type Task,
  type Run,
  type Candidate,
  type State,
} from "./model";
test("selected control is accessible and cannot submit a form", () => {
  const html = render(
    <Switch value="Pro" options={["Простой", "Pro"]} change={() => {}} />,
  );
  expect(html).toContain('aria-pressed="true">Pro');
  expect(html).toContain('aria-pressed="false">Простой');
  expect(html).toContain('type="button"');
});
test.each([
  ["rework", "Повтор"],
  ["done", "Готово"],
  ["running", "В работе"],
  ["fail", "Ошибка"],
  ["waiting_deps", "Ожидание"],
  ["<svg>", "&lt;svg&gt;"],
])("status %s has explicit escaped label", (status, name) => {
  expect(render(<Status status={status} />)).toContain(name);
});
test("adjacent runs share a lane, cycles terminate", () => {
  expect(
    lanes(
      [
        { Start: 2, End: 4 },
        { Start: 1, End: 2 },
      ] as Run[],
      5,
    ),
  ).toHaveLength(1);
  expect(layers([{ ID: "a", Deps: ["a"] }] as Task[])).toHaveLength(1);
  expect(dur(3600000)).toBe("1 ч 0 мин");
});

test("candidateGuard prioritizes blocked ram/quota and surfaces Pro mem-guard", () => {
  const baseState: State = {
    At: 100_000,
    Queue: [],
    Hosts: {},
    Quota: { Codex: 68, Devin: 4 },
    mem_guards: [
      {
        machine: "reserve",
        severity: "warn",
        code: "MEM_GUARD_WARN",
        free_mib: 4540,
        total_mib: 32000,
        at: 100_000,
        message: "mem-guard warn: reserve free 4540/32000 MiB (need 2048 MiB)",
      },
    ],
    Slots: 4,
    Free: 4540,
    Diagnostics: {},
    Writable: false,
    Demo: true,
  };
  const ready: Candidate = {
    ID: "T09",
    Rank: 1,
    Priority: 2,
    Boost: "",
    Recovery: false,
    Needs: null,
    Blocked: "",
  };
  expect(candidateGuard(ready, baseState, false)).toBeNull();
  const proWarn = candidateGuard(ready, baseState, true);
  expect(proWarn?.severity).toBe("warn");
  expect(proWarn?.text).toContain("mem-guard warn");

  const ramBlocked: Candidate = { ...ready, Blocked: "ram" };
  expect(candidateGuard(ramBlocked, baseState, false)?.severity).toBe("crit");

  const quotaBlocked: Candidate = { ...ready, Blocked: "quota" };
  const qGuard = candidateGuard(quotaBlocked, baseState, false);
  expect(qGuard?.severity).toBe("crit");
  expect(qGuard?.text).toContain("quota-guard crit");

  expect(
    taskStatusSince({ ID: "T09", Created: 5000 } as Task, { T09: 9000 }),
  ).toBe(9000);
  expect(taskStatusSince({ ID: "T09", Created: 5000 } as Task, {})).toBe(5000);
});
