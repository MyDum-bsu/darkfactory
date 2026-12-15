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
for (const width of [390, 1440])
  test(`keyboard, board and run targets ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/");
    const dialog = async (opener: import("@playwright/test").Locator) => {
      await opener.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(opener).toBeFocused();
    };
    await dialog(page.locator("#T03"));
    await dialog(page.getByLabel("Настройки"));
    await page.getByText("Pro", { exact: true }).click();
    await dialog(page.getByLabel("Диагностика", { exact: true }));
    await page.getByRole("button", { name: "Книга", exact: true }).click();
    await page.getByText("Доска", { exact: true }).click();
    await expect(page.locator(".entry").first()).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.getByRole("button", { name: "Гант", exact: true }).click();
    await expect(page.locator(".hostKey")).toContainText("W");
    await expect(page.locator(".runTarget").first()).toBeVisible();
    expect(
      await page
        .locator(".runTarget,.transport button,.transport input")
        .evaluateAll((nodes) =>
          nodes.every((el) => {
            const box = el.getBoundingClientRect();
            return box.width >= 44 && box.height >= 44;
          }),
        ),
    ).toBe(true);
  });
test("mobile focus stays above the navigation", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const view of ["map", "queue", "machines", "gantt", "book"]) {
    await page.goto("/?page=" + view);
    await expect(page.locator("main")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const count = await page
      .locator(
        "button:visible:enabled,input:visible:enabled,select:visible:enabled",
      )
      .count();
    for (let n = 0; n < count; n++) {
      await page.keyboard.press("Tab");
      const covered = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el?.closest("main")) return false;
        const rect = el.getBoundingClientRect();
        return (
          rect.top + rect.height / 2 >=
          document.querySelector("nav")!.getBoundingClientRect().top
        );
      });
      expect(covered, `${view} tab ${n}`).toBe(false);
    }
  }
});
test("rolling diagnostic window follows scrubber", async ({ page }) => {
  await page.goto("/?page=book");
  await page.getByText("Pro", { exact: true }).click();
  const show = () =>
    page.getByLabel("Диагностика", { exact: true }).first().click();
  await show();
  const week = page.getByRole("button", { name: "7 дней" });
  const response = page.waitForResponse(
    (r) => r.url().includes("window=7d") && r.status() === 200,
  );
  await week.click();
  await response;
  await expect(week).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  const past = page.waitForResponse(
    (r) =>
      r.url().includes("at=") &&
      r.url().includes("window=7d") &&
      r.status() === 200,
  );
  await page.getByLabel("К сбою").click();
  await past;
  await show();
  await expect(week).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "24 часа" }).click();
  await expect(week).toHaveAttribute("aria-pressed", "false");
});
test("observatory schema intake, machines fleet cards, and task decision controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?page=machines");
  await expect(page.locator(".fleetHosts")).toContainText("cloud-worker");
  await expect(page.locator(".quotaPanel")).toContainText("Codex");

  await page.goto("/?page=map");
  await page.getByLabel("Настройки").click();
  await page.getByLabel("Ключ владельца").fill(process.env.DF3_TEST_KEY!);
  await page.getByText("Применить").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Switch to R3 (which has open question Q1 on T12) and verify 1-click decision controls inside Task Inspector
  await page.getByLabel("Просьба").selectOption("R3");
  await expect(page.locator(".alertStrip")).toContainText("Q1");
  await page.locator("#T12").click();
  await expect(page.getByRole("dialog")).toContainText("Нужен владелец · Q1");
  await expect(page.locator(".decisionBtns button")).toHaveCount(2);
  await expect(page.locator(".decisionBtns button").first()).toBeEnabled();
  await page.keyboard.press("Escape");

  // Create a new task from + Новая задача on Схема with hardened profile and jump straight to it
  await page.getByRole("button", { name: "Новая задача" }).click();
  await page.getByLabel("Профиль").selectOption("hardened");
  await page.locator("textarea[name='Text']").fill("Проверить квоты");
  await page.getByLabel("Результат").fill("Зелёные тесты");
  await page.getByText("Записать в книгу").click();
  await expect(page.locator(".reqHead")).toContainText("Проверить квоты");
  await expect(page.locator(".reqHead")).toContainText("hardened");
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

test("queue Pro/Simple toggle, explainer popover, live elapsed age, refresh, and guard badges", async ({
  page,
}) => {
  for (const [width, height] of [
    [390, 844],
    [1440, 960],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto("/?page=queue");
    await expect(page.locator("main")).toBeVisible();
    await expect(page.locator(".queueSubtitle")).toContainText("Время в статусе");
    await expect(page.locator(".statusAge").first()).toBeVisible();

    // Simple mode (default): simplified cards, resourceStrip & Pro scoring metadata hidden
    await expect(page.locator(".resourceStrip")).toHaveCount(0);
    await expect(page.locator(".queueProMeta")).toHaveCount(0);

    // Interactive ? Как выбирают popover opens, explains df3 priority/guards, closes on Escape
    await page.getByRole("button", { name: "Как выбирают" }).click();
    const popover = page.locator("#queue-explain-popover");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Порядок планировщика df3");
    await expect(popover).toContainText("mem-guard");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);

    // Switch to Pro mode -> reveals resourceStrip, auth_warnings & mem-guard banner, inline guard badges, HH:MM:SS timestamp, and scoring metadata
    await page.getByRole("button", { name: "Pro", exact: true }).click();
    await expect(page.locator(".resourceStrip")).toBeVisible();
    await expect(page.locator(".guardBanner")).toBeVisible();
    await expect(page.locator(".guardBanner")).toContainText("mem-guard");
    await expect(page.locator(".guardBanner")).toContainText("Доступ Codex");
    await expect(page.locator(".guardBadge").first()).toContainText("mem-guard");
    await expect(page.locator(".queueProMeta").first()).toBeVisible();
    await expect(page.locator(".transport code")).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);

    // Instant manual refresh button ("Сейчас") triggers a fresh /api/state request
    const refreshResp = page.waitForResponse(
      (r) => r.url().includes("/api/state") && r.status() === 200,
    );
    await page.getByLabel("Сейчас").click();
    await refreshResp;

    // Capture Pro queue visual screenshot for audit
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(150);
    await page.screenshot({
      path: `/tmp/df3-visual-audit/queue-pro-${width}-graphite.png`,
    });

    // Switch back to Простой cleanly
    await page.getByRole("button", { name: "Простой", exact: true }).click();
    await expect(page.locator(".resourceStrip")).toHaveCount(0);
  }
});
