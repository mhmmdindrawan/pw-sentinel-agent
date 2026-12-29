// The dashboard speaks to people at the gate, not to developers: no empty
// rows, no repeated names, no config-file jargon, plain next steps.
const { test, expect } = require("@playwright/test");
const { login, card, agent } = require("./helpers");

test.beforeEach(() => agent.heartbeat());

// rewrite answers `pattern` with fix(original JSON).
async function rewrite(page, pattern, fix) {
  await page.route(pattern, async (route) => {
    const res = await route.fetch();
    if (!res.ok()) return route.fulfill({ response: res });
    await route.fulfill({ response: res, json: fix(await res.json()) });
  });
}

test("a gate never seen says what to check, in words the site knows", async ({ page }) => {
  await login(page);
  const hint = card(page, "LBI-G02-POS01").locator(".hint");
  await expect(hint).toContainText("Pengaturan Sentinel");
  await expect(hint).toContainText("Agent URL dan Kunci lokasi");
  await expect(hint).not.toContainText("SENTINEL_TOKEN");
});

test("a name that only repeats the gate code is not shown twice", async ({ page }) => {
  const sameName = (d) => (d.device_id === "STI-G02-POS01" ? { ...d, name: d.gate } : d);
  await rewrite(page, "**/v1/fleet", (b) => ({ ...b, devices: b.devices.map(sameName) }));
  await rewrite(page, "**/v1/devices/STI-G02-POS01", (b) => ({ ...b, device: sameName(b.device) }));
  await login(page);
  await expect(card(page, "STI-G02-POS01").locator(".name")).toBeHidden();
  await expect(card(page, "STI-G01-POS01").locator(".name")).toHaveText("Gate Keluar 1");
  await page.evaluate(() => { location.hash = "#/device/STI-G02-POS01"; });
  await expect(page.getByRole("heading", { name: "STI · G02", exact: true })).toBeVisible();
  await expect(page.locator("h1 .title-name")).toHaveCount(0);
});

test("one location: no location filter to choose from", async ({ page }) => {
  await rewrite(page, "**/v1/fleet", (b) => ({ ...b, devices: b.devices.filter((d) => d.location === "STI") }));
  await login(page);
  await expect(card(page, "STI-G01-POS01")).toBeVisible();
  await expect(page.getByLabel("Filter lokasi")).toBeHidden();
  await expect(page.getByLabel("Cari gate")).toBeVisible();
});

test("gate detail leaves out what this gate never reports", async ({ page }) => {
  // No heartbeat yet: no uptime, SDK, platform or hardware link.
  const bare = (d) => ({ ...d, uptime_s: 0, sdk_version: "", platform: "", transport: "", last_heartbeat_at: "" });
  await rewrite(page, "**/v1/devices/STI-G02-POS01", (b) => ({ ...b, device: bare(b.device) }));
  await login(page, "#/device/STI-G02-POS01");
  await expect(page.getByRole("heading", { name: /^STI · G02/ })).toBeVisible();
  const row = (label) => page.locator(".dl div").filter({ has: page.locator("dt", { hasText: label }) });
  for (const label of ["Versi SDK", "Koneksi hardware", "Platform", "Heartbeat terakhir"]) await expect(row(label)).toBeHidden();
  await expect(page.locator(".tile").filter({ hasText: "Uptime aplikasi" })).toBeHidden();
  await expect(row("Versi aplikasi")).toBeVisible();
  await expect(page.locator(".dl dd").filter({ hasText: /^—$/ })).toHaveCount(0);
  // The subtitle is just the device ID, no config-file talk.
  await expect(page.getByText("Device ID STI-G02-POS01", { exact: true })).toBeVisible();
  await expect(page.getByText(/devices\.yaml|kunci lokasi/)).toHaveCount(0);
});

test("a noisy log tells the reader what to do, not where a doc lives", async ({ page }) => {
  await rewrite(page, "**/v1/devices/STI-G02-POS01", (b) => ({
    ...b, summary_24h: [{ event: "LOG_ROOT__IP_CHECK", error_code: "STI-G02-APP-004", severity: "LOW", count: 168, last_at: new Date().toISOString() }],
  }));
  await login(page, "#/device/STI-G02-POS01");
  const notice = page.locator(".notice").filter({ hasText: "Event paling berisik" });
  await expect(notice).toContainText("developer aplikasi Cashless");
  await expect(notice).not.toContainText("docs/");
});

test("no developer word 'agent' where people read", async ({ page }) => {
  await login(page, "#/events");
  const toggle = page.locator("table.events tbody tr.clickable").first().getByRole("button");
  await toggle.click();
  await expect(page.locator("tr.detail").first()).toContainText("Diterima server");
  await expect(page.getByPlaceholder("Kode error (mis. PAY-002)")).toBeVisible();
  await page.evaluate(() => { location.hash = "#/device/TIDAK-ADA"; });
  await expect(page.getByText(/server Sentinel ini/)).toBeVisible();
  for (const where of ["main"]) await expect(page.locator(where)).not.toContainText(/\bagent\b/);
});

test("with a daily reset the hourly chart starts at the reset", async ({ page }) => {
  // Pretend the wipe ran three hours ago. The dashboard reads the reset time
  // in the browser's time zone, which can differ from this process (CI is UTC).
  const t = new Date(Date.now() - 3 * 3600e3);
  const at = new Intl.DateTimeFormat("en-GB", {
    timeZone: test.info().project.use.timezoneId, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(t);
  await rewrite(page, /\/v1\/auth\/(me|login)$/, (b) => ({ ...b, retention: { daily_reset_at: at, days: 30 } }));
  await login(page, "#/device/STI-G02-POS01");
  await expect(page.locator(".chart svg")).toBeVisible();
  const bars = await page.locator(".chart svg rect.hit").count();
  expect(bars).toBeGreaterThanOrEqual(3);
  expect(bars).toBeLessThanOrEqual(5);
});
