// Unit tests against a fake agent (node:test). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SentinelClient, enroll, connect, createRelay, relayEvents, SDK_VERSION } from "../dist/esm/index.js";

// fakeAgent records every request; `mode` decides the answer.
async function fakeAgent() {
  const a = { requests: [], mode: "ok" };
  a.server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      a.requests.push({ path: req.url, body, auth: req.headers.authorization });
      const reply = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (a.mode === "down") return reply(503, { error: "down" });
      if (a.mode === "bad") return reply(400, { error: "bad payload" });
      if (a.mode === "unauth") return reply(401, { error: "invalid token" });
      if (req.url === "/v1/enroll") {
        if (body.site_key !== "site-key-0123456789abcdef") return reply(401, { error: "invalid site key" });
        return reply(201, { device_id: body.device_id, location: "PCC", gate: body.gate.toUpperCase(), kind: body.kind || "kiosk", token: "tok-" + body.device_id });
      }
      if (req.url === "/v1/events/batch") return reply(200, { results: body.events.map((e, i) => ({ index: i, event_id: e.event_id, status: "created" })) });
      if (req.url === "/v1/heartbeat") return reply(200, { status: "ok" });
      return reply(201, { status: "created" });
    });
  });
  await new Promise((r) => a.server.listen(0, "127.0.0.1", r));
  a.url = `http://127.0.0.1:${a.server.address().port}`;
  a.events = () => a.requests.flatMap((r) => r.path === "/v1/events" ? [r.body] : r.path === "/v1/events/batch" ? r.body.events : []);
  a.close = () => new Promise((r) => a.server.close(r));
  return a;
}

const wait = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error("timed out waiting");
};

test("an event reaches the agent with token, ids and context", async () => {
  const a = await fakeAgent();
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "PCC-WEB-01", token: "t1", appVersion: "1.2.0" });
  c.error("CHECKOUT_FAILED", { message: "kartu ditolak", severity: "HIGH", context: { order: 12 } });
  assert.equal(await c.flush(), true);
  const [e] = a.events();
  assert.equal(e.event, "CHECKOUT_FAILED");
  assert.equal(e.device_id, "PCC-WEB-01");
  assert.match(e.event_id, /^[0-9a-f-]{36}$/);
  assert.equal(e.app_version, "1.2.0");
  assert.deepEqual(e.context, { order: 12 });
  assert.equal(a.requests[0].auth, "Bearer t1");
  await c.close(); await a.close();
});

test("exception and apiError carry stack and HTTP details", async () => {
  const a = await fakeAgent();
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "d", coalesceWindowMs: 0 });
  c.exception(new TypeError("x is undefined"));
  c.apiError("/api/pay", 502, 812.4);
  c.apiError("/api/pay", undefined, 30000);
  assert.equal(await c.flush(), true);
  const [ex, e5, eto] = a.events();
  assert.equal(ex.event, "APP_EXCEPTION");
  assert.equal(ex.message, "TypeError: x is undefined");
  assert.match(ex.stack, /client\.test\.mjs/);
  assert.deepEqual([e5.event, e5.http_status, e5.duration_ms, e5.category], ["HTTP_SERVER_ERROR", 502, 812, "API"]);
  assert.equal(eto.event, "HTTP_TIMEOUT");
  await c.close(); await a.close();
});

test("an outage keeps events, then drains them in a batch and reports the gap", async () => {
  const a = await fakeAgent();
  a.mode = "down";
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "d", coalesceWindowMs: 0, maxBackoffMs: 200 });
  for (let i = 0; i < 5; i++) c.error("E" + i);
  await wait(() => a.requests.length >= 1);
  assert.equal(c.pending(), 5);
  a.mode = "ok";
  assert.equal(await c.flush(5000), true);
  const names = a.events().filter((e) => e.event !== "SENTINEL_GAP").map((e) => e.event);
  assert.deepEqual([...new Set(names)], ["E0", "E1", "E2", "E3", "E4"]);
  assert.ok(a.requests.some((r) => r.path === "/v1/events/batch"));
  const gap = a.events().find((e) => e.event === "SENTINEL_GAP");
  assert.ok(gap, "gap event");
  assert.equal(gap.context.dropped, 0);
  await c.close(); await a.close();
});

test("401 keeps events for later; other 4xx drops them", async () => {
  const a = await fakeAgent();
  a.mode = "unauth";
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "d", maxBackoffMs: 100 });
  c.error("KEEP_ME");
  assert.equal(await c.flush(600), false);
  assert.equal(c.pending(), 1);
  a.mode = "bad";
  const errors = [];
  const c2 = new SentinelClient({ baseUrl: a.url, deviceId: "d", onSendError: (e) => errors.push(e) });
  c2.error("BROKEN");
  assert.equal(await c2.flush(), true);
  assert.equal(c2.dropped(), 1);
  assert.match(String(errors[0]), /HTTP 400/);
  await c.close(100); await c2.close(); await a.close();
});

test("repeats inside the window are sent once, then as one summary", async () => {
  const a = await fakeAgent();
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "d", coalesceWindowMs: 300 });
  for (let i = 0; i < 6; i++) c.error("READER_NOT_READY", { message: "poll" });
  await wait(() => a.events().length >= 2, 3000);
  const ev = a.events();
  assert.equal(ev.length, 2);
  assert.equal(ev[1].context.coalesced_count, 5);
  assert.match(ev[1].message, /repeated 5 more time/);
  await c.close(); await a.close();
});

