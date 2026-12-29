// Conformance runner: checks that an SDK behaves as docs/protocol-v1.md
// ("SDK requirements") says, against a real agent built from this repo.
//
//   node sdk/conformance/run.mjs            # every SDK listed below
//   node sdk/conformance/run.mjs js python  # just these
//
// Each SDK ships a driver that performs one scenario and prints a JSON line;
// this runner starts/stops the agent around it and checks what arrived
// through the agent's read API. It uses the e2e demo agent (port 18797), so
// it must not run at the same time as the Playwright tests.

import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const agent = require(join(ROOT, "e2e", "agent.js"));

// How to run each SDK's driver. Add a line per new SDK.
const DRIVERS = {
  js: { cmd: "node", args: [join(ROOT, "sdk/js/conformance-driver.mjs")], env: {} },
  python: { cmd: "python3", args: [join(ROOT, "sdk/python/conformance_driver.py")], env: { PYTHONPATH: join(ROOT, "sdk/python") } },
  php: { cmd: "php", args: [join(ROOT, "sdk/php/conformance_driver.php")], env: {} },
  rust: { cmd: join(ROOT, "sdk/rust/target/release/examples/conformance_driver"), args: [], env: {},
    build: ["cargo", ["build", "--release", "--quiet", "--example", "conformance_driver"], join(ROOT, "sdk/rust")] },
  go: { cmd: join(ROOT, "sdk/go/.conformance-driver"), args: [], env: {},
    build: ["go", ["build", "-o", ".conformance-driver", "./cmd/conformance-driver"], join(ROOT, "sdk/go")] },
};

const SITE_KEY = "conformance-site-key-0123456789";
const AUTH = "Basic " + Buffer.from(`${agent.USER}:${agent.PASSWORD}`).toString("base64");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function read(path) {
  const r = await fetch(agent.BASE + path, { headers: { Authorization: AUTH } });
  if (!r.ok) throw new Error(`GET ${path}: HTTP ${r.status}`);
  return r.json();
}

async function eventsOf(deviceId) {
  const since = new Date(Date.now() - 3600e3).toISOString();
  const r = await read(`/v1/events?device_id=${encodeURIComponent(deviceId)}&since=${since}&limit=1000`);
  return r.events || r;
}

