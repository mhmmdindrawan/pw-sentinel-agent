// Conformance driver for sdk/conformance/run.mjs: performs one scenario
// against a real agent and prints one JSON line. Configuration comes from
// the runner through SENTINEL_* and CONF_* environment variables.
import { SentinelClient, enroll } from "./dist/esm/index.js";

const env = process.env;
const scenario = process.argv[2];
const tag = env.CONF_TAG;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const client = (extra = {}) => new SentinelClient({
  baseUrl: env.SENTINEL_AGENT_URL, deviceId: env.SENTINEL_DEVICE_ID, token: env.SENTINEL_TOKEN,
  kind: env.SENTINEL_KIND, gate: env.SENTINEL_GATE, appVersion: "9.9.9", ...extra,
});
const out = (o) => console.log(JSON.stringify(o));

switch (scenario) {
  case "basic": {
    const r = await enroll({ baseUrl: env.SENTINEL_AGENT_URL, siteKey: env.SENTINEL_SITE_KEY, deviceId: env.SENTINEL_DEVICE_ID,
      gate: env.SENTINEL_GATE, kind: env.SENTINEL_KIND, gateName: "Conformance JS", appVersion: "9.9.9" });
    const c = new SentinelClient({ baseUrl: env.SENTINEL_AGENT_URL, deviceId: env.SENTINEL_DEVICE_ID, token: r.token,
      kind: env.SENTINEL_KIND, gate: env.SENTINEL_GATE, appVersion: "9.9.9", heartbeatIntervalMs: 300 });
    c.error("CONF_EVENT", { message: tag, severity: "MEDIUM", context: { tag } });
    try { throw new Error("conformance " + tag); } catch (e) { c.exception(e); }
    c.apiError("/conformance", 500, 42);
    c.beat();
    const ok = await c.flush(5000);
    await sleep(800);
    await c.close();
    out({ ok, token: r.token });
    break;
  }
  case "coalesce": {
    const c = client({ coalesceWindowMs: 1000 });
    for (let i = 0; i < 5; i++) c.error("CONF_REPEAT", { message: tag });
    await sleep(1600);
    out({ ok: await c.flush(5000) });
    await c.close();
    break;
  }
  case "outage": {
    const c = client({ maxBackoffMs: 1000, coalesceWindowMs: 0 });
    for (let i = 1; i <= 3; i++) c.error("CONF_OUTAGE_" + i, { message: tag });
    out({ ok: await c.flush(20000) });
    await c.close();
    break;
  }
  case "persist-write": {
    const c = client({ outboxPath: env.CONF_OUTBOX, maxBackoffMs: 500 });
    c.error("CONF_PERSIST", { message: tag });
    await c.close(500);
    out({ ok: true, pending: c.pending() });
    break;
  }
  case "persist-read": {
    const c = client({ outboxPath: env.CONF_OUTBOX });
    out({ ok: await c.flush(5000) });
    await c.close();
    break;
  }
  case "badtoken": {
    const c = client({ token: "wrong-token-for-conformance", maxBackoffMs: 300 });
    c.error("CONF_BAD", { message: tag });
    const delivered = await c.flush(1500);
    out({ ok: !delivered, pending: c.pending() });
    await c.close(100);
    break;
  }
  default:
    out({ ok: false, error: "unknown scenario " + scenario });
    process.exitCode = 2;
}
