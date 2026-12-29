// Relay: the browser half of a web app reports to its own backend, which
// forwards through its SentinelClient. The browser never holds a Sentinel
// token, and Sentinel stays on Tailscale/LAN. Everything from the browser
// is untrusted: names are checked, text is cut short, severity is capped,
// each IP is rate-limited, and query strings are stripped from page URLs.

import type { IncomingMessage, ServerResponse } from "node:http";
import { SentinelClient, Severity } from "./client.js";

export interface RelayOptions {
  /** Highest severity a browser may claim. Default "HIGH". */
  maxSeverity?: Severity;
  /** Events per IP per minute. Default 30. */
  perMinute?: number;
  /** Return false to refuse (e.g. require a logged-in session). */
  allow?: (req: IncomingMessage) => boolean | Promise<boolean>;
  /** Max request body in bytes. Default 64 KiB. */
  maxBodyBytes?: number;
}

export interface BrowserEvent {
  event?: string;
  message?: string;
  severity?: string;
  stack?: string;
  url?: string;
  context?: Record<string, unknown>;
}

const SEVERITIES = ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"];
const EVENT_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_EVENTS = 20;

const cut = (s: unknown, n: number) => (typeof s === "string" ? (s.length > n ? s.slice(0, n) + "…" : s) : undefined);

/** Page URL without query string or fragment (they often carry tokens). */
function cleanUrl(u: unknown): string | undefined {
  if (typeof u !== "string") return undefined;
  return cut(u.split(/[?#]/)[0], 300);
}

function cleanContext(c: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!c || typeof c !== "object" || Array.isArray(c)) return out;
  for (const [k, v] of Object.entries(c).slice(0, 20)) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k)) continue;
    if (typeof v === "string") out[k] = cut(v, 200);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
  }
  return out;
}

/**
 * Forwards already-parsed browser events; for frameworks that hand you a
 * body (Fastify, Hono, Next.js route handlers…). Returns how many were
 * accepted. `meta.ip` feeds the rate limit.
 */
export function relayEvents(client: SentinelClient, body: unknown, meta: { ip?: string; userAgent?: string } = {},
  opts: RelayOptions = {}, limiter = defaultLimiter): number {
  const list: BrowserEvent[] = body && typeof body === "object" && Array.isArray((body as any).events)
    ? (body as any).events.slice(0, MAX_EVENTS) : [];
  const maxRank = SEVERITIES.indexOf(opts.maxSeverity || "HIGH");
  let accepted = 0;
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    if (!limiter.take(meta.ip || "?", opts.perMinute ?? 30)) break;
    const name = typeof e.event === "string" && EVENT_NAME.test(e.event) ? e.event : "BROWSER_ERROR";
    let sev = typeof e.severity === "string" ? e.severity.toUpperCase() : "";
    if (!SEVERITIES.includes(sev)) sev = name === "BROWSER_ERROR" ? "MEDIUM" : "";
    if (sev && SEVERITIES.indexOf(sev) > maxRank) sev = SEVERITIES[maxRank];
    const context: Record<string, unknown> = { ...cleanContext(e.context), source: "browser" };
    const url = cleanUrl(e.url);
    if (url) context.page = url;
    if (meta.userAgent) context.user_agent = cut(meta.userAgent, 200);
    client.error(name, {
      message: cut(e.message, 500), severity: sev || undefined, stack: cut(e.stack, 8000), context,
    });
    accepted++;
  }
  return accepted;
}

/**
 * A request handler for Node http, Express and NestJS (Express adapter):
 *
 *   app.post("/sentinel", createRelay(client));
 *
 * Answers 204, or 400/403/413/429. Uses req.body when a body parser already
 * ran, else reads the body itself.
 */
export function createRelay(client: SentinelClient, opts: RelayOptions = {}) {
  const limiter = new Limiter();
  const maxBody = opts.maxBodyBytes ?? 64 * 1024;
  return async (req: IncomingMessage & { body?: unknown; ip?: string }, res: ServerResponse): Promise<void> => {
    const send = (code: number) => { res.statusCode = code; res.end(); };
    try {
      if (req.method !== "POST") return send(405);
      if (opts.allow && !(await opts.allow(req))) return send(403);
      // express.json() sets req._body once it parsed the stream; an empty
      // req.body without that flag means nothing read it yet.
      let body = req.body;
      const parsed = (req as { _body?: boolean })._body === true ||
        (body !== undefined && !(typeof body === "object" && body !== null && Object.keys(body).length === 0));
      if (!parsed) {
        const raw = await readBody(req, maxBody);
        if (raw === null) return send(413);
        try { body = JSON.parse(raw || "null"); } catch { return send(400); }
      }
      const ip = req.ip || req.socket?.remoteAddress || "?";
      const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
      const n = relayEvents(client, body, { ip, userAgent: ua }, opts, limiter);
      const asked = body && Array.isArray((body as any).events) ? (body as any).events.length : 0;
      return send(n === 0 && asked > 0 ? 429 : 204);
    } catch {
      return send(400);
    }
  };
}

function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) { resolve(null); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Fixed-window counter per IP, pruned as it goes. */
class Limiter {
  private hits = new Map<string, { start: number; n: number }>();
  take(ip: string, perMinute: number): boolean {
    const now = Date.now();
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (now - v.start > 60_000) this.hits.delete(k);
    const h = this.hits.get(ip);
    if (!h || now - h.start > 60_000) { this.hits.set(ip, { start: now, n: 1 }); return true; }
    if (h.n >= perMinute) return false;
    h.n++;
    return true;
  }
}

const defaultLimiter = new Limiter();