function drive(lang, scenario, env) {
  const d = DRIVERS[lang];
  return new Promise((resolve) => {
    const p = spawn(d.cmd, [...d.args, scenario], { env: { ...process.env, ...d.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.on("close", (code) => {
      const line = out.trim().split("\n").pop() || "";
      let res = null;
      try { res = JSON.parse(line); } catch { /* reported below */ }
      resolve({ code, res, out, err });
    });
  });
}

function check(cond, what) {
  if (!cond) throw new Error(what);
}

async function runLang(lang) {
  const id = `CONF-${lang.toUpperCase()}-01`;
  const gate = ("CONF" + lang.toUpperCase().replace(/[^A-Z0-9]/g, "")).slice(0, 16);
  const tag = `${lang}-${Date.now()}`;
  const dir = mkdtempSync(join(tmpdir(), "sentinel-conf-"));
  const env = {
    SENTINEL_AGENT_URL: agent.BASE, SENTINEL_SITE_KEY: SITE_KEY, SENTINEL_DEVICE_ID: id,
    SENTINEL_GATE: gate, SENTINEL_KIND: "web", CONF_TAG: tag, CONF_OUTBOX: join(dir, "outbox"),
  };
  const results = [];
  const step = async (name, fn) => {
    try {
      await fn();
      results.push([name, "ok"]);
    } catch (e) {
      results.push([name, "GAGAL: " + e.message]);
    }
  };
  const mustRun = async (scenario, extra = {}) => {
    const r = await drive(lang, scenario, { ...env, ...extra });
    if (!r.res) throw new Error(`driver ${scenario} printed no result (exit ${r.code}) ${r.err.trim().slice(-300)}`);
    return r.res;
  };

  let token = "";
  await step("enroll + event + exception + apiError + heartbeat", async () => {
    const r = await mustRun("basic");
    check(r.ok && r.token, "driver did not deliver: " + JSON.stringify(r));
    token = r.token;
    const ev = await eventsOf(id);
    const conf = ev.find((e) => e.event === "CONF_EVENT" && e.message === tag);
    check(conf, "CONF_EVENT missing");
    check(conf.severity === "MEDIUM" && conf.event_id && conf.app_version === "9.9.9", "CONF_EVENT fields: " + JSON.stringify(conf));
    const ex = ev.find((e) => e.event === "APP_EXCEPTION");
    check(ex && ex.stack && ex.message.includes("conformance " + tag), "APP_EXCEPTION with stack missing");
    const api = ev.find((e) => e.event === "HTTP_SERVER_ERROR");
    check(api && api.http_status === 500 && api.endpoint === "/conformance", "HTTP_SERVER_ERROR fields");
    const fleet = await read("/v1/fleet");
    const d = fleet.devices.find((x) => x.device_id === id);
    check(d, "device not in fleet");
    check(d.kind === "web" && d.gate === gate, `kind/gate in fleet: ${d.kind} ${d.gate}`);
    check(d.last_heartbeat_at && d.sdk_version, "no heartbeat with sdk_version");
  });
  if (!token) return results;
  env.SENTINEL_TOKEN = token;

  await step("coalescing: 5 repeats → 1 event + 1 summary", async () => {
    const r = await mustRun("coalesce");
    check(r.ok, "not delivered");
    const rep = (await eventsOf(id)).filter((e) => e.event === "CONF_REPEAT");
    check(rep.length === 2, `want 2 CONF_REPEAT, got ${rep.length}`);
    const summary = rep.find((e) => e.context && e.context.coalesced_count === 4);
    check(summary, "summary with coalesced_count 4 missing");
  });

  await step("outage: events wait, arrive after restart, plus SENTINEL_GAP", async () => {
    await agent.stop();
    const run = mustRun("outage");
    await sleep(3000);
    await agent.start();
    const r = await run;
    check(r.ok, "not delivered after the agent came back");
    const ev = await eventsOf(id);
    for (const n of [1, 2, 3]) check(ev.some((e) => e.event === "CONF_OUTAGE_" + n), "CONF_OUTAGE_" + n + " missing");
    check(ev.some((e) => e.event === "SENTINEL_GAP"), "SENTINEL_GAP missing");
  });

  await step("persistent outbox survives an app restart", async () => {
    await agent.stop();
    const w = await mustRun("persist-write");
    check(w.pending >= 1, "nothing kept in the outbox: " + JSON.stringify(w));
    await agent.start();
    const r = await mustRun("persist-read");
    check(r.ok, "outbox not drained after restart");
    check((await eventsOf(id)).some((e) => e.event === "CONF_PERSIST"), "CONF_PERSIST missing");
  });

  await step("wrong token: event kept, not stored", async () => {
    const r = await mustRun("badtoken");
    check(r.ok && r.pending === 1, "want undelivered and pending 1: " + JSON.stringify(r));
    check(!(await eventsOf(id)).some((e) => e.event === "CONF_BAD"), "CONF_BAD was stored");
  });

  rmSync(dir, { recursive: true, force: true });
  return results;
}

const langs = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(DRIVERS);
for (const l of langs) if (!DRIVERS[l]) { console.error("unknown SDK: " + l + " (known: " + Object.keys(DRIVERS).join(", ") + ")"); process.exit(2); }

// Compiled SDKs build their driver once, before the agent starts.
for (const l of langs) {
  const b = DRIVERS[l].build;
  if (b) execFileSync(b[0], b[1], { cwd: b[2], stdio: "inherit" });
}

process.env.SENTINEL_SITE_KEY = SITE_KEY; // inherited by the agent: enrollment on
agent.build();
await agent.start();
let failed = 0;
try {
  for (const lang of langs) {
    console.log(`\n== ${lang} ==`);
    for (const [name, status] of await runLang(lang)) {
      if (status !== "ok") failed++;
      console.log(`${status === "ok" ? "  ok  " : "  FAIL"}  ${name}${status === "ok" ? "" : "\n        " + status}`);
    }
  }
} finally {
  await agent.stop();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