test("heartbeat only after beat(), with kind and identity", async () => {
  const a = await fakeAgent();
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "d", heartbeatIntervalMs: 100, kind: "web", gate: "WEBADM", gateName: "Admin" });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(a.requests.filter((r) => r.path === "/v1/heartbeat").length, 0);
  c.beat();
  await wait(() => a.requests.some((r) => r.path === "/v1/heartbeat"));
  const hb = a.requests.find((r) => r.path === "/v1/heartbeat").body;
  assert.equal(hb.kind, "web");
  assert.equal(hb.gate, "WEBADM");
  assert.equal(hb.gate_name, "Admin");
  assert.equal(hb.sdk_version, SDK_VERSION);
  await c.close(); await a.close();
});

test("autoBeat heartbeats without the app calling beat()", async () => {
  const a = await fakeAgent();
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "d", heartbeatIntervalMs: 100, autoBeat: true });
  await wait(() => a.requests.filter((r) => r.path === "/v1/heartbeat").length >= 2, 3000);
  await c.close(); await a.close();
});

test("the outbox file keeps events across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-js-"));
  const path = join(dir, "outbox.json");
  const a = await fakeAgent();
  a.mode = "down";
  const c1 = new SentinelClient({ baseUrl: a.url, deviceId: "d", outboxPath: path });
  c1.error("SURVIVES_RESTART");
  await c1.close(300);
  assert.match(readFileSync(path, "utf8"), /SURVIVES_RESTART/);
  a.mode = "ok";
  const c2 = new SentinelClient({ baseUrl: a.url, deviceId: "d", outboxPath: path });
  assert.equal(await c2.flush(), true);
  assert.ok(a.events().some((e) => e.event === "SURVIVES_RESTART"));
  await c2.close(); await a.close();
  rmSync(dir, { recursive: true, force: true });
});

test("public calls never throw, even with nothing listening", async () => {
  const c = new SentinelClient({ baseUrl: "http://127.0.0.1:1", deviceId: "d", timeoutMs: 200 });
  c.error("X"); c.exception("not an Error"); c.apiError("/x"); c.beat();
  assert.equal(await c.flush(300), false);
  await c.close(100);
});

test("enroll sends kind; connect saves and reuses the token", async () => {
  const a = await fakeAgent();
  const r = await enroll({ baseUrl: a.url, siteKey: "site-key-0123456789abcdef", deviceId: "PCC-API-01", gate: "payapi", kind: "server" });
  assert.equal(r.token, "tok-PCC-API-01");
  assert.equal(a.requests[0].body.kind, "server");
  await assert.rejects(enroll({ baseUrl: a.url, siteKey: "wrong", deviceId: "x", gate: "G01" }), (e) => e.status === 401);

  const dir = mkdtempSync(join(tmpdir(), "sentinel-js-"));
  const tokenFile = join(dir, "token");
  const c = await connect({ baseUrl: a.url, deviceId: "PCC-API-02", gate: "PAYAPI", kind: "server", siteKey: "site-key-0123456789abcdef", tokenFile });
  assert.equal(readFileSync(tokenFile, "utf8").trim(), "tok-PCC-API-02");
  await c.close();
  const before = a.requests.length;
  const c2 = await connect({ baseUrl: a.url, deviceId: "PCC-API-02", gate: "PAYAPI", tokenFile });
  assert.equal(a.requests.length, before, "no second enroll");
  await c2.close(); await a.close();
  rmSync(dir, { recursive: true, force: true });
});

test("relay: browser events are cleaned, capped and rate-limited", async () => {
  const a = await fakeAgent();
  const c = new SentinelClient({ baseUrl: a.url, deviceId: "PCC-WEB-01", coalesceWindowMs: 0 });
  const n = relayEvents(c, { events: [
    { event: "CHECKOUT_FAILED", severity: "critical", message: "x".repeat(900), url: "https://app/x?token=secret#a", context: { cart: 3, nested: { no: 1 } } },
    { event: "<script>", message: "odd name" },
  ] }, { ip: "1.2.3.4", userAgent: "UA" });
  assert.equal(n, 2);
  assert.equal(await c.flush(), true);
  const [e1, e2] = a.events();
  assert.equal(e1.severity, "HIGH"); // capped
  assert.equal(e1.message.length, 501);
  assert.deepEqual(e1.context, { cart: 3, source: "browser", page: "https://app/x", user_agent: "UA" });
  assert.equal(e2.event, "BROWSER_ERROR");

  // Over HTTP, with a per-IP limit.
  const relay = createRelay(c, { perMinute: 2 });
  const srv = http.createServer((req, res) => relay(req, res));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post({ events: [{ event: "A" }, { event: "B" }] })).status, 204);
  assert.equal((await post({ events: [{ event: "C" }] })).status, 429);
  assert.equal((await post("{")).status, 204); // a JSON string, not events: nothing to do
  assert.equal((await fetch(url, { method: "POST", body: "{not json" })).status, 400);
  await new Promise((r) => srv.close(r));
  await c.close(); await a.close();
});
