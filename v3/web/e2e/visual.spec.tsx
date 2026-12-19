import { test, expect } from "@playwright/test";
const TEST_OWNER_KEY = process.env.DF_TEST_KEY || process.env.DF3_TEST_KEY!;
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
      "scorecard",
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
          path: `/tmp/df-visual-audit/${pageName}-${width}-${theme}.png`,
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
  for (const view of ["map", "queue", "machines", "gantt", "book", "scorecard"]) {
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
  await page.getByLabel("Ключ владельца").fill(TEST_OWNER_KEY);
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
  await page.getByLabel("Ключ владельца").fill(TEST_OWNER_KEY);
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

    // Interactive ? Как выбирают popover opens, explains Darkfactory priority/guards, closes on Escape
    await page.getByRole("button", { name: "Как выбирают" }).click();
    const popover = page.locator("#queue-explain-popover");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Порядок планировщика Darkfactory");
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
      path: `/tmp/df-visual-audit/queue-pro-${width}-graphite.png`,
    });

    // Switch back to Простой cleanly
    await page.getByRole("button", { name: "Простой", exact: true }).click();
    await expect(page.locator(".resourceStrip")).toHaveCount(0);
  }
});

test("scorecard tab consumes /api/scorecard, switches windows, and shows telemetry states accurately", async ({
  page,
}) => {
  for (const [width, height] of [
    [390, 844],
    [1440, 960],
  ]) {
    await page.setViewportSize({ width, height });
    const initialResp = page.waitForResponse(
      (r) =>
        r.url().includes("/api/scorecard") &&
        r.url().includes("window=7d") &&
        r.status() === 200,
    );
    await page.goto("/?page=scorecard");
    await initialResp;

    await expect(page.locator(".scorecardHeader")).toContainText(
      "Model Scorecard",
    );
    const winGroup = page.getByRole("group", { name: "Окно скоринга" });
    await expect(winGroup.getByRole("button", { name: "7d" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Demo runs are unmetered subscriptions: MUST show "unmetered subscription", NEVER fake "$0.00"
    await expect(page.locator(".scorecardPage")).toContainText(
      "unmetered subscription",
    );
    await expect(page.locator(".scorecardPage")).not.toContainText("$0.00");
    await expect(page.locator(".scorecardModels")).toContainText(
      "codex/gpt-6.3-astra",
    );
    await expect(page.locator(".scorecardModels")).toContainText(
      "agy/gemini-4-neon",
    );
    await expect(page.locator('[data-compare="24h"]')).toBeVisible();
    await expect(page.locator('[data-compare="7d"]')).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);

    for (const win of ["24h", "30d", "all"] as const) {
      const resp = page.waitForResponse(
        (r) =>
          r.url().includes("/api/scorecard") &&
          r.url().includes(`window=${win}`) &&
          r.status() === 200,
      );
      await winGroup.getByRole("button", { name: win, exact: true }).click();
      await resp;
      await expect(
        winGroup.getByRole("button", { name: win, exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
    }
  }

  // Verify measured $0.00 and partial telemetry rendering end-to-end against canonical JSON contract
  await page.setViewportSize({ width: 1440, height: 960 });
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
  const summary = {
    accepted_in_book: 2,
    intermediate_workers_done: 1,
    published: 1,
    attributed_terminal: 2,
    unattributed: 0,
    done_first_pass: 1,
    reworked: 1,
    failed_without_rework: 0,
    stopped: 0,
    first_pass_rate: 0.5,
    rework_rate: 0.5,
    failed_without_rework_rate: 0,
    stopped_rate: 0,
    total_runs: 4,
    known_token_runs: 2,
    known_cost_runs: 2,
    tokens_in: 18_000,
    tokens_out: 4_500,
    cost_micro: 0,
  };
  await page.route("**/api/scorecard*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        window: "7d",
        at_ms: Date.UTC(2026, 8, 17, 12, 0, 0),
        from_ms: Date.UTC(2026, 8, 10, 12, 0, 0),
        summary,
        summary_24h: summary,
        summary_7d: summary,
        models: [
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
              total_runs: 2,
              known_token_runs: 2,
              known_cost_runs: 2,
              tokens_in: 18_000,
              tokens_out: 4_500,
              cost_micro: 0,
            },
            critic: emptyReview,
            spec_critic: {
              ...emptyReview,
              total_runs: 1,
              ok_runs: 1,
              approve_count: 1,
              approve_rate: 1,
              request_changes_rate: 0,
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
      }),
    });
  });
  await page.goto("/?page=scorecard");
  await expect(page.locator(".scorecardHeader")).toContainText(
    "$0.00 (partial 2/4)",
  );
  await expect(page.locator(".scorecardHeader")).toContainText(
    "18.0k in / 4.5k out (partial 2/4)",
  );
  await expect(page.locator('[data-role="worker"]')).toContainText("$0.00");
  await expect(page.locator('[data-role="spec_critic"]')).toContainText(
    "unmetered subscription",
  );
  await expect(page.locator('[data-role="arbiter"]')).toContainText(
    "1 (100.0%)",
  );
});

test("owner key copy uses DF_OWNER_KEY across settings and inline auth", async ({
  page,
}) => {
  await page.goto("/?page=map");
  await page.getByLabel("Настройки").click();
  await expect(page.getByLabel("Ключ владельца")).toHaveAttribute(
    "placeholder",
    "DF_OWNER_KEY",
  );
  await expect(page.getByRole("dialog")).not.toContainText("DF3_OWNER_KEY");
  await page.keyboard.press("Escape");

  await page.goto("/?mode=live");
  await expect(page.locator(".authCard")).toBeVisible();
  await expect(page.locator(".authCard")).toContainText("DF_OWNER_KEY");
  await expect(page.locator(".authCard")).not.toContainText("DF3_OWNER_KEY");
  await page.getByLabel("Ключ владельца").fill("invalid-owner-key");
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page.getByRole("alert")).toContainText("DF_OWNER_KEY");
  await expect(page.getByRole("alert")).not.toContainText("DF3_OWNER_KEY");
});

