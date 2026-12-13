import { test, expect } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import { Status, Switch } from "./controls";
import { dur, layers, lanes, type Task, type Run } from "./model";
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
