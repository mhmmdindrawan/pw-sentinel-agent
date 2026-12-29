const { test, expect } = require("@playwright/test");
const { login, agent } = require("./helpers");

test.beforeEach(() => agent.heartbeat());

const rows = (page) => page.locator("table.events tbody tr.clickable");

test("filters go into the URL and are restored from it", async ({ page }) => {
  await login(page, "#/events");
  await page.getByLabel("Severity minimum").selectOption("HIGH");
  await page.getByLabel("Lokasi").selectOption("STI");
  await expect(page).toHaveURL(/#\/events\?.*severity=HIGH/);
  await expect(page).toHaveURL(/location=STI/);

  await page.reload();
  await expect(page.getByLabel("Severity minimum")).toHaveValue("HIGH");
  await expect(page.getByLabel("Lokasi")).toHaveValue("STI");
  await expect(rows(page).first()).toBeVisible();
  for (const loc of await rows(page).locator("td:nth-child(3)").allTextContents()) expect(loc).toMatch(/^STI /);
});

test("Back from a gate returns to the same filtered list", async ({ page }) => {
  await login(page, "#/events?severity=HIGH&range=7d");
  await expect(rows(page).first()).toBeVisible();
  await rows(page).first().locator("a").click();
  await expect(page.locator(".title-row h1")).toBeVisible();
  await page.goBack();
  await expect(page.getByLabel("Severity minimum")).toHaveValue("HIGH");
  await expect(page.getByLabel("Rentang waktu")).toHaveValue("7d");
});

test("a slow response for an old filter never overwrites the newer one", async ({ page }) => {
  await login(page, "#/events");
  await expect(rows(page).first()).toBeVisible();
  // Hold back the LOW-severity request; the HIGH one answers immediately.
  await page.route(/\/v1\/events\?.*severity=LOW/, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => {}); // aborted by the client: fine
  });
  await page.getByLabel("Severity minimum").selectOption("LOW");
  await page.getByLabel("Severity minimum").selectOption("HIGH");
  await page.waitForTimeout(2000);
  const sev = await rows(page).locator(".sev").allTextContents();
  expect(sev.length).toBeGreaterThan(0);
  expect(sev.every((s) => s === "HIGH" || s === "CRITICAL")).toBe(true);
});

test("event detail opens with the keyboard", async ({ page }) => {
  await login(page, "#/events");
  const toggle = rows(page).first().getByRole("button", { name: /Detail event/ });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const detail = page.locator("tr.detail").first();
  await expect(detail).toBeVisible();
  await expect(detail).toContainText("Event ID");
  await expect(detail.getByRole("button", { name: "Salin untuk debugging" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("untrusted event text is shown as text, never as HTML", async ({ page }) => {
  await agent.postEvent("STI-G06-POS01", "PRINT_FAILED", { message: '<img src=x onerror="window.__xss=1">' });
  await login(page, "#/events?device_id=STI-G06-POS01");
  await expect(rows(page).first()).toContainText('<img src=x onerror="window.__xss=1">');
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
});

test("Lokasi and Gate are dropdowns of the known gates", async ({ page }) => {
  await login(page, "#/events");
  const loc = page.getByLabel("Lokasi");
  const gate = page.getByLabel("Gate", { exact: true });
  await expect(loc.locator("option")).toContainText(["Semua lokasi", "LBI", "STI"]);
  await expect(gate.locator("option", { hasText: "LBI · G01" })).toHaveCount(1);
  await expect(page.getByPlaceholder("Device ID")).toHaveCount(0); // no free-typed device_id

  // Picking a location narrows the gate list to it.
  await loc.selectOption("STI");
  await expect(gate.locator("option", { hasText: "LBI · G01" })).toHaveCount(0);
  await expect(gate.locator("option", { hasText: "STI · G02 Gate Keluar 2 (STI-G02-POS01)" })).toHaveCount(1);

  await gate.selectOption("STI-G02-POS01");
  await expect(page).toHaveURL(/device_id=STI-G02-POS01/);
  await expect(rows(page).first()).toBeVisible();
  for (const g of await rows(page).locator("td:nth-child(3)").allTextContents()) expect(g).toMatch(/^STI G02/);

  // Switching to another location drops the gate that is not in it.
  await loc.selectOption("LBI");
  await expect(gate).toHaveValue("");
  await expect(page).not.toHaveURL(/device_id=/);

  // A shared link keeps its gate selected after a reload.
  await page.goto("/#/events?device_id=STI-G06-POS01");
  await page.reload();
  await expect(page.getByLabel("Gate", { exact: true })).toHaveValue("STI-G06-POS01");
});

test("without a daily reset all four ranges are offered", async ({ page }) => {
  await login(page, "#/events");
  const range = page.getByLabel("Rentang waktu");
  await expect(range.locator("option")).toHaveText(["1 jam", "24 jam", "7 hari", "30 hari"]);
  await expect(range).toHaveValue("24h");
});

// The agent tells the dashboard about its daily wipe at sign-in; pretend
// it wipes at 02:00 (the demo agent keeps everything).
async function withDailyReset(page, retention = { daily_reset_at: "02:00", days: 30 }) {
  for (const path of ["**/v1/auth/me", "**/v1/auth/login"]) {
    await page.route(path, async (route) => {
      const res = await route.fetch();
      if (!res.ok()) return route.fulfill({ response: res });
      const body = await res.json();
      await route.fulfill({ response: res, json: { ...body, retention } });
    });
  }
}

test("with a daily reset: ranges are 1 jam and Hari ini, windows say hari ini", async ({ page }) => {
  await withDailyReset(page);
  // An old link asking for 7 days lands on "today".
  await login(page, "#/events?range=7d");
  const range = page.getByLabel("Rentang waktu");
  await expect(range.locator("option")).toHaveText(["1 jam", "Hari ini (sejak 02.00)"]);
  await expect(range).toHaveValue("today");
  await expect(rows(page).first()).toBeVisible();
  await range.selectOption("1h");
  await expect(page).toHaveURL(/range=1h/);
  await range.selectOption("today");
  await expect(page).not.toHaveURL(/range=/); // "today" is the default

  await page.evaluate(() => { location.hash = "#/device/STI-G02-POS01"; });
  await expect(page.locator(".tile").filter({ hasText: "Error hari ini" })).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Error per jam (hari ini, sejak 02.00)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Ringkasan kode error (hari ini)" })).toBeVisible();
  await expect(page.getByRole("img", { name: /Error per jam, hari ini/ })).toBeVisible();
  await expect(page.getByText("24 jam")).toHaveCount(0);

  await page.evaluate(() => { location.hash = "#/"; });
  await expect(page.locator("a.card").first()).toContainText("Hari ini");
  await expect(page.locator("a.card").first()).not.toContainText("24 jam");
});

test("ranges longer than the retention are not offered", async ({ page }) => {
  await withDailyReset(page, { days: 3 });
  await login(page, "#/events?range=30d");
  const range = page.getByLabel("Rentang waktu");
  await expect(range.locator("option")).toHaveText(["1 jam", "24 jam"]);
  await expect(range).toHaveValue("24h");
});
