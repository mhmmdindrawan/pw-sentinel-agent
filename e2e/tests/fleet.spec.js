const { test, expect } = require("@playwright/test");
const { login, card, agent } = require("./helpers");

test.beforeEach(() => agent.heartbeat());

test("tiles and cards show every gate state, red first", async ({ page }) => {
  await login(page);
  await expect(card(page, "STI-G01-POS01")).toBeVisible();

  // Tiles agree with the cards (other tests add events, so no fixed counts).
  const cards = page.locator("a.card");
  await expect(page.locator(".tile .value").nth(0)).toHaveText(String(await cards.count()));
  for (const [i, color] of [[1, "red"], [2, "yellow"], [3, "green"]]) {
    await expect(page.locator(".tile .value").nth(i)).toHaveText(String(await page.locator("a.card." + color).count()));
  }

  await expect(card(page, "STI-G04-POS01").locator(".status")).toHaveText("Mati");
  await expect(card(page, "STI-G05-POS01").locator(".status")).toHaveText("Terlambat");
  await expect(card(page, "LBI-G02-POS01").locator(".status")).toHaveText("Belum pernah lapor");
  await expect(card(page, "LBI-G02-POS01").locator(".hint")).toBeVisible();
  await expect(card(page, "STI-G03-POS01")).toContainText("Antrean 37");

  // Within each location, red cards come before yellow and green ones.
  for (const loc of ["STI", "LBI"]) {
    const colors = await page.locator(`section[aria-label="Lokasi ${loc}"] a.card`).evaluateAll(
      (els) => els.map((e) => ({ red: 0, yellow: 1, green: 2 })[e.className.replace("card ", "")]));
    expect(colors).toEqual([...colors].sort());
  }
});

test("site line names the location and the server; cards carry gate names", async ({ page }) => {
  await login(page);
  const site = page.locator(".site-line");
  await expect(site).toContainText("STI · Stasiun Tugu (demo)");
  await expect(site).toContainText("server ");
  await expect(site).not.toContainText("agent");
  await expect(page).toHaveTitle("STI — Parkways Sentinel");

  await expect(card(page, "STI-G04-POS01").locator(".name")).toHaveText("Gate Keluar Basement");
  // Search matches the human name, not only the code.
  await page.getByLabel("Cari gate").fill("basement");
  await expect(page.locator("a.card:visible")).toHaveCount(1);
  await expect(card(page, "STI-G04-POS01")).toBeVisible();
});

test("cards show platform and hardware link (MQTT/TCP)", async ({ page }) => {
  await login(page);
  const card = (id) => page.locator(`a.card[href="#/device/${id}"]`);
  await expect(card("STI-G01-POS01")).toContainText("Tongbao · MQTT");
  await expect(card("STI-G06-POS01")).toContainText("Tongbao · TCP");
  // A kiosk that reports neither shows no empty separator.
  await expect(card("LBI-G01-POS01")).not.toContainText("Tongbao");
  await expect(card("LBI-G01-POS01")).not.toContainText("·  ·");
});

test("refresh updates cards in place: focus, typed search and scroll survive", async ({ page }) => {
  await page.clock.install();
  await login(page);
  await expect(card(page, "STI-G01-POS01")).toBeVisible();

  // Tag a card's DOM node; if refresh rebuilt the page the tag would vanish.
  await card(page, "STI-G06-POS01").evaluate((el) => { el.dataset.e2e = "same-node"; });

  const search = page.getByLabel("Cari gate");
  await search.fill("sti");
  await page.clock.runFor(200); // let the search debounce apply under the fake clock
  await expect(card(page, "LBI-G01-POS01")).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.mouse.wheel(0, 300);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await search.focus();

  // A refresh where nothing moved: everything stays exactly put.
  await page.clock.fastForward("00:16");
  await expect(page.locator(".updated")).toContainText("Diperbarui");
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  await expect(card(page, "STI-G06-POS01")).toHaveAttribute("data-e2e", "same-node");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("sti");

  // A gate turns red: its card updates (and moves to the front) on the next poll.
  await agent.postEvent("STI-G01-POS01", "READER_NOT_READY", { message: "e2e: reader mati" });
  await page.clock.fastForward("00:16");
  await expect(card(page, "STI-G01-POS01")).toHaveClass(/red/);
  await expect(card(page, "STI-G06-POS01")).toHaveAttribute("data-e2e", "same-node");
  await expect(search).toBeFocused();
});