test("legacy df3_owner_key migrates on reload and Remember=true login retires legacy slot", async ({
  page,
}) => {
  const readSlots = () =>
    page.evaluate(() => ({
      canonical: localStorage.getItem("df_owner_key"),
      legacy: localStorage.getItem("df3_owner_key"),
    }));

  // 1. Legacy-only storage migrates to df_owner_key on reload without re-entering the key
  await page.goto("/?page=map");
  await page.evaluate((key) => {
    localStorage.removeItem("df_owner_key");
    localStorage.setItem("df3_owner_key", key);
  }, TEST_OWNER_KEY);
  await page.reload();
  await expect(page.getByRole("button", { name: "Новая задача" })).toBeVisible();
  await expect.poll(readSlots).toEqual({
    canonical: TEST_OWNER_KEY,
    legacy: null,
  });

  // Second reload authenticates from canonical df_owner_key alone
  await page.reload();
  await expect(page.getByRole("button", { name: "Новая задача" })).toBeVisible();
  expect(await readSlots()).toEqual({
    canonical: TEST_OWNER_KEY,
    legacy: null,
  });

  // 2. Canonical df_owner_key takes precedence over a stale legacy slot and retires it
  await page.evaluate((key) => {
    localStorage.setItem("df_owner_key", key);
    localStorage.setItem("df3_owner_key", "stale-legacy-key");
  }, TEST_OWNER_KEY);
  await page.reload();
  await expect(page.getByRole("button", { name: "Новая задача" })).toBeVisible();
  await expect.poll(readSlots).toEqual({
    canonical: TEST_OWNER_KEY,
    legacy: null,
  });

  // 3. Remember=true login writes df_owner_key and retires stale df3_owner_key
  await page.evaluate(() => {
    localStorage.removeItem("df_owner_key");
    localStorage.setItem("df3_owner_key", "stale-legacy-key");
  });
  await page.reload();
  await expect(page.getByRole("button", { name: "Новая задача" })).toHaveCount(0);
  await page.getByLabel("Настройки").click();
  const remember = page.getByLabel("Запомнить ключ в браузере");
  await expect(remember).toBeChecked();
  await page.getByLabel("Ключ владельца").fill(TEST_OWNER_KEY);
  await page.getByRole("button", { name: "Применить" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Новая задача" })).toBeVisible();
  expect(await readSlots()).toEqual({
    canonical: TEST_OWNER_KEY,
    legacy: null,
  });
});

test("Remember=false opt-out clears both df_owner_key and df3_owner_key", async ({
  page,
}) => {
  const readSlots = () =>
    page.evaluate(() => ({
      canonical: localStorage.getItem("df_owner_key"),
      legacy: localStorage.getItem("df3_owner_key"),
    }));

  await page.goto("/?page=map");
  await page.evaluate(() => {
    localStorage.setItem("df_owner_key", "stale-canonical-key");
    localStorage.setItem("df3_owner_key", "stale-legacy-key");
  });
  await page.getByLabel("Настройки").click();
  const remember = page.getByLabel("Запомнить ключ в браузере");
  await remember.uncheck();
  await expect(remember).not.toBeChecked();
  await page.getByLabel("Ключ владельца").fill(TEST_OWNER_KEY);
  await page.getByRole("button", { name: "Применить" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Новая задача" })).toBeVisible();
  expect(await readSlots()).toEqual({
    canonical: null,
    legacy: null,
  });

  // Reloading drops the non-persisted session
  await page.reload();
  await expect(page.getByRole("button", { name: "Новая задача" })).toHaveCount(0);
  expect(await readSlots()).toEqual({
    canonical: null,
    legacy: null,
  });
});

test("logout clears both df_owner_key and df3_owner_key", async ({ page }) => {
  const readSlots = () =>
    page.evaluate(() => ({
      canonical: localStorage.getItem("df_owner_key"),
      legacy: localStorage.getItem("df3_owner_key"),
    }));

  await page.goto("/?page=map");
  await page.getByLabel("Настройки").click();
  await page.getByLabel("Ключ владельца").fill(TEST_OWNER_KEY);
  await page.getByRole("button", { name: "Применить" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Новая задача" })).toBeVisible();

  // Seed a leftover legacy slot alongside canonical before logging out
  await page.evaluate(() => {
    localStorage.setItem("df3_owner_key", "leftover-legacy-key");
  });
  await page.getByLabel("Настройки").click();
  await expect(page.getByRole("dialog")).toContainText("Доступ владельца активен");
  await page.getByRole("button", { name: "Выйти" }).click();
  await expect(page.getByRole("dialog")).not.toContainText(
    "Доступ владельца активен",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Новая задача" })).toHaveCount(0);
  expect(await readSlots()).toEqual({
    canonical: null,
    legacy: null,
  });

  await page.reload();
  await expect(page.getByRole("button", { name: "Новая задача" })).toHaveCount(0);
  expect(await readSlots()).toEqual({
    canonical: null,
    legacy: null,
  });
});

test("mini-app stays isolated from df_owner_key and df3_owner_key", async ({
  page,
}) => {
  const readSlots = () =>
    page.evaluate(() => ({
      canonical: localStorage.getItem("df_owner_key"),
      legacy: localStorage.getItem("df3_owner_key"),
    }));

  await page.goto("/?page=map");
  const demoStateResp = await page.request.get("/api/state?mode=demo");
  expect(demoStateResp.status()).toBe(200);
  const demoState = await demoStateResp.json();

  const seenAuthHeaders: string[] = [];
  await page.route("**/miniapp/api/state*", async (route) => {
    seenAuthHeaders.push(route.request().headers()["authorization"] ?? "");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...demoState, Writable: false }),
    });
  });

  // Case 1: Only legacy df3_owner_key exists -> mini-app MUST NOT read, send, or migrate it
  await page.evaluate((key) => {
    localStorage.removeItem("df_owner_key");
    localStorage.setItem("df3_owner_key", key);
  }, TEST_OWNER_KEY);
  await page.goto("/miniapp/#tgWebAppData=mini-test-token");
  await expect(page.locator("main")).toBeVisible();
  expect(seenAuthHeaders.length).toBeGreaterThan(0);
  for (const auth of seenAuthHeaders) {
    expect(auth).toBe("tma mini-test-token");
    expect(auth).not.toContain("Bearer");
    expect(auth).not.toContain(TEST_OWNER_KEY);
  }
  expect(await readSlots()).toEqual({
    canonical: null,
    legacy: TEST_OWNER_KEY,
  });

  // Settings in mini-app hides owner-key login/logout controls
  await page.getByLabel("Настройки").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByLabel("Ключ владельца")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Выйти" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Case 2: Both df_owner_key and df3_owner_key exist -> mini-app leaves both untouched and never sends Bearer
  seenAuthHeaders.length = 0;
  await page.evaluate((key) => {
    localStorage.setItem("df_owner_key", key);
    localStorage.setItem("df3_owner_key", "legacy-secret-value");
  }, TEST_OWNER_KEY);
  await page.goto("/miniapp/#tgWebAppData=mini-test-token-2");
  await expect(page.locator("main")).toBeVisible();
  expect(seenAuthHeaders.length).toBeGreaterThan(0);
  for (const auth of seenAuthHeaders) {
    expect(auth).toBe("tma mini-test-token-2");
    expect(auth).not.toContain("Bearer");
    expect(auth).not.toContain(TEST_OWNER_KEY);
    expect(auth).not.toContain("legacy-secret-value");
  }
  expect(await readSlots()).toEqual({
    canonical: TEST_OWNER_KEY,
    legacy: "legacy-secret-value",
  });
});
