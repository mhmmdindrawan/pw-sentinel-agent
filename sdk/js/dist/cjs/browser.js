"use strict";
// Browser reporter for web front ends (plain JS, React, Vue, Angular…).
// It holds no Sentinel token: it posts to an endpoint on your own backend,
// where createRelay() forwards through the backend's SentinelClient.
//
//   import { initSentinel } from "@parkways/sentinel/browser";
//   const sentinel = initSentinel({ endpoint: "/api/sentinel", appVersion: "1.4.0" });
//   sentinel.report("CHECKOUT_FAILED", { message: "…", severity: "HIGH" });
//
// Uncaught errors and unhandled promise rejections are reported on their
// own. Events are batched every few seconds and sent with sendBeacon when
// the page is hidden, so the last error before a reload is not lost.
Object.defineProperty(exports, "__esModule", { value: true });
exports.BrowserReporter = void 0;
exports.initSentinel = initSentinel;
class BrowserReporter {
    constructor(opts) {
        this.opts = opts;
        this.queue = [];
        this.seen = new Map(); // event+message -> last time sent
        this.windowStart = 0;
        this.sentInWindow = 0;
        this.timer = null;
        if (opts.captureGlobal !== false && typeof window !== "undefined") {
            window.addEventListener("error", (e) => {
                // Resource load errors (img/script 404) have no message worth sending.
                if (!e.message && !e.error)
                    return;
                this.exception(e.error || e.message, { context: { source_file: e.filename || null, line: e.lineno || null } });
            });
            window.addEventListener("unhandledrejection", (e) => this.exception(e.reason));
            const bye = () => this.flush(true);
            window.addEventListener("pagehide", bye);
            document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden")
                bye(); });
        }
    }
    /** Reports one event. Names are UPPER_SNAKE_CASE, e.g. "CHECKOUT_FAILED". */
    report(event, o = {}) {
        try {
            const key = event + "\u0000" + (o.message || "");
            const now = Date.now();
            // The same error again within a minute adds nothing; drop it here.
            const last = this.seen.get(key);
            if (last !== undefined && now - last < 60000)
                return;
            if (now - this.windowStart > 60000) {
                this.windowStart = now;
                this.sentInWindow = 0;
            }
            if (this.sentInWindow >= (this.opts.perMinute ?? 20))
                return;
            this.sentInWindow++;
            this.seen.set(key, now);
            if (this.seen.size > 200)
                this.seen.clear();
            const context = { ...(o.context || {}) };
            if (this.opts.appVersion)
                context.app_version = this.opts.appVersion;
            this.queue.push({
                event, message: o.message, severity: o.severity, stack: o.stack, context,
                url: typeof location !== "undefined" ? location.origin + location.pathname : undefined,
            });
            this.schedule();
        }
        catch {
            /* never break the page */
        }
    }
    /** An exception with its stack (BROWSER_ERROR, MEDIUM unless said otherwise). */
    exception(err, o = {}) {
        const e = err instanceof Error ? err : null;
        const message = o.message || (e ? `${e.name}: ${e.message}` : String(err));
        this.report(o.event || "BROWSER_ERROR", { severity: "MEDIUM", ...o, message: message.slice(0, 500), stack: o.stack || (e && e.stack) || undefined });
    }
    /** A failed API call seen by the front end (status 0 = network error/timeout). */
    httpError(url, status, durationMs) {
        const event = status === 0 ? "HTTP_TIMEOUT" : status >= 500 ? "HTTP_SERVER_ERROR" : "HTTP_CLIENT_ERROR";
        const path = url.split(/[?#]/)[0];
        this.report(event, {
            message: `${status || "no response"} ${path}`,
            severity: status >= 500 || status === 0 ? "HIGH" : "LOW",
            context: { endpoint: path, http_status: status, duration_ms: durationMs == null ? null : Math.round(durationMs) },
        });
    }
    /** Sends what is queued now. With `unloading`, uses sendBeacon so it survives the page closing. */
    flush(unloading = false) {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (!this.queue.length)
            return;
        const body = JSON.stringify({ events: this.queue.splice(0, 20) });
        try {
            if (unloading && typeof navigator !== "undefined" && navigator.sendBeacon) {
                navigator.sendBeacon(this.opts.endpoint, new Blob([body], { type: "application/json" }));
            }
            else {
                void fetch(this.opts.endpoint, {
                    method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true, credentials: "same-origin",
                }).catch(() => undefined);
            }
        }
        catch {
            /* offline or blocked: these events are lost, the page goes on */
        }
        if (this.queue.length)
            this.schedule();
    }
    schedule() {
        if (!this.timer)
            this.timer = setTimeout(() => this.flush(), this.opts.flushMs ?? 3000);
    }
}
exports.BrowserReporter = BrowserReporter;
function initSentinel(opts) {
    return new BrowserReporter(opts);
}