test("location filter and search hide cards without reloading", async ({ page }) => {
  await login(page);
  await page.getByLabel("Filter lokasi").selectOption("LBI");
  await expect(page.locator('section[aria-label="Lokasi STI"]')).toBeHidden();
  await expect(card(page, "LBI-G01-POS01")).toBeVisible();

  await page.getByLabel("Filter lokasi").selectOption("");
  await page.getByLabel("Cari gate").fill("g04");
  await expect(card(page, "STI-G04-POS01")).toBeVisible();
  await expect(card(page, "STI-G01-POS01")).toBeHidden();

  await page.getByLabel("Cari gate").fill("tidak-ada-gate-ini");
  await expect(page.locator(".empty")).toHaveText("Tidak ada gate yang cocok dengan filter.");
});

test("keyboard: skip link and cards are reachable and open the gate", async ({ page }) => {
  await login(page);
  // After login, focus lands on the page heading.
  await expect(page.getByRole("heading", { name: "Ringkasan gate" })).toBeFocused();

  // On a fresh load, the first Tab reaches the skip link.
  await page.reload();
  await expect(card(page, "STI-G02-POS01")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.locator("#skip")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Ringkasan gate" })).toBeFocused();

  await card(page, "STI-G02-POS01").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "STI · G02" })).toBeFocused();
});

test("open incidents are listed with their gate, duration and event mix", async ({ page }) => {
  await login(page);
  const box = page.getByRole("region", { name: "Insiden aktif" });
  await expect(box).toBeVisible();
  // STI-G02 has recent HIGH events, STI-G04 is DOWN: both are incidents.
  const g02 = box.locator("li.incident").filter({ hasText: "STI G02" });
  await expect(g02).toHaveClass(/red/);
  await expect(g02).toContainText("Pembaca kartu tidak siap ×2");
  await expect(box.locator("li.incident").filter({ hasText: "STI G04" })).toContainText("Gate mati");
  // Clicking goes to the gate, whose page lists the incident as ongoing.
  await g02.getByRole("link").click();
  await expect(page.getByRole("heading", { name: "Insiden" })).toBeVisible();
  const rows = page.locator("table").filter({ hasText: "Berlangsung" }).first().locator("tbody tr");
  await expect(rows.first()).toContainText("Berlangsung");
});

test("status tiles filter the stream; each gate row has a 24-hour graph", async ({ page }) => {
  await login(page);
  await expect(card(page, "STI-G01-POS01")).toBeVisible();
  const reds = await page.locator("a.card.red").count();

  const tRed = page.locator("button.tile").filter({ hasText: "Bermasalah" });
  await tRed.click();
  await expect(tRed).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("a.card:visible")).toHaveCount(reds);
  await expect(page.locator("a.card.green:visible")).toHaveCount(0);

  // Pressing it again (or "Total") shows every gate.
  await tRed.click();
  await expect(tRed).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("button.tile").filter({ hasText: "Total" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("a.card:visible")).toHaveCount(await page.locator("a.card").count());

  // STI-G02 had errors in the last hours: its graph has bars, 24 slots in all.
  const g02 = card(page, "STI-G02-POS01").locator(".spark svg rect");
  await expect(g02).toHaveCount(24);
  expect(await card(page, "STI-G02-POS01").locator(".spark rect.sp-bar").count()).toBeGreaterThan(0);
  // A gate that never reported has an empty day.
  await expect(card(page, "LBI-G02-POS01").locator(".spark rect.sp-bar")).toHaveCount(0);
});

test("applications are listed under Aplikasi, not under a location", async ({ page }) => {
  await login(page);
  const apps = page.locator('section[aria-label="Aplikasi"]');
  await expect(apps).toBeVisible();
  await expect(apps.locator("h2")).toContainText("Aplikasi");
  await expect(apps.locator("a.card")).toHaveCount(3);
  const web = card(page, "STI-WEBADM-01");
  await expect(web.locator(".chip.kind")).toHaveText("Web");
  await expect(web.locator(".name")).toHaveText("Dashboard Admin");
  await expect(card(page, "STI-KASIR-01").locator(".chip.kind")).toHaveText("Desktop");
  // Not in the location's gate list, and the kiosks carry no kind chip.
  await expect(page.locator('section[aria-label="Lokasi STI"] a.card[href="#/device/STI-WEBADM-01"]')).toHaveCount(0);
  await expect(card(page, "STI-G01-POS01").locator(".chip.kind")).toBeHidden();
  // The Total tile says how the count splits.
  await expect(page.locator("button.tile").filter({ hasText: "Total" }).locator(".sub")).toHaveText(/gate · 3 aplikasi/);

  // The detail page calls it an application, not a gate.
  await web.click();
  await expect(page.locator("h1")).toContainText("Web · WEBADM");
  await expect(page.getByRole("complementary", { name: "Detail aplikasi" })).toBeVisible();
  await expect(page.locator(".dl div").filter({ hasText: "Jenis" }).locator("dd")).toHaveText("Web");
  await expect(page.locator(".tile").filter({ hasText: "Antrean di aplikasi" })).toHaveCount(1);
});
