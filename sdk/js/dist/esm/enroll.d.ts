import { SentinelClient, ClientOptions, Kind } from "./client.js";
export interface EnrollOptions {
    baseUrl: string;
    /** The location's site key. Used for this call only; never logged. */
    siteKey: string;
    deviceId: string;
    /** Gate code (kiosk) or the application's short label: A–Z 0–9, ≤ 16. */
    gate: string;
    kind?: Kind;
    pos?: string;
    gateName?: string;
    platform?: string;
    appVersion?: string;
    timeoutMs?: number;
}
export interface EnrollResult {
    device_id: string;
    location: string;
    gate: string;
    pos?: string;
    kind?: string;
    site_name?: string;
    token: string;
}
export declare class EnrollError extends Error {
    readonly status?: number | undefined;
    /** HTTP status when the agent answered (401 wrong key, 404 enrollment off, 409 managed by hand), else undefined. */
    constructor(message: string, status?: number | undefined);
}
/**
 * Registers this instance with the site's agent and returns its token.
 * Calling it again for the same deviceId issues a new token (the old one
 * stops working). Unlike the client, this throws EnrollError on failure.
 */
export declare function enroll(o: EnrollOptions): Promise<EnrollResult>;
export interface ConnectOptions extends Partial<ClientOptions> {
    /** Where the token is kept once enrolled (created with mode 600). Default ".sentinel-token". */
    tokenFile?: string;
    /** Site key; default SENTINEL_SITE_KEY. Only needed until a token exists. */
    siteKey?: string;
}
/**
 * The usual way to start on a server: options from the environment
 * (SENTINEL_AGENT_URL, SENTINEL_DEVICE_ID, SENTINEL_TOKEN, SENTINEL_KIND,
 * SENTINEL_GATE, SENTINEL_GATE_NAME, SENTINEL_SITE_KEY). Without a token it
 * reads tokenFile, or enrolls once with the site key and saves the token
 * there. Throws only when there is neither a token nor a working site key.
 */
export declare function connect(o?: ConnectOptions): Promise<SentinelClient>;
