// Enrollment: trade the site key for this instance's own device token.
import { promises as fsp } from "node:fs";
import { platform as osPlatform } from "node:os";
import { SentinelClient } from "./client.js";
export class EnrollError extends Error {
    /** HTTP status when the agent answered (401 wrong key, 404 enrollment off, 409 managed by hand), else undefined. */
    constructor(message, status) {
        super(message);
        this.status = status;
        this.name = "EnrollError";
    }
}
/**
 * Registers this instance with the site's agent and returns its token.
 * Calling it again for the same deviceId issues a new token (the old one
 * stops working). Unlike the client, this throws EnrollError on failure.
 */
export async function enroll(o) {
    const body = {
        site_key: o.siteKey, device_id: o.deviceId, gate: o.gate,
        platform: o.platform || (osPlatform() === "win32" ? "windows" : osPlatform()),
    };
    if (o.kind)
        body.kind = o.kind;
    if (o.pos)
        body.pos = o.pos;
    if (o.gateName)
        body.gate_name = o.gateName;
    if (o.appVersion)
        body.app_version = o.appVersion;
    let res;
    try {
        res = await fetch(o.baseUrl.replace(/\/+$/, "") + "/v1/enroll", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
        });
    }
    catch (err) {
        throw new EnrollError("enroll failed: " + (err instanceof Error ? err.message : String(err)));
    }
    const text = await res.text();
    let out = null;
    try {
        out = JSON.parse(text);
    }
    catch { /* handled below */ }
    if (!res.ok)
        throw new EnrollError(`enroll failed: HTTP ${res.status} ${(out && out.error) || ""}`.trim(), res.status);
    if (!out || !out.token)
        throw new EnrollError("enroll failed: malformed response");
    return out;
}
/**
 * The usual way to start on a server: options from the environment
 * (SENTINEL_AGENT_URL, SENTINEL_DEVICE_ID, SENTINEL_TOKEN, SENTINEL_KIND,
 * SENTINEL_GATE, SENTINEL_GATE_NAME, SENTINEL_SITE_KEY). Without a token it
 * reads tokenFile, or enrolls once with the site key and saves the token
 * there. Throws only when there is neither a token nor a working site key.
 */
export async function connect(o = {}) {
    const env = process.env;
    const opts = {
        baseUrl: env.SENTINEL_AGENT_URL,
        deviceId: env.SENTINEL_DEVICE_ID || "",
        token: env.SENTINEL_TOKEN || undefined,
        kind: env.SENTINEL_KIND || undefined,
        gate: env.SENTINEL_GATE,
        gateName: env.SENTINEL_GATE_NAME,
        ...o,
    };
    if (!opts.deviceId)
        throw new EnrollError("SENTINEL_DEVICE_ID is not set");
    const tokenFile = o.tokenFile || ".sentinel-token";
    if (!opts.token) {
        try {
            opts.token = (await fsp.readFile(tokenFile, "utf8")).trim() || undefined;
        }
        catch {
            /* not enrolled yet */
        }
    }
    if (!opts.token) {
        const siteKey = o.siteKey || env.SENTINEL_SITE_KEY;
        if (!siteKey)
            throw new EnrollError("no SENTINEL_TOKEN and no SENTINEL_SITE_KEY to enroll with");
        if (!opts.gate)
            throw new EnrollError("SENTINEL_GATE is not set (gate code or application label)");
        const r = await enroll({
            baseUrl: opts.baseUrl || "http://127.0.0.1:8787", siteKey, deviceId: opts.deviceId, gate: opts.gate,
            kind: opts.kind, pos: opts.pos, gateName: opts.gateName, platform: opts.platform, appVersion: opts.appVersion,
        });
        opts.token = r.token;
        await fsp.writeFile(tokenFile, r.token + "\n", { mode: 0o600 });
    }
    return new SentinelClient(opts);
}
