"use strict";
// Node.js client for a Parkways Sentinel agent. Same behaviour as the Python
// reference SDK (docs/protocol-v1.md, "SDK requirements"):
//
// - Every public call returns at once and never throws; a timer sends in the
//   background and the timer never keeps the process alive.
// - Events wait in an outbox (memory, or a JSON file with `outboxPath`) and
//   leave it only once the agent acknowledged them. Each carries an
//   `event_id`, so a retry is deduplicated by the agent.
// - Failures back off 1 s, 2 s, 4 s … up to 60 s; a backlog drains in
//   batches of up to 100.
// - The same problem repeating within 60 s is sent once, then once more as
//   a summary with a count.
// - After an outage a SENTINEL_GAP event says how long and what was lost.
// - A heartbeat goes out at most once a minute while beat() keeps being
//   called (or automatically with `autoBeat`, for servers).
Object.defineProperty(exports, "__esModule", { value: true });
exports.SentinelClient = void 0;
exports.formatStack = formatStack;
const node_crypto_1 = require("node:crypto");
const node_perf_hooks_1 = require("node:perf_hooks");
const node_os_1 = require("node:os");
const outbox_js_1 = require("./outbox.js");
const events_js_1 = require("./events.js");
const version_js_1 = require("./version.js");
const TICK_MS = 500;
const MAX_BATCH = 100;
const MAX_REQUESTS_PER_ROUND = 10;
const EXPIRE_INTERVAL_MS = 60000;
const PERSIST_INTERVAL_MS = 1000;
const MAX_STACK_LINES = 31; // message line + 30 frames
class PermanentError extends Error {
}
class HttpError extends Error {
    constructor(status, detail) {
        super(`HTTP ${status} from agent${detail ? ": " + detail : ""}`);
        this.status = status;
    }
}
const mono = () => node_perf_hooks_1.performance.now();
const nowIso = () => new Date().toISOString();
function defaultPlatform() {
    const p = (0, node_os_1.platform)();
    return p === "win32" ? "windows" : p;
}
/** Formats an Error's stack, keeping the message line and the innermost frames. */
function formatStack(err) {
    const stack = err instanceof Error ? err.stack : undefined;
    if (!stack)
        return undefined;
    return stack.split("\n").slice(0, MAX_STACK_LINES).join("\n");
}
class SentinelClient {
    constructor(opts) {
        this.batchSupported = true;
        this.heartbeatSupported = true;
        this.failures = 0;
        this.nextAttempt = 0;
        this.offlineSince = null; // wall clock ms
        this.droppedCount = 0;
        this.droppedAtOffline = 0;
        this.pendingAtReconnect = 0;
        this.windows = new Map();
        this.started = mono();
        this.lastBeat = null;
        this.lastHeartbeat = null;
        this.lastExpire = 0;
        this.lastPersist = 0;
        this.busy = false;
        this.closed = false;
        this.deviceId = opts.deviceId;
        const base = (opts.baseUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
        this.urlEvent = base + "/v1/events";
        this.urlBatch = base + "/v1/events/batch";
        this.urlHeartbeat = base + "/v1/heartbeat";
        this.token = opts.token || undefined;
        this.appVersion = opts.appVersion;
        this.timeoutMs = opts.timeoutMs ?? 2000;
        this.onSendError = opts.onSendError;
        this.platform = opts.platform || defaultPlatform();
        this.identity = {};
        for (const [k, v] of [["gate", opts.gate], ["gate_name", opts.gateName], ["pos", opts.pos],
            ["transport", opts.transport], ["kind", opts.kind]]) {
            if (v)
                this.identity[k] = v;
        }
        const maxRows = opts.outboxMaxRows ?? 10000;
        let outbox = new outbox_js_1.MemoryOutbox(maxRows);
        if (opts.outboxPath) {
            try {
                outbox = new outbox_js_1.FileOutbox(opts.outboxPath, maxRows);
            }
            catch (err) {
                this.report(err); // unreadable file: carry on in memory
            }
        }
        this.outbox = outbox;
        this.outboxMaxAgeMs = (opts.outboxMaxAgeDays ?? 7) * 86400000;
        this.batchSize = Math.max(1, Math.min(opts.batchSize ?? 50, MAX_BATCH));
        this.maxBackoffMs = opts.maxBackoffMs ?? 60000;
        this.coalesceWindowMs = opts.coalesceWindowMs ?? 60000;
        this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 60000;
        this.autoBeat = !!opts.autoBeat;
        this.timer = setInterval(() => void this.tick(), TICK_MS);
        this.timer.unref?.();
    }
    /**
     * Builds a client from SENTINEL_AGENT_URL, SENTINEL_DEVICE_ID,
     * SENTINEL_TOKEN, SENTINEL_KIND, SENTINEL_GATE and SENTINEL_GATE_NAME.
     * Explicit options win over the environment.
     */
    static fromEnv(overrides = {}) {
        const env = process.env;
        return new SentinelClient({
            baseUrl: env.SENTINEL_AGENT_URL,
            deviceId: env.SENTINEL_DEVICE_ID || "",
            token: env.SENTINEL_TOKEN,
            kind: env.SENTINEL_KIND || undefined,
            gate: env.SENTINEL_GATE,
            gateName: env.SENTINEL_GATE_NAME,
            ...overrides,
        });
    }
    // ------------------------------------------------------------------
    // Public API: safe to call anywhere, returns at once, never throws.
    /** Reports one event, e.g. error("PAYMENT_TIMEOUT", { message: "…", context: { order: 12 } }). */
    error(event, opts = {}) {
        try {
            if (this.closed)
                return;
            const p = { event, device_id: this.deviceId, event_id: (0, node_crypto_1.randomUUID)(), occurred_at: nowIso() };
            if (opts.message != null)
                p.message = opts.message;
            if (opts.stack)
                p.stack = opts.stack;
            if (opts.category != null)
                p.category = opts.category;
            if (opts.severity != null)
                p.severity = opts.severity;
            if (opts.device != null)
                p.device = opts.device;
            if (opts.transactionRef != null)
                p.transaction_ref = opts.transactionRef;
            if (opts.retryCount != null)
                p.retry_count = opts.retryCount;
            if (opts.endpoint != null)
                p.endpoint = opts.endpoint;
            if (opts.httpStatus != null)
                p.http_status = opts.httpStatus;
            if (opts.durationMs != null)
                p.duration_ms = Math.round(opts.durationMs);
            const v = opts.appVersion || this.appVersion;
            if (v)
                p.app_version = v;
            if (opts.context && Object.keys(opts.context).length)
                p.context = { ...opts.context };
            if (this.coalesce(p))
                this.store([p]);
            this.kick();
        }
        catch (err) {
            this.report(err);
        }
    }
    /**
     * A failed HTTP call: HTTP_TIMEOUT without a status, HTTP_SERVER_ERROR for
     * 5xx, HTTP_CLIENT_ERROR otherwise (unless `opts.event` says).
     */
    apiError(endpoint, statusCode, durationMs, opts = {}) {
        const event = opts.event ||
            (statusCode == null ? "HTTP_TIMEOUT" : statusCode >= 500 ? "HTTP_SERVER_ERROR" : "HTTP_CLIENT_ERROR");
        this.error(event, { category: "API", ...opts, endpoint, httpStatus: statusCode, durationMs });
    }
    /** An exception with its stack trace (APP_EXCEPTION, HIGH, unless opts.event says). */
    exception(err, opts = {}) {
        let message = opts.message;
        let stack;
        try {
            stack = formatStack(err);
            if (message == null) {
                message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
                if (message.length > 500)
                    message = message.slice(0, 500) + "…";
            }
        }
        catch {
            message = message || "exception (stack unavailable)";
        }
        this.error(opts.event || events_js_1.APP_EXCEPTION, { ...opts, message, stack });
    }
    /** Call from the app's main loop; a heartbeat goes out at most once per interval while beats keep coming. */
    beat() {
        this.lastBeat = mono();
    }
    /** Events not yet acknowledged by the agent. */
    pending() {
        return this.outbox.count();
    }
    /** Events discarded since start (outbox full, expired, rejected). */
    dropped() {
        return this.droppedCount;
    }
    /** Waits up to timeoutMs for everything queued to be delivered; true if nothing is pending. */
    async flush(timeoutMs = 5000) {
        const deadline = mono() + timeoutMs;
        while (mono() < deadline) {
            if (this.pending() === 0)
                return true;
            await this.tick();
            await new Promise((r) => setTimeout(r, 20));
        }
        return this.pending() === 0;
    }
    /** Last delivery attempt, then stop. Undelivered events stay in the outbox file for the next start. */
    async close(timeoutMs = 2000) {
        if (this.closed)
            return;
        this.store(this.flushWindows(mono(), true));
        await this.flush(timeoutMs);
        this.closed = true;
        clearInterval(this.timer);
        if (this.crashHook)
            process.off("uncaughtExceptionMonitor", this.crashHook);
        try {
            await this.outbox.persist();
        }
        catch (err) {
            this.report(err);
        }
    }
    /**
     * Records a crash (uncaught exception or unhandled rejection) as
     * APP_CRASHED. Node's own crash behaviour is unchanged; with `outboxPath`
     * the event is saved to disk and delivered on the next start.
     */
    captureUncaught() {
        if (this.crashHook)
            return this;
        this.crashHook = (err, origin) => {
            try {
                this.exception(err, { event: events_js_1.APP_CRASHED, severity: "CRITICAL", context: { origin } });
                this.outbox.persistSync();
            }
            catch {
                /* never get in the way of the crash */
            }
        };
        process.on("uncaughtExceptionMonitor", this.crashHook);
        return this;
    }
    // ------------------------------------------------------------------
    // Caller side, no I/O.
    kick() {
        if (!this.busy && mono() >= this.nextAttempt)
            setTimeout(() => void this.tick(), 0).unref?.();
    }
    store(payloads) {
        if (!payloads.length)
            return;
        const rows = payloads.map((p) => [p, isHighPriority(p) ? 1 : 0]);
        this.droppedCount += this.outbox.add(rows, Date.now());
    }
    /** True if the event should be sent now; repeats inside the window are only counted. */
    coalesce(p) {
        if (this.coalesceWindowMs <= 0)
            return true;
        const key = JSON.stringify([p.event, p.device ?? null, p.category ?? null, p.endpoint ?? null, p.http_status ?? null]);
        const now = mono();
        const w = this.windows.get(key);
        if (!w || now - w.start >= this.coalesceWindowMs) {
            const summary = w ? closeWindow(w) : null;
            this.windows.set(key, { start: now, count: 0, first: null, last: null, template: p });
            if (summary)
                this.store([summary]);
            return true;
        }
        w.count++;
        w.last = p.occurred_at;
        if (w.first === null)
            w.first = p.occurred_at;
        return false;
    }
    flushWindows(now, force) {
        const out = [];
        for (const [key, w] of this.windows) {
            if (force || now - w.start >= this.coalesceWindowMs) {
                const s = closeWindow(w);
                if (s)
                    out.push(s);
                this.windows.delete(key);
            }
        }
        return out;
    }
    // ------------------------------------------------------------------
    // Background sender.
    async tick() {
        if (this.busy || this.closed)
            return;
        this.busy = true;
        try {
            if (this.autoBeat)
                this.beat();
            this.store(this.flushWindows(mono(), false));
            this.expire();
            if (mono() >= this.nextAttempt)
                await this.deliver();
            if (mono() >= this.nextAttempt)
                await this.maybeHeartbeat();
            if (mono() - this.lastPersist >= PERSIST_INTERVAL_MS) {
                this.lastPersist = mono();
                await this.outbox.persist();
            }
        }
        catch (err) {
            this.report(err);
        }
        finally {
            this.busy = false;
        }
    }
    expire() {
        const now = mono();
        if (now - this.lastExpire < EXPIRE_INTERVAL_MS)
            return;
        this.lastExpire = now;
        this.droppedCount += this.outbox.expire(Date.now() - this.outboxMaxAgeMs);
    }
    async deliver() {
        for (let i = 0; i < MAX_REQUESTS_PER_ROUND; i++) {
            const rows = this.outbox.peek(this.batchSupported ? this.batchSize : 1);
            if (!rows.length)
                return;
            if (this.offlineSince !== null)
                this.pendingAtReconnect = this.pending();
            let done, retry;
            try {
                [done, retry] = rows.length > 1 ? await this.sendBatch(rows) : await this.sendOne(rows[0]);
            }
            catch (err) {
                this.onFailure(err, rows[0].payload);
                return;
            }
            this.outbox.delete(done);
            if (retry.length) {
                // The agent stored some but failed on others (e.g. its disk): keep them, back off.
                this.onFailure(new Error(`agent asked to retry ${retry.length} event(s)`), rows[0].payload);
                return;
            }
            this.onSuccess();
            if (this.closed)
                return;
        }
    }
    async sendOne(row) {
        try {
            await this.post(this.urlEvent, row.payload);
        }
        catch (err) {
            if (!(err instanceof PermanentError))
                throw err;
            this.droppedCount++;
            this.report(err, row.payload);
        }
        return [[row.id], []];
    }
    async sendBatch(rows) {
        let resp;
        try {
            resp = await this.post(this.urlBatch, { events: rows.map((r) => r.payload) });
        }
        catch (err) {
            // Refused as a whole, or an agent without the batch endpoint: one by one from now on.
            if (err instanceof PermanentError || (err instanceof HttpError && err.status === 404)) {
                this.batchSupported = false;
                return [[], []];
            }
            throw err;
        }
        const results = resp && Array.isArray(resp.results) ? resp.results : null;
        if (!results || results.length !== rows.length)
            throw new Error("malformed batch response");
        const done = [], retry = [];
        rows.forEach((row, i) => {
            const res = results[i] || {};
            if (res.status === "error") {
                if (res.retryable) {
                    retry.push(row.id);
                    return;
                }
                this.droppedCount++;
                this.report(new PermanentError(String(res.error || "rejected")), row.payload);
            }
            done.push(row.id);
        });
        return [done, retry];
    }
    async maybeHeartbeat() {
        if (this.lastBeat === null || this.heartbeatIntervalMs <= 0 || !this.heartbeatSupported)
            return;
        const now = mono();
        if (this.lastHeartbeat !== null) {
            if (this.lastBeat <= this.lastHeartbeat)
                return; // no beat since: the app may be hung
            if (now - this.lastHeartbeat < this.heartbeatIntervalMs)
                return;
        }
        const body = {
            device_id: this.deviceId,
            sdk_version: version_js_1.SDK_VERSION,
            uptime_s: Math.floor((now - this.started) / 1000),
            outbox_pending: this.pending(),
            outbox_dropped: this.droppedCount,
            sent_at: nowIso(),
            platform: this.platform,
            ...this.identity,
        };
        if (this.appVersion)
            body.app_version = this.appVersion;
        if (this.offlineSince !== null)
            this.pendingAtReconnect = this.pending();
        try {
            await this.post(this.urlHeartbeat, body);
        }
        catch (err) {
            if (err instanceof HttpError && err.status === 404) {
                // Agent predates heartbeats: not an outage, just stop sending them.
                this.heartbeatSupported = false;
                return;
            }
            this.onFailure(err);
            return;
        }
        this.lastHeartbeat = now;
        this.onSuccess();
    }
    async post(url, body) {
        const headers = { "Content-Type": "application/json" };
        if (this.token)
            headers.Authorization = "Bearer " + this.token;
        const res = await fetch(url, {
            method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text();
        if (!res.ok) {
            let detail = "";
            try {
                detail = JSON.parse(text).error || "";
            }
            catch { /* not JSON */ }
            // 401: token not (yet) known; 404: endpoint missing; 408/429/5xx: agent
            // trouble — all worth retrying. Any other 4xx: this payload is unacceptable.
            if (res.status >= 400 && res.status < 500 && ![401, 404, 408, 429].includes(res.status)) {
                throw new PermanentError(`HTTP ${res.status} from agent${detail ? ": " + detail : ""}`);
            }
            throw new HttpError(res.status, detail);
        }
        try {
            return text ? JSON.parse(text) : null;
        }
        catch {
            return null;
        }
    }
    onFailure(err, payload) {
        this.failures++;
        const delay = Math.min(this.maxBackoffMs, 1000 * 2 ** (this.failures - 1));
        this.nextAttempt = mono() + delay;
        if (this.offlineSince === null) {
            this.offlineSince = Date.now();
            this.droppedAtOffline = this.droppedCount;
        }
        this.report(err, payload);
    }
    onSuccess() {
        this.failures = 0;
        this.nextAttempt = 0;
        if (this.offlineSince === null)
            return;
        const offline = Math.floor((Date.now() - this.offlineSince) / 1000);
        const lost = this.droppedCount - this.droppedAtOffline;
        const held = this.pendingAtReconnect;
        this.offlineSince = null;
        this.pendingAtReconnect = 0;
        const gap = {
            event: events_js_1.SENTINEL_GAP,
            device_id: this.deviceId,
            event_id: (0, node_crypto_1.randomUUID)(),
            occurred_at: nowIso(),
            message: `agent unreachable for ${offline}s; ${held} event(s) held and now delivered, ${lost} lost`,
            context: { offline_seconds: offline, pending_at_reconnect: held, dropped: lost },
        };
        if (lost)
            gap.severity = "MEDIUM";
        if (this.appVersion)
            gap.app_version = this.appVersion;
        this.store([gap]);
    }
    report(err, payload) {
        if (!this.onSendError)
            return;
        try {
            this.onSendError(err, payload);
        }
        catch {
            /* ignored */
        }
    }
}
exports.SentinelClient = SentinelClient;
function isHighPriority(p) {
    const sev = (p.severity || "").toUpperCase();
    return events_js_1.HIGH_PRIORITY.has(p.event) || sev === "HIGH" || sev === "CRITICAL";
}
function closeWindow(w) {
    if (w.count === 0)
        return null;
    const s = { ...w.template, event_id: (0, node_crypto_1.randomUUID)(), occurred_at: w.last };
    s.message = `repeated ${w.count} more time(s) after the first report`;
    s.context = { ...(w.template.context || {}), coalesced_count: w.count, first_seen: w.first, last_seen: w.last };
    return s;
}
