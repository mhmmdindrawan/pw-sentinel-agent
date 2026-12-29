const { test, expect } = require("@playwright/test");
const { login, agent } = require("./helpers");

test.beforeEach(() => agent.heartbeat());

test("gate detail shows status, tiles, chart and summary", async ({ page }) => {
  await login(page, "#/device/STI-G02-POS01");
  await expect(page.getByRole("heading", { name: "STI · G02" })).toBeVisible();
  await expect(page.locator(".title-row .status")).toHaveText("Bermasalah");
  await expect(page.locator(".tile .value").first()).not.toHaveText("00");
  await expect(page.locator(".chart svg path.bar").first()).toBeVisible();
  await expect(page.getByRole("img", { name: /Error per jam/ })).toBeVisible();
  await expect(page.locator("table").filter({ hasText: "READER_NOT_READY" }).first()).toBeVisible();
  await expect(page).toHaveTitle("STI G02 Gate Keluar 2 — Parkways Sentinel");
  // The gate's own name (set by the kiosk app) sits next to the code.
  await expect(page.locator("h1 .title-name")).toHaveText("Gate Keluar 2");
  await expect(page.getByText("Device ID STI-G02-POS01", { exact: true })).toBeVisible();
});

test("gate detail shows the hardware link", async ({ page }) => {
  await login(page, "#/device/STI-G06-POS01");
  const row = page.locator(".dl div").filter({ has: page.locator("dt", { hasText: "Koneksi hardware" }) });
  await expect(row.locator("dd")).toHaveText("TCP");
  await page.evaluate(() => { location.hash = "#/device/LBI-G01-POS01"; });
  await expect(page.getByRole("heading", { name: /^LBI · G01/ })).toBeVisible();
  // LBI-G01 is not a Tongbao gate: no hardware link row rather than "—".
  await expect(page.locator(".dl div").filter({ has: page.locator("dt", { hasText: "Versi aplikasi" }) })).toBeVisible();
  await expect(page.locator(".dl div").filter({ has: page.locator("dt", { hasText: "Koneksi hardware" }) })).toBeHidden();
});

test("new events show a notice instead of reshuffling open rows", async ({ page }) => {
  await page.clock.install();
  await login(page, "#/device/STI-G06-POS01");
  const firstToggle = page.locator("table.events tbody tr.clickable").first().getByRole("button");
  await firstToggle.click();
  await expect(firstToggle).toHaveAttribute("aria-expanded", "true");

  await agent.postEvent("STI-G06-POS01", "MQTT_DISCONNECTED", { message: "e2e: event baru" });
  await page.clock.fastForward("00:31");
  await expect(page.getByText("Ada event baru.")).toBeVisible();
  await expect(firstToggle).toHaveAttribute("aria-expanded", "true"); // still open

  await page.getByRole("button", { name: "Tampilkan" }).click();
  await expect(page.locator("table.events tbody tr.clickable").first()).toContainText("MQTT_DISCONNECTED");
});

test("unknown gate shows a friendly not-found page", async ({ page }) => {
  await login(page, "#/device/TIDAK-ADA");
  await expect(page.getByRole("heading", { name: "Gate tidak ditemukan" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Kembali ke ringkasan" })).toBeVisible();
  await expect(page.locator("#conn")).toBeHidden(); // a 404 is not a connection problem
});

test("a problem's events link back to the gate, and the gate back to them", async ({ page }) => {
  await login(page, "#/device/STI-G02-POS01");
  await expect(page.getByRole("heading", { name: "STI · G02" })).toBeVisible();
  await expect(page.getByRole("link", { name: "← Ringkasan" })).toBeVisible();

  // Open one problem from the 24h code summary.
  await page.locator("a.ev-link").first().click();
  await expect(page.getByRole("heading", { name: "Event" })).toBeVisible();
  const back = page.getByRole("link", { name: "← STI · G02" });
  await expect(back).toBeVisible();
  await back.click();
  await expect(page.getByRole("heading", { name: "STI · G02" })).toBeVisible();

  // From the event list to a gate, the gate's link returns to the list.
  await page.evaluate(() => { location.hash = "#/events?severity=HIGH"; });
  await expect(page.getByRole("heading", { name: "Event" })).toBeVisible();
  await page.locator("table.events td.c-gate a").first().click();
  await expect(page.locator(".pagehead h1")).not.toHaveText("Event");
  await page.getByRole("link", { name: "← Event" }).click();
  await expect(page).toHaveURL(/#\/events\?.*severity=HIGH/);

  // A shared link to a gate's events still offers the way to that gate.
  await page.goto("/#/events?device_id=STI-G02-POS01");
  await page.reload();
  await expect(page.getByRole("link", { name: "← STI · G02" })).toHaveAttribute("href", "#/device/STI-G02-POS01");
});
