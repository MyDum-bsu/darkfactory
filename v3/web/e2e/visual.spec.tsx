import { test, expect } from "@playwright/test";
for (const [width, height] of [
  [390, 844],
  [1440, 960],
])
  for (const theme of ["graphite", "light"])
    for (const pageName of [
      "map",
      "queue",
      "machines",
      "gantt",
      "book",
      "diagnostics",
    ])
      test(`${pageName}-${width}-${theme}`, async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        page.on("console", (m) => {
          if (m.type() === "error") errors.push(m.text());
        });
        await page.setViewportSize({ width, height });
        await page.goto(
          "/?page=" + (pageName === "diagnostics" ? "book" : pageName),
        );
        await expect(page.locator("main")).toBeVisible();
        if (theme === "light") await page.getByLabel("Сменить тему").click();
        if (pageName === "diagnostics") {
          await page.getByText("Pro", { exact: true }).click();
          await page.getByLabel("Диагностика", { exact: true }).click();
          await expect(page.getByRole("dialog")).toBeVisible();
        }
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(200);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        expect(errors).toEqual([]);
        await page.screenshot({
          path: `/tmp/df3-visual-audit/${pageName}-${width}-${theme}.png`,
        });
      });
test("map transport and drawer", async ({ page }) => {
  await page.goto("/");
  await page.locator("#T03").click();
  await expect(page.getByRole("dialog")).toContainText("TestPeakMargin");
  await page.keyboard.press("Escape");
  await page.getByLabel("К сбою").click();
  await expect(page.locator(".transport code")).toHaveText("09:34");
  await page.getByLabel("Назад").click();
  await expect(page.locator(".transport code")).toHaveText("09:33");
  await page.getByLabel("Сейчас").click();
  await expect(page.locator(".transport code")).toHaveText("09:36");
  await page.getByLabel("Воспроизвести").click();
  await page.getByLabel("Пауза").click();
  await page.getByLabel("Сейчас").click();
  await page.getByRole("button", { name: "Очередь" }).click();
  await page.getByLabel("Проект").selectOption("atlas");
  await expect(page.locator(".row").first()).toContainText("Восстановление");
});
test("authenticated owner", async ({ page }) => {
  await page.goto("/?page=book");
  await page.getByLabel("Настройки").click();
  await page.getByLabel("Ключ владельца").fill(process.env.DF3_TEST_KEY!);
  await page.getByText("Применить").click();
  await page.getByText("Новая просьба").click();
  await page.locator("textarea").fill("Контроль спектра");
  await page.getByLabel("Результат").fill("Отчёт");
  await page.getByText("Записать в книгу").click();
  await page.getByRole("button", { name: /Просьбы/ }).click();
  await expect(page.locator("main")).toContainText("Контроль спектра");
  await page.getByRole("button", { name: /Вопросы/ }).click();
  await page.locator(".row").first().click();
  await page.getByLabel("Обоснование").fill("Требуется проверка");
  await page.getByText("Записать в книгу").click();
  await expect(page.locator(".row").first()).toContainText("Отвечено");
});
