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
/**
 * Forwards already-parsed browser events; for frameworks that hand you a
 * body (Fastify, Hono, Next.js route handlers…). Returns how many were
 * accepted. `meta.ip` feeds the rate limit.
 */
export declare function relayEvents(client: SentinelClient, body: unknown, meta?: {
    ip?: string;
    userAgent?: string;
}, opts?: RelayOptions, limiter?: Limiter): number;
/**
 * A request handler for Node http, Express and NestJS (Express adapter):
 *
 *   app.post("/sentinel", createRelay(client));
 *
 * Answers 204, or 400/403/413/429. Uses req.body when a body parser already
 * ran, else reads the body itself.
 */
export declare function createRelay(client: SentinelClient, opts?: RelayOptions): (req: IncomingMessage & {
    body?: unknown;
    ip?: string;
}, res: ServerResponse) => Promise<void>;
/** Fixed-window counter per IP, pruned as it goes. */
declare class Limiter {
    private hits;
    take(ip: string, perMinute: number): boolean;
}
export {};
